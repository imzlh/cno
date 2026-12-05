import path from '../path';
import { getCtsBridge } from './cts-bridge';

const engine = import.meta.use('engine');
const os = import.meta.use('os');
const evbus = import.meta.use('evbus');

export interface ModuleLoaderLocation {
    readonly specPath: string;
    readonly localPath?: string;
}

export interface ModuleFacade {
    readonly id?: string;
    readonly filename?: string;
    readonly loaded?: boolean;
    exports: unknown;
}

export interface ModuleLoaderRuntime {
    readonly entry: string | undefined;
    resolve(specifier: string, parent: string): ModuleLoaderLocation;
    resolveFinalTarget?(specifier: string, parent: string): ModuleLoaderLocation;
    require(specifier: string, parent: string): unknown;
    requireLocation(location: ModuleLoaderLocation): unknown;
    requireSource(source: string, filename: string): unknown;
    getModule(specifier: string): ModuleFacade | undefined;
}

export interface ModuleResolveContext {
    parentURL?: string;
    conditions?: string[];
    importAttributes?: Record<string, unknown>;
}

export interface ModuleResolveResult {
    url: string;
    format?: string | null;
    shortCircuit?: boolean;
}

export interface ModuleLoadContext {
    format?: string | null;
    conditions?: string[];
    importAttributes?: Record<string, unknown>;
}

export interface ModuleLoadResult {
    format?: string | null;
    source?: string | Uint8Array | ArrayBuffer | null;
    shortCircuit?: boolean;
}

export interface ModuleHooks {
    resolve?: (
        specifier: string,
        context: ModuleResolveContext,
        next: (specifier: string, context?: ModuleResolveContext) => ModuleResolveResult,
    ) => ModuleResolveResult;
    load?: (
        url: string,
        context: ModuleLoadContext,
        next: (url: string, context?: ModuleLoadContext) => ModuleLoadResult,
    ) => ModuleLoadResult;
}

export interface NodeModuleInterop {
    getCache?: () => Record<string, unknown>;
    getExtensions?: () => Record<string, unknown>;
    setCache?: (value: Record<string, unknown>) => void;
    setExtensions?: (value: Record<string, unknown>) => void;
    replaceCache?: (value: Record<string, unknown>) => void;
    resetCache?: () => void;
    cacheIsDefault?: () => boolean;
    load?: (specifier: string, parent: { filename: string; id: string }, isMain: boolean) => unknown;
    resolve?: (specifier: string, parent: { filename: string; id: string }, options?: { paths?: string[] }) => string;
    lookupPaths?: (specifier: string, parent: { filename: string; id: string }) => string[] | null;
}

export interface ModuleLoaderOptions {
    readonly builtinModules: readonly string[];
    readonly moduleHooks?: {
        registerModuleHooks(hooks: ModuleHooks): { deregister(): void };
    };
    readonly resolveForInspection?: (
        specifier: string,
        parent: string,
        options?: { paths?: string[]; esm?: boolean },
    ) => ModuleLoaderLocation;
    readonly specToLocalPath?: (specifier: string) => string | null;
}

export interface ModuleLoaderBridge {
    mkRequire(parent: string): NodeJS.Require;
    requireResolved(
        specifier: string,
        parent: string,
        resolvedSpecifier: string,
        captured?: ModuleLoaderLocation,
    ): unknown;
    beginResolutionCapture?(): object;
    endResolutionCapture?(capture: object, resolvedSpecifier?: string): ModuleLoaderLocation | undefined;
    requireSource(source: string, filename: string): unknown;
    preloadModule(specifier: string, parent: string): unknown;
    getModule(specifier: string): ModuleFacade | undefined;
    builtinModules: readonly string[];
    registerModuleHooks?: (hooks: ModuleHooks) => { deregister(): void };
    nodeModuleInterop: NodeModuleInterop;
    rememberLocation(location: ModuleLoaderLocation): void;
    moduleIdentity(module: object): string | undefined;
    registerModuleFacade(module: object, location: ModuleLoaderLocation): void;
    cacheView: Record<string, unknown>;
    cache: {
        get(key: string): unknown;
        has(key: string): boolean;
        set(key: string, value: unknown): void;
        delete(key: string): boolean;
        keys(): IterableIterator<string>;
    };
}

interface RawRequire {
    (specifier: string): unknown;
    resolve(specifier: string): string;
}

function attachRequireProperties(
    require: NodeJS.Require,
    bridge: ModuleLoaderBridge,
    main: () => unknown,
): void {
    Object.defineProperties(require, {
        cache: {
            get: () => bridge.nodeModuleInterop.getCache?.() ?? bridge.cacheView,
            set: value => bridge.nodeModuleInterop.setCache?.(value),
            enumerable: true,
            configurable: true,
        },
        extensions: {
            get: () => bridge.nodeModuleInterop.getExtensions?.(),
            set: value => bridge.nodeModuleInterop.setExtensions?.(value),
            enumerable: true,
            configurable: true,
        },
        main: { get: main, enumerable: true, configurable: true },
    });
}

export function createModuleRequire(location: ModuleLoaderLocation, fallback: RawRequire, module?: object): NodeJS.Require {
    const bridge = getCtsBridge() as unknown as ModuleLoaderBridge | undefined;
    if (!bridge?.mkRequire) return fallback as NodeJS.Require;
    if (module) bridge.registerModuleFacade(module, location);
    bridge.rememberLocation(location);
    const raw = bridge.mkRequire(location.specPath);
    const interop = bridge.nodeModuleInterop;
    const parent = { id: location.specPath, filename: location.localPath ?? location.specPath };
    const require = ((specifier: string) => interop.load
        ? interop.load(specifier, parent, false) : raw(specifier)) as NodeJS.Require;
    const resolve = ((specifier: string, options?: { paths?: string[] }) => interop.resolve
        ? interop.resolve(specifier, parent, options) : raw.resolve(specifier, options)) as NodeJS.RequireResolve;
    resolve.paths = specifier => interop.lookupPaths?.(specifier, parent) ?? null;
    require.resolve = resolve;
    attachRequireProperties(require, bridge, () => raw.main);
    return require;
}

export function installModuleLoader(runtime: ModuleLoaderRuntime, options: ModuleLoaderOptions): () => boolean {
    const existing = getCtsBridge();
    const previousOwnedRequire = typeof existing?.mkRequire === 'function';
    const bridge = (existing ?? {}) as Partial<ModuleLoaderBridge> & Record<string, unknown>;
    const previousInterop = bridge.nodeModuleInterop;
    const interop = previousInterop !== null && typeof previousInterop === 'object'
        ? previousInterop as NodeModuleInterop : {};
    const locations: Record<string, ModuleLoaderLocation> = Object.create(null);
    const identities: Record<string, ModuleLoaderLocation> = Object.create(null);
    const moduleIdentities = new WeakMap<object, string>();
    const overrides: Record<string, unknown> = Object.create(null);
    let overrideCount = 0;
    let replacementCache: Record<string, unknown> | undefined;
    type ResolutionCapture = { locations: ModuleLoaderLocation[] };
    const resolutionCaptures: ResolutionCapture[] = [];
    const own = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
    const keyFor = (location: ModuleLoaderLocation): string => (location.localPath ?? location.specPath).replace(/\\/g, '/');
    const remember = (location: ModuleLoaderLocation): ModuleLoaderLocation => {
        const known = identities[location.specPath];
        const resolved = known?.localPath && !location.localPath ? known : location;
        locations[keyFor(resolved)] = resolved;
        identities[resolved.specPath] = resolved;
        identities[keyFor(resolved)] = resolved;
        return resolved;
    };
    const getModule = (key: string): ModuleFacade | undefined => {
        const location = locations[key];
        return runtime.getModule(location?.specPath ?? key);
    };
    const cache = {
        get(key: string): unknown {
            return own(overrides, key) ? overrides[key] : getModule(key);
        },
        has(key: string): boolean {
            return own(overrides, key) || getModule(key) !== undefined;
        },
        set(key: string, value: unknown): void {
            if (!own(overrides, key)) overrideCount++;
            overrides[key] = value;
        },
        delete(key: string): boolean {
            const existed = own(overrides, key);
            if (existed) {
                delete overrides[key];
                overrideCount--;
            }
            return existed;
        },
        *keys(): IterableIterator<string> {
            for (const key of Object.keys(locations)) {
                if (getModule(key) !== undefined && !own(overrides, key)) yield key;
            }
            yield* Object.keys(overrides);
        },
    };
    const cacheView = bridge.cacheView ?? new Proxy(Object.create(null) as Record<string, unknown>, {
        get: (_target, key) => {
            if (typeof key === 'string') return bridge.cache?.get(key.replace(/\\/g, '/'));
        },
        has: (_target, key) => typeof key === 'string' && (bridge.cache?.has(key.replace(/\\/g, '/')) ?? false),
        set: (_target, key, value) => {
            if (typeof key === 'string') bridge.cache?.set(key.replace(/\\/g, '/'), value);
            return true;
        },
        deleteProperty: (_target, key) => {
            if (typeof key === 'string') bridge.cache?.delete(key.replace(/\\/g, '/'));
            return true;
        },
        ownKeys: () => [...(bridge.cache?.keys() ?? [])]
            .map(key => path.sep === '\\' ? key.replace(/\//g, '\\') : key),
        getOwnPropertyDescriptor: (_target, key) => {
            const current = bridge.cache;
            if (typeof key !== 'string' || !current?.has(key.replace(/\\/g, '/'))) return undefined;
            return { value: current.get(key.replace(/\\/g, '/')), enumerable: true, writable: true, configurable: true };
        },
    });
    const resolve = (specifier: string, parent: string, resolveOptions?: { paths?: string[]; esm?: boolean }): ModuleLoaderLocation => {
        const inspect = (from: string): ModuleLoaderLocation => options.resolveForInspection
            ? options.resolveForInspection(specifier, from, { esm: resolveOptions?.esm })
            : runtime.resolve(specifier, from);
        const resolveOne = (from: string): ModuleLoaderLocation => {
            const capture = resolutionCaptures[resolutionCaptures.length - 1];
            const location = capture ? runtime.resolve(specifier, from) : inspect(from);
            capture?.locations.push(location);
            return location;
        };
        if (resolveOptions?.paths === undefined || specifier.startsWith('.') || path.isAbsolute(specifier) ||
            /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)) return remember(resolveOne(parent));
        if (!Array.isArray(resolveOptions.paths)) {
            throw Object.assign(new TypeError('The "options.paths" property must be an array'), { code: 'ERR_INVALID_ARG_TYPE' });
        }
        let lastError: unknown;
        for (const directory of resolveOptions.paths) {
            if (typeof directory !== 'string') {
                throw Object.assign(new TypeError('The "options.paths" entries must be strings'), { code: 'ERR_INVALID_ARG_TYPE' });
            }
            try {
                return remember(resolveOne(path.join(path.resolve(directory), '__cno_require__.js')));
            } catch (error) {
                const code = error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
                if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND' && code !== 'ENOENT') throw error;
                lastError = error;
            }
        }
        throw lastError ?? Object.assign(new Error(`Cannot find module '${specifier}'`), { code: 'MODULE_NOT_FOUND' });
    };
    const loadLocation = (location: ModuleLoaderLocation): unknown => {
        const key = keyFor(location);
        const store = replacementCache ?? overrides;
        const storeKey = replacementCache && path.sep === '\\' ? key.replace(/\//g, '\\') : key;
        const cached = own(store, storeKey) ? store[storeKey] : undefined;
        if (own(store, storeKey) && cached !== getModule(key)) {
            return cached !== null && (typeof cached === 'object' || typeof cached === 'function')
                ? Reflect.get(cached, 'exports') : undefined;
        }
        const result = runtime.requireLocation(location);
        if (replacementCache && !own(store, storeKey)) store[storeKey] = getModule(key);
        return result;
    };
    const normalizedLocation = (specifier: string): string => specifier.replace(/\\/g, '/');
    const sameLocation = (specifier: string, location: ModuleLoaderLocation): boolean => {
        const normalized = normalizedLocation(specifier);
        return normalized === normalizedLocation(location.specPath) ||
            location.localPath !== undefined && normalized === normalizedLocation(location.localPath);
    };
    const beginResolutionCapture = (): ResolutionCapture => {
        const capture: ResolutionCapture = { locations: [] };
        resolutionCaptures.push(capture);
        return capture;
    };
    const endResolutionCapture = (capture: object, resolvedSpecifier?: string): ModuleLoaderLocation | undefined => {
        const typed = capture as ResolutionCapture;
        const index = resolutionCaptures.lastIndexOf(typed);
        if (index !== -1) resolutionCaptures.splice(index, 1);
        if (typeof resolvedSpecifier !== 'string') return undefined;
        for (let index = typed.locations.length - 1; index >= 0; index--) {
            const location = typed.locations[index]!;
            if (sameLocation(resolvedSpecifier, location)) return location;
        }
        return undefined;
    };
    const requireResolved = (
        _specifier: string,
        parent: string,
        resolvedSpecifier: string,
        captured?: ModuleLoaderLocation,
    ): unknown => {
        const location = captured && sameLocation(resolvedSpecifier, captured)
            ? captured
            : runtime.resolveFinalTarget
                ? runtime.resolveFinalTarget(resolvedSpecifier, parent)
                : runtime.resolve(resolvedSpecifier, parent);
        return loadLocation(remember(location));
    };
    const mkRequire = (parent: string): NodeJS.Require => {
        const require = ((specifier: string): unknown => {
            if (overrideCount === 0 && replacementCache === undefined) {
                return runtime.require(specifier, parent);
            }
            const location = remember(runtime.resolve(specifier, parent));
            return loadLocation(location);
        }) as NodeJS.Require;
        require.resolve = ((specifier: string, resolveOptions?: { paths?: string[] }): string => {
            const location = resolve(specifier, parent, resolveOptions);
            if (location.specPath.startsWith('node:') || location.specPath === 'bun' || location.specPath.startsWith('bun:')) {
                return location.specPath;
            }
            return location.localPath ?? location.specPath;
        }) as NodeJS.RequireResolve;
        require.resolve.paths = () => null;
        attachRequireProperties(require, bridge as unknown as ModuleLoaderBridge, () =>
            runtime.entry ? runtime.getModule(runtime.entry) : undefined);
        return require;
    };
    const values = {
        mkRequire,
        requireResolved,
        beginResolutionCapture,
        endResolutionCapture,
        requireSource: (source: string, filename: string) => runtime.requireSource(source, filename),
        preloadModule: (specifier: string, parent: string) => mkRequire(parent)(specifier),
        getModule: (specifier: string) => getModule(specifier.replace(/\\/g, '/')),
        builtinModules: [...options.builtinModules],
        cache,
        cacheView,
        nodeModuleInterop: interop,
        rememberLocation: remember,
        moduleIdentity: (module: object): string | undefined => moduleIdentities.get(module),
        registerModuleFacade(module: object, location: ModuleLoaderLocation): void {
            moduleIdentities.set(module, location.specPath);
        },
        registerModuleHooks: options.moduleHooks?.registerModuleHooks,
        resolveEsmForInspection(specifier: string, parent: string, esm = true): string {
            const location = resolve(specifier, parent, { esm });
            return location.specPath.startsWith('node:') || location.specPath === 'bun' || location.specPath.startsWith('bun:')
                ? location.specPath : location.localPath ?? location.specPath;
        },
        specToLocalPath: options.specToLocalPath ?? ((specifier: string): string | null => {
            for (const location of Object.values(locations)) {
                if (location.specPath === specifier) return location.localPath ?? null;
            }
            return null;
        }),
    };
    const previousRequire = Object.getOwnPropertyDescriptor(globalThis, 'require');
    const restoreRequire = previousOwnedRequire ? undefined : previousRequire;
    const requireFunctions: Record<string, NodeJS.Require> = Object.create(null);
    const requireGetter = (): NodeJS.Require => {
        const parent = engine.getScriptOrModuleName(2) || runtime.entry || path.join(os.cwd, '__cno_require__.js');
        return requireFunctions[parent] ??= createModuleRequire(identities[parent] ?? { specPath: parent }, mkRequire(parent));
    };
    const dispose = (): boolean => {
        if (bridge.mkRequire !== mkRequire) return false;
        for (const key of Object.keys(values)) {
            if (key !== 'nodeModuleInterop' && key !== 'cacheView') Reflect.deleteProperty(bridge, key);
        }
        interop.replaceCache = undefined;
        interop.resetCache = undefined;
        if (Object.getOwnPropertyDescriptor(globalThis, 'require')?.get === requireGetter) {
            if (restoreRequire) Object.defineProperty(globalThis, 'require', restoreRequire);
            else Reflect.deleteProperty(globalThis, 'require');
        }
        return true;
    };
    try {
        for (const [key, value] of Object.entries(values)) {
            Reflect.set(bridge, key, value);
        }
        interop.replaceCache = value => { replacementCache = value; };
        interop.resetCache = () => { replacementCache = undefined; };
        if (!existing) evbus.set('cts.internal', 'bridge', bridge);
        evbus.emit('cts.internal', 'bridge-ready', bridge);
        if (bridge.mkRequire !== mkRequire) return dispose;
        if (interop.cacheIsDefault?.() === false) replacementCache = interop.getCache?.();
        if (bridge.mkRequire === mkRequire && (!previousRequire || previousRequire.configurable)) {
            Object.defineProperty(globalThis, 'require', {
                get: requireGetter,
                enumerable: previousRequire?.enumerable ?? true,
                configurable: true,
            });
        }
        return dispose;
    } catch (error) {
        try { dispose(); } catch {}
        throw error;
    }
}
