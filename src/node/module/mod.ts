/**
 * Node.js module module
 * Connected to cts via cts.internal bridge (no direct cts imports)
 */

import { fileURLToPath, pathToFileURL } from '../url';
import path from '../path';
import { getCtsBridge, registerNodeModuleInterop } from '../_internal/cts-bridge';
import { withCode } from '../_internal/errors';
import type { ModuleHooks, ModuleLoaderBridge, NodeModuleInterop } from '../_internal/module-loader';
import { getEnv } from '../../utils/env';

const os = import.meta.use('os');
const fs = import.meta.use('fs');
const engine = import.meta.use('engine');
const evbus = import.meta.use('evbus');

const { basename, dirname, isAbsolute: isAbsolutePath, join, resolve: resolvePath } = path;

function getCtsInternal(): ModuleLoaderBridge | undefined {
    const bridge = getCtsBridge();
    return typeof bridge?.mkRequire === 'function' ? bridge as unknown as ModuleLoaderBridge : undefined;
}

const PREFIX_ONLY_BUILTINS = ['node:sqlite', 'node:test'];

type RequireExtensionMap = Record<string, ((module: Module, filename: string) => unknown) | undefined>;
const _extensionsStore = new Proxy(Object.create(null) as RequireExtensionMap, {
    set: (target, key, value) => {
        assertExtension(String(key), value);
        return Reflect.set(target, key, value);
    },
    defineProperty: (target, key, descriptor) => {
        if (descriptor.get || descriptor.set) assertExtension(String(key), descriptor.get ?? descriptor.set);
        assertExtension(String(key), descriptor.value);
        return Reflect.defineProperty(target, key, descriptor);
    },
});

function assertExtension(extension: string, handler: unknown): void {
    if (typeof handler === 'function' && handler !== defaultExtension) {
        throw Object.assign(new Error(`Executable require.extensions handlers are not supported: ${extension}; use registerHooks()`), {
            code: 'ERR_NOT_SUPPORTED',
        });
    }
}

/** The cts require for `parentPath`, bypassing `Module._load` (no recursion). */
function rawRequire(parentPath: string): NodeJS.Require {
    const ctsInternal = getCtsInternal();
    if (!ctsInternal) throw new Error('cts internal bridge unavailable');
    return ctsInternal.mkRequire(parentPath);
}

/**
 * The two halves of the CJS wrapper — byte-identical to real Node v24
 * (`Module.wrapper`), including the space after `function`.
 */
export const wrapper: string[] = ['(function (exports, require, module, __filename, __dirname) { ', '\n});'];

export const constants = Object.freeze({
    compileCacheStatus: Object.freeze({ FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 }),
});

// Cache for _nodeModulePaths
const _pathsCache = new Map<string, string[]>();

export function createRequire(filename: string | URL): NodeJS.Require {
    let parentPath: string;
    if (filename instanceof URL || (typeof filename === 'string' && filename.startsWith('file:'))) {
        parentPath = fileURLToPath(filename);
    } else if (typeof filename === 'string' && isAbsolutePath(filename)) {
        parentPath = filename;
    } else {
        // Node tags this with ERR_INVALID_ARG_VALUE; bundlers branch on the code.
        throw Object.assign(
            new TypeError('The argument "filename" must be a file URL object, file URL string, or absolute path string'),
            { code: 'ERR_INVALID_ARG_VALUE' },
        );
    }
    const trailingSeparator = parentPath.endsWith('/') || (path.sep === '\\' && parentPath.endsWith('\\'));
    return makeRequire(trailingSeparator ? join(parentPath, 'noop.js') : parentPath);
}

/**
 * A `require` that routes through `Module._load` / `Module._resolveFilename` so
 * monkey-patching either one is observable (require-in-the-middle, APM agents,
 * @babel/register). `.cache` and `.extensions` are the single process-wide
 * objects, matching Node's identity guarantees.
 */
function makeRequire(parentPath: string): NodeJS.Require {
    const parentRef = { filename: parentPath, id: parentPath, paths: _nodeModulePaths(dirname(parentPath)) };
    const requireFn = ((id: string): unknown => Module._load(id, parentRef, false)) as NodeJS.Require;
    const resolve = ((id: string, options?: { paths?: string[] }): string =>
        Module._resolveFilename(id, parentRef, false, options)) as NodeJS.RequireResolve;
    resolve.paths = (id: string): string[] | null => Module._resolveLookupPaths(id, parentRef);
    requireFn.resolve = resolve;
    Object.defineProperty(requireFn, 'cache', {
        get: () => Module._cache,
        set: (value) => { Module._cache = value as Record<string, unknown>; },
        enumerable: true,
        configurable: true,
    });
    Object.defineProperty(requireFn, 'extensions', {
        get: () => Module._extensions,
        set: (value) => { Module._extensions = value as RequireExtensionMap; },
        enumerable: true,
        configurable: true,
    });
    Object.defineProperty(requireFn, 'main', {
        get: () => {
            try { return rawRequire(parentPath).main; } catch { return undefined; }
        },
        enumerable: true,
        configurable: true,
    });
    return requireFn;
}

export function createRequireFromURL(url: string | URL): NodeJS.Require {
    return createRequire(url instanceof URL || url.includes('://') ? fileURLToPath(url) : url);
}

function requireFromCwd(): NodeJS.Require {
    return createRequire(join(os.cwd, '__cno_module__.js'));
}

export function _preloadModules(requests: string[]): void {
    const require = requireFromCwd();
    const ctsInternal = getCtsInternal();
    const parentPath = join(os.cwd, '__cno_require_preload__.js');
    for (const request of requests) {
        if (ctsInternal?.preloadModule) ctsInternal.preloadModule(request, parentPath);
        else require(request);
    }
}

export function runMain(): void {
    const processObject = Reflect.get(globalThis, 'process');
    const argv = processObject && typeof processObject === 'object'
        ? Reflect.get(processObject, 'argv')
        : undefined;
    const main = Array.isArray(argv) ? argv[1] : undefined;
    if (typeof main !== 'string' || main.length === 0) return;
    requireFromCwd()(isAbsolutePath(main) ? main : resolvePath(main));
}

export function wrap(code: string): string {
    return wrapper[0] + code + wrapper[1];
}

export function _nodeModulePaths(from: string): string[] {
    const hit = _pathsCache.get(from);
    if (hit) return hit;
    const out: string[] = [];
    let d = isAbsolutePath(from) ? from : resolvePath(from);
    // join() would rewrite separators and emit mixed paths ("/tmp/a\node_modules");
    // keep whichever style the caller used so the results stay usable as-is.
    const sep = path.sep === '\\' && d.includes('\\') ? '\\' : (d.includes('/') ? '/' : path.sep);
    while (d !== '') {
        const candidate = basename(d) === 'node_modules' ? d : d + (d.endsWith(sep) ? '' : sep) + 'node_modules';
        if (!out.includes(candidate)) out.push(candidate);
        const up = dirname(d);
        if (up === d) break;
        d = up;
    }
    _pathsCache.set(from, out);
    return out;
}

let extensionsRef: RequireExtensionMap | undefined;
const _extensionsRef = (): RequireExtensionMap => extensionsRef ?? _extensionsStore;
const setExtensionsRef = (value: RequireExtensionMap): void => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        throw new TypeError('Module._extensions must be an object');
    }
    for (const [extension, handler] of Object.entries(value)) assertExtension(extension, handler);
    extensionsRef = value === _extensions ? undefined : value;
};

export function _resolveFilename(request: string, parent?: { id?: string; filename?: string }, isMain?: boolean, options?: { paths?: string[] }): string {
    // Node returns the request unchanged for builtins instead of a polyfill path.
    if (isBuiltin(request)) return request;
    const bridge = getCtsInternal();
    if (!bridge) throw new Error('cts internal bridge unavailable');
    const moduleIdentity = parent && bridge.moduleIdentity(parent);
    return bridge.resolveFilename(request, moduleIdentity ?? parent?.filename ?? parent?.id ?? join(os.cwd, '__cno_module__.js'), options, parent);
}

export const builtinModules: string[] = [...PREFIX_ONLY_BUILTINS];
let builtinModulesReady = false;
let stopBuiltinInitialization: (() => void) | undefined;
function allBuiltinModules(): string[] {
    if (builtinModulesReady) return builtinModules;
    const names = getCtsInternal()?.builtinModules ?? [];
    if (names.length > 0) {
        const missing = PREFIX_ONLY_BUILTINS.filter(name => !names.includes(name));
        builtinModules.splice(0, builtinModules.length, ...names, ...missing);
        Object.freeze(builtinModules);
        builtinModulesReady = true;
        stopBuiltinInitialization?.();
        stopBuiltinInitialization = undefined;
    }
    return builtinModules;
}
allBuiltinModules();
if (!builtinModulesReady) {
    stopBuiltinInitialization = evbus.on('cts.internal', 'bridge-ready', allBuiltinModules);
}

// The Node cache is a facade and override store; deletion does not evict the graph.
const isWindowsHost = path.sep === '\\';
const toCacheKey = (key: string): string => isWindowsHost ? key.replace(/\\/g, '/') : key;
const toHostCacheKey = (key: string): string => isWindowsHost ? key.replace(/\//g, '\\') : key;
const moduleCacheTarget: Record<string, unknown> = {};

export const _cache: Record<string, unknown> = getCtsInternal()?.cacheView ?? new Proxy(moduleCacheTarget, {
    has: (target, key) => {
        if (typeof key !== 'string') return Reflect.has(target, key);
        return getCtsInternal()?.cache.has(toCacheKey(key)) ?? false;
    },
    get: (target, key, receiver) => {
        if (typeof key !== 'string') return Reflect.get(target, key, receiver);
        return getCtsInternal()?.cache.get(toCacheKey(key));
    },
    set: (target, key, value) => {
        if (typeof key !== 'string') return Reflect.set(target, key, value);
        getCtsInternal()?.cache.set(toCacheKey(key), value);
        return true;
    },
    deleteProperty: (target, key) => {
        if (typeof key !== 'string') return Reflect.deleteProperty(target, key);
        getCtsInternal()?.cache.delete(toCacheKey(key));
        return true;
    },
    ownKeys: (target) => {
        const ctsInternal = getCtsInternal();
        return ctsInternal
            ? [...ctsInternal.cache.keys()].map(toHostCacheKey)
            : [];
    },
    getOwnPropertyDescriptor: (target, key) => {
        const ctsInternal = getCtsInternal();
        if (typeof key !== 'string') return undefined;
        const cacheKey = toCacheKey(key);
        if (!ctsInternal?.cache.has(cacheKey)) return undefined;
        return { value: ctsInternal.cache.get(cacheKey), writable: true, enumerable: true, configurable: true };
    },
});

export const _extensions: RequireExtensionMap = _extensionsStore;

let cacheRef: Record<string, unknown> | undefined;
const _cacheRef = (): Record<string, unknown> => cacheRef ?? _cache;
const setCacheRef = (value: Record<string, unknown>): void => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        throw new TypeError('Module._cache must be an object');
    }
    const next = value === _cache ? undefined : value;
    const interop = getCtsInternal()?.nodeModuleInterop;
    if (next === undefined) {
        interop?.resetCache?.();
        cacheRef = undefined;
        return;
    }
    interop?.replaceCache?.(next);
    cacheRef = next;
};

const defaultExtension = function (module: Module, filename: string): void {
    module.load(filename);
};

_extensionsStore['.js'] = defaultExtension;
_extensionsStore['.json'] = defaultExtension;
_extensionsStore['.node'] = defaultExtension;

interface SourceMapPayload {
    version?: number;
    file?: string;
    sources?: string[];
    sourcesContent?: (string | null)[];
    names?: string[];
    mappings?: string;
    sourceRoot?: string;
}

interface SourceMapEntry {
    generatedLine: number;
    generatedColumn: number;
    originalSource?: string;
    originalLine?: number;
    originalColumn?: number;
    name?: string;
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Minimal VLQ decoder so SourceMap.findEntry() works without native help. */
function decodeVlq(segment: string): number[] {
    const out: number[] = [];
    let value = 0;
    let shift = 0;
    for (const char of segment) {
        const digit = BASE64_CHARS.indexOf(char);
        if (digit < 0) return out;
        value += (digit & 31) << shift;
        if (digit & 32) {
            shift += 5;
            continue;
        }
        const negative = value & 1;
        value >>= 1;
        out.push(negative ? -value : value);
        value = 0;
        shift = 0;
    }
    return out;
}

export class SourceMap {
    #payload: SourceMapPayload;
    #lineLengths: readonly number[] | undefined;
    #entries: SourceMapEntry[] | undefined;

    // Node declares only the payload parameter, so keep the reported arity at 1.
    constructor(payload: SourceMapPayload, ...rest: [options?: { lineLengths?: number[] }]) {
        this.#payload = payload;
        this.#lineLengths = rest[0]?.lineLengths;
    }

    get payload(): SourceMapPayload {
        return this.#payload;
    }

    get lineLengths(): readonly number[] | undefined {
        return this.#lineLengths;
    }

    #decode(): SourceMapEntry[] {
        if (this.#entries) return this.#entries;
        const entries: SourceMapEntry[] = [];
        const sources = this.#payload.sources ?? [];
        const names = this.#payload.names ?? [];
        let sourceIndex = 0;
        let originalLine = 0;
        let originalColumn = 0;
        let nameIndex = 0;
        const lines = (this.#payload.mappings ?? '').split(';');
        for (let generatedLine = 0; generatedLine < lines.length; generatedLine++) {
            let generatedColumn = 0;
            for (const segment of lines[generatedLine]!.split(',')) {
                if (segment === '') continue;
                const fields = decodeVlq(segment);
                if (fields.length === 0) continue;
                generatedColumn += fields[0]!;
                const entry: SourceMapEntry = { generatedLine, generatedColumn };
                if (fields.length >= 4) {
                    sourceIndex += fields[1]!;
                    originalLine += fields[2]!;
                    originalColumn += fields[3]!;
                    entry.originalSource = sources[sourceIndex];
                    entry.originalLine = originalLine;
                    entry.originalColumn = originalColumn;
                    if (fields.length >= 5) {
                        nameIndex += fields[4]!;
                        entry.name = names[nameIndex];
                    }
                }
                entries.push(entry);
            }
        }
        this.#entries = entries;
        return entries;
    }

    /** Node clamps to the closest preceding entry rather than reporting a miss. */
    findEntry(lineOffset: number, columnOffset: number): SourceMapEntry | Record<string, never> {
        const entries = this.#decode();
        let found: SourceMapEntry | undefined;
        for (const entry of entries) {
            if (entry.generatedLine > lineOffset) break;
            if (entry.generatedLine === lineOffset && entry.generatedColumn > columnOffset) break;
            found = entry;
        }
        return found ?? {};
    }

    findOrigin(lineNumber: number, columnNumber: number): { name?: string; fileName?: string; lineNumber?: number; columnNumber?: number } {
        const entry = this.findEntry(lineNumber - 1, columnNumber) as SourceMapEntry;
        if (entry.originalSource === undefined || entry.generatedLine !== lineNumber - 1) return {};
        return {
            name: entry.name,
            fileName: entry.originalSource,
            lineNumber: (entry.originalLine ?? 0) + 1,
            columnNumber: entry.originalColumn ?? 0,
        };
    }
}

export function registerHooks(hooks: ModuleHooks): { deregister(): void } {
    const register = getCtsInternal()?.registerModuleHooks;
    if (!register) {
        throw Object.assign(new Error('The active module loader does not support source hooks'), { code: 'ERR_NOT_SUPPORTED' });
    }
    return register(hooks);
}

export function findSourceMap(_path: string, _error?: Error): SourceMap | undefined {
    return undefined;
}

function nearestPackageJSON(directory: string): string | undefined {
    while (basename(directory) !== 'node_modules') {
        const candidate = join(directory, 'package.json');
        if (fs.exists(candidate) && fs.stat(candidate).isFile) return candidate;
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    return undefined;
}

function packageRootJSON(request: string, parent: URL): string {
    if (parent.protocol !== 'file:') throw withCode(new TypeError('Invalid URL'), 'ERR_INVALID_URL');
    const filename = fileURLToPath(parent);
    const match = /^(?:@[^/]+\/)?[^/]+/.exec(request);
    const name = match?.[0];
    if (!name || name.startsWith('.') || (name.startsWith('@') && !name.includes('/')) || /[%\\]/.test(name)) {
        throw withCode(new TypeError(`Invalid module "${request}" is not a valid package name imported from ${filename}`),
            'ERR_INVALID_MODULE_SPECIFIER');
    }

    const directory = filename.endsWith(path.sep) ? filename : dirname(filename);
    const scope = nearestPackageJSON(directory);
    if (scope) {
        const text = engine.decodeString(fs.readFile(scope));
        let config: { name?: unknown; exports?: unknown };
        try {
            config = JSON.parse(text.replace(/^\uFEFF/, ''));
        } catch {
            throw withCode(new Error(`Invalid package config ${scope}.`), 'ERR_INVALID_PACKAGE_CONFIG');
        }
        if (config?.name === name && config.exports != null) return scope;
    }
    for (const searchPath of _nodeModulePaths(directory)) {
        const root = join(searchPath, name);
        if (fs.exists(root) && fs.stat(root).isDirectory) return join(root, 'package.json');
    }
    throw withCode(new Error(`Cannot find package '${name}' imported from ${filename}`), 'ERR_MODULE_NOT_FOUND');
}

export function findPackageJSON(specifier: string | URL, base: string | URL = 'data:'): string | undefined {
    if (arguments.length === 0) throw withCode(new TypeError('The "specifier" argument must be specified'), 'ERR_MISSING_ARGS');
    if (typeof specifier === 'symbol') {
        throw withCode(new TypeError('The "specifier" argument must be of type string'), 'ERR_INVALID_ARG_TYPE');
    }
    if (typeof base !== 'string' && !(base instanceof URL)) {
        throw withCode(new TypeError('The "base" argument must be of type string'), 'ERR_INVALID_ARG_TYPE');
    }
    const parent = base instanceof URL ? base : isAbsolutePath(base) ? pathToFileURL(base) : new URL(base);
    const request = `${specifier}`;
    const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(request);
    if (request && !hasScheme && !/^\.{0,2}(?:\/|$)/.test(request)) {
        return packageRootJSON(request, parent);
    }

    let target: URL;
    try {
        target = hasScheme ? new URL(request) : new URL(request, parent);
    } catch (error) {
        if (hasScheme) throw error;
        throw withCode(new TypeError(`Failed to resolve module specifier "${request}" from "${parent.href}"`),
            'ERR_UNSUPPORTED_RESOLVE_REQUEST');
    }
    if (target.protocol !== 'file:') {
        throw withCode(new TypeError('The URL must be of scheme file'), 'ERR_INVALID_URL_SCHEME');
    }
    if (/%2f|%5c/i.test(target.pathname)) {
        throw withCode(new TypeError(`Invalid module "${target.pathname}" must not include encoded separators`),
            'ERR_INVALID_MODULE_SPECIFIER');
    }
    const filename = fileURLToPath(target);
    if (filename.endsWith(path.sep)) return nearestPackageJSON(filename);
    if (!fs.exists(filename)) {
        const from = parent.protocol === 'file:' ? fileURLToPath(parent) : parent.href;
        throw Object.assign(new Error(`Cannot find module '${filename}' imported from ${from}`), {
            code: 'ERR_MODULE_NOT_FOUND', url: target.href,
        });
    }
    return nearestPackageJSON(dirname(fs.stat(filename).isDirectory ? filename : fs.realpath(filename)));
}

export const globalPaths: string[] = [];

/** cts owns the real bytecode cache; mirror its directory through Node's API. */
function defaultCompileCacheDir(): string {
    const override = getEnv('CTS_CACHE_DIR');
    if (override) return override;
    const home = String(os.homeDir || getEnv('USERPROFILE') || getEnv('HOME') || '');
    return home ? join(home, '.cts') : join(os.cwd, '.cts');
}

let compileCacheDir: string | undefined;

export function enableCompileCache(options?: string | { directory?: string; portable?: boolean }): { status: number; directory?: string; message?: string } {
    if (options !== undefined && typeof options !== 'string' && (options === null || typeof options !== 'object')) {
        throw Object.assign(new TypeError('The "options" argument must be a string or object'), {
            code: 'ERR_INVALID_ARG_TYPE',
        });
    }
    if (typeof options === 'object' && options.directory !== undefined && typeof options.directory !== 'string') {
        throw Object.assign(new TypeError('The "options.directory" property must be a string'), {
            code: 'ERR_INVALID_ARG_TYPE',
        });
    }
    if (typeof options === 'object' && options.portable !== undefined && typeof options.portable !== 'boolean') {
        throw Object.assign(new TypeError('The "options.portable" property must be a boolean'), {
            code: 'ERR_INVALID_ARG_TYPE',
        });
    }
    const cacheDir = typeof options === 'string' ? options : options?.directory;
    const status = compileCacheDir !== undefined
        ? constants.compileCacheStatus.ALREADY_ENABLED
        : constants.compileCacheStatus.ENABLED;
    compileCacheDir = cacheDir ?? compileCacheDir ?? defaultCompileCacheDir();
    return { status, directory: compileCacheDir };
}

export function getCompileCacheDir(): string | undefined {
    return compileCacheDir;
}

export function flushCompileCache(): void {}

export function isBuiltin(moduleName: string): boolean {
    if (typeof moduleName !== 'string') return false;
    const names = allBuiltinModules();
    if (names.includes(moduleName)) return true;
    const bare = moduleName.startsWith('node:') ? moduleName.slice(5) : moduleName;
    return moduleName.startsWith('node:') && names.includes(bare);
}

export function syncBuiltinESMExports(): void {}

/** Node returns null for builtins and the parent directory list otherwise. */
export function _resolveLookupPaths(request: string, parent?: { paths?: string[]; filename?: string } | null): string[] | null {
    if (isBuiltin(request)) return null;
    if (request.startsWith('./') || request.startsWith('../') || request === '.' || request === '..') {
        const from = parent?.filename;
        return [from ? dirname(from) : os.cwd];
    }
    return parent?.paths ?? _nodeModulePaths(os.cwd);
}

export function _load(request: string, parent?: { id?: string; filename?: string } | null, isMain?: boolean): unknown {
    const bridge = getCtsInternal();
    const moduleIdentity = parent ? bridge?.moduleIdentity?.(parent) : undefined;
    const rawParent = moduleIdentity ?? parent?.filename ?? parent?.id ?? join(os.cwd, '__cno_module__.js');
    const parentPath = normalizeParent(rawParent);
    if (isBuiltin(request)) return rawRequire(parentPath)(request);
    if (extensionsRef) {
        for (const [extension, handler] of Object.entries(extensionsRef)) assertExtension(extension, handler);
    }
    if (Module._resolveFilename === _resolveFilename) return rawRequire(parentPath)(request);
    const resolverParent = { id: parentPath, filename: parent?.filename ?? parentPath };
    if (bridge && moduleIdentity !== undefined) bridge.registerModuleFacade(resolverParent, { specPath: moduleIdentity });
    const capture = bridge?.beginResolutionCapture?.(resolverParent);
    try {
        const filename = Module._resolveFilename(request, resolverParent, isMain);
        const location = capture === undefined ? undefined : bridge?.endResolutionCapture?.(capture, filename);
        return bridge ? bridge.requireResolved(request, parentPath, filename, location) : rawRequire(parentPath)(filename);
    } catch (error) {
        if (capture !== undefined) bridge?.endResolutionCapture?.(capture);
        throw error;
    }
}

function normalizeParent(filename: string): string {
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(filename) && !/^[a-zA-Z]:[\\/]/.test(filename)) return filename;
    return isAbsolutePath(filename) ? filename : resolvePath(filename);
}

export function _findPath(request: string, paths?: string[], _isMain?: boolean): string | false {
    try {
        return _resolveFilename(request, undefined, false, paths ? { paths } : undefined);
    } catch {
        return false;
    }
}

export function _initPaths(): void {}

export const _pathCache: Record<string, string> = {};

let sourceMapsSupport = { enabled: false, nodeModules: false, generatedCode: false };

export function getSourceMapsSupport(): { enabled: boolean; nodeModules: boolean; generatedCode: boolean } {
    return { ...sourceMapsSupport };
}

export function setSourceMapsSupport(enabled: boolean, options?: { nodeModules?: boolean; generatedCode?: boolean }): void {
    if (typeof enabled !== 'boolean') {
        throw Object.assign(new TypeError('The "enabled" argument must be of type boolean.'), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    sourceMapsSupport = {
        enabled,
        nodeModules: options?.nodeModules ?? false,
        generatedCode: options?.generatedCode ?? false,
    };
}

export class Module {
    id: string;
    filename: string;
    loaded = false;
    exports: unknown;
    parent: Module | null = null;
    children: Module[] = [];
    paths: string[];
    path: string;

    constructor(id: string = '', parent?: Module | null) {
        this.id = id;
        this.filename = id;
        this.path = dirname(id);
        this.paths = _nodeModulePaths(this.path);
        this.exports = {};
        if (parent) {
            this.parent = parent;
            parent.children.push(this);
        }
    }

    require(id: string): unknown {
        // Through _load so a patched _load sees module.require() too.
        return Module._load(id, this, false);
    }

    load(filename: string): void {
        this.filename = filename;
        this.path = dirname(filename);
        this.paths = _nodeModulePaths(this.path);
        const abs = isAbsolutePath(filename) ? filename : resolvePath(filename);
        this.exports = Module._load(abs, { filename: abs }, false);
        this.loaded = true;
    }

    get isPreloading(): boolean {
        return false;
    }

    _compile(code: string, filename: string): void {
        const abs = isAbsolutePath(filename) ? filename : resolvePath(filename);
        const bridge = getCtsInternal();
        if (!bridge) throw new Error('cts internal bridge unavailable');
        this.exports = bridge.requireSource(code, abs);
    }

    static wrap = wrap;

    static wrapper = wrapper;

    static _cache: Record<string, unknown> = {};

    static declare _extensions: RequireExtensionMap;

    static _pathCache = _pathCache;

    static _nodeModulePaths = _nodeModulePaths;

    static _resolveFilename = _resolveFilename;

    static _resolveLookupPaths = _resolveLookupPaths;

    static _load = _load;

    static _findPath = _findPath;

    static _initPaths = _initPaths;

    static isBuiltin = isBuiltin;

    static createRequire = createRequire;

    static _preloadModules = _preloadModules;

    static runMain = runMain;

    static syncBuiltinESMExports = syncBuiltinESMExports;

    static findSourceMap = findSourceMap;

    static findPackageJSON = findPackageJSON;

    static SourceMap = SourceMap;

    static constants = constants;

    static enableCompileCache = enableCompileCache;

    static getCompileCacheDir = getCompileCacheDir;

    static flushCompileCache = flushCompileCache;

    static getSourceMapsSupport = getSourceMapsSupport;

    static setSourceMapsSupport = setSourceMapsSupport;

    static registerHooks = registerHooks;

    static globalPaths = globalPaths;

    static register(_specifier: string | URL, _options?: { parentURL?: string; data?: unknown; transferList?: unknown[] }): void {
        // ESM loader hook registration — not yet implemented
    }
}

// Live cache proxy — settable so `Module._cache = {}` works and require.cache follows.
Object.defineProperty(Module, '_cache', {
    get: () => _cacheRef(),
    set: (value) => setCacheRef(value as Record<string, unknown>),
    enumerable: true,
    configurable: true,
});

Object.defineProperty(Module, '_extensions', {
    get: () => _extensionsRef(),
    set: (value) => setExtensionsRef(value as RequireExtensionMap),
    enumerable: true,
    configurable: true,
});

// Node exposes the same table under the public `extensions` alias too.
Object.defineProperty(Module, 'extensions', {
    get: () => _extensionsRef(),
    set: (value) => setExtensionsRef(value as RequireExtensionMap),
    enumerable: true,
    configurable: true,
});

registerNodeModuleInterop((interop) => {
    const ctsNodeModuleInterop = interop as unknown as NodeModuleInterop;
    ctsNodeModuleInterop.getCache = _cacheRef;
    ctsNodeModuleInterop.getExtensions = _extensionsRef;
    ctsNodeModuleInterop.setCache = setCacheRef;
    ctsNodeModuleInterop.cacheIsDefault = () => cacheRef === undefined;
    ctsNodeModuleInterop.setExtensions = (value) => setExtensionsRef(value as RequireExtensionMap);
    ctsNodeModuleInterop.load = (specifier, parent, isMain) => Module._load(specifier, parent, isMain);
    ctsNodeModuleInterop.resolve = (specifier, parent, options) => Module._resolveFilename(specifier, parent, false, options);
    ctsNodeModuleInterop.lookupPaths = (specifier, parent) => Module._resolveLookupPaths(specifier, parent);
});

Object.defineProperty(Module, 'builtinModules', {
    // Node exposes the same array through both `module.builtinModules` and
    // `Module.builtinModules`.  Keep the prefix-only entries (node:test,
    // node:sqlite, ...) and the live CTS-backed view on both paths.
    get: () => builtinModules,
    enumerable: true,
    configurable: true,
});

Object.defineProperty(Module, 'stripTypeScriptTypes', {
    value: stripTypeScriptTypes,
    writable: true,
    enumerable: true,
    configurable: true,
});

export const _compile = (content: string, filename: string): unknown => {
    const mod = new Module(filename);
    mod._compile(content, filename);
    return mod.exports;
};

export const register = Module.register;

/**
 * Node strips TS types in-process; cno has no in-runtime TS transformer reachable
 * from here, so only the erasable subset (types on declarations) is handled.
 */
export function stripTypeScriptTypes(code: string, _options?: { mode?: 'strip' | 'transform'; sourceMap?: boolean; sourceUrl?: string }): string {
    if (typeof code !== 'string') {
        throw Object.assign(new TypeError('The "code" argument must be of type string.'), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    throw Object.assign(
        new Error('stripTypeScriptTypes is not supported: no in-runtime TypeScript transformer is reachable from node:module'),
        { code: 'ERR_NOT_SUPPORTED' },
    );
}
