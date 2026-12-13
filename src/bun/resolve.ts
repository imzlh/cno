import { getCtsBridge } from '../node/_internal/cts-bridge';
import { join, resolvePath } from '../utils/path';

const os = import.meta.use('os');

function invalid(message: string): TypeError {
    const error = new TypeError(message) as TypeError & { code: string };
    error.code = 'ERR_INVALID_ARG_TYPE';
    return error;
}

function stringValue(value: unknown): string {
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a symbol to a string');
    try {
        return String(value);
    } catch (cause) {
        if (cause instanceof TypeError && cause.message === 'cannot convert symbol to string') {
            throw new TypeError('Cannot convert a symbol to a string');
        }
        throw cause;
    }
}

class ResolveMessage extends Error {
    readonly #code: string;
    readonly #requireStack?: string[];

    constructor(message: string, code: string, requireStack?: string[]) {
        super(message);
        this.#code = code;
        this.#requireStack = requireStack;
    }

    get name() { return 'ResolveMessage'; }
    get code() { return this.#code; }
    get requireStack() { return this.#requireStack; }
}

function missingResolveError(spec: string, parent: string, esm: boolean): ResolveMessage {
    if (!esm) {
        const suffix = parent ? `\nRequire stack:\n- ${parent}` : '';
        return new ResolveMessage(`Cannot find module '${spec}'${suffix}`, 'MODULE_NOT_FOUND', parent ? [parent] : []);
    }
    if (!parent) {
        const kind = spec.includes('/') || spec === '.' || spec === '..' ? 'module' : 'package';
        return new ResolveMessage(`Cannot find ${kind} '${spec}' from ''`, 'ERR_MODULE_NOT_FOUND');
    }
    const pathLike = !spec || /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/]|file:\/\/)/.test(spec);
    const name = pathLike ? spec : /^(?:@[^/]+\/)?[^/]+/.exec(spec)![0];
    return new ResolveMessage(`Cannot find ${pathLike ? 'module' : 'package'} '${name}' imported from ${parent}`, 'ERR_MODULE_NOT_FOUND');
}

export const resolveSync = (...args: [specifier?: unknown, from?: unknown, esm?: boolean]): string => {
    const [specifier, from, esm] = args;
    if (args.length === 0) throw invalid('Expected a specifier and a from path');
    if (specifier == null) throw invalid('specifier must be a string');
    if (args.length === 1) throw invalid('Expected a from path');
    if (from == null) throw invalid('from must be a string');
    if (args.length >= 3 && typeof esm !== 'boolean') throw invalid('esm must be a boolean');
    const spec = stringValue(specifier);
    const parent = stringValue(from);
    const resolve = getCtsBridge()?.resolveEsmForInspection;
    if (typeof resolve !== 'function') throw new Error('cts ESM inspection bridge unavailable');
    try {
        // Bun treats `from` as a directory, while CTS expects an importer file.
        return resolve(spec, join(resolvePath(parent, os.cwd), '__bun_resolve__.js'), esm !== false) as string;
    } catch (cause) {
        const code = (cause as { code?: string })?.code;
        if (code === 'ERR_UNKNOWN_BUILTIN_MODULE' && spec.startsWith('node:')) {
            throw new ResolveMessage(`No such built-in module: ${spec}`, code);
        }
        if (code === 'MODULE_NOT_FOUND' || code === 'ENOENT' || code === 'ERR_MODULE_NOT_FOUND'
            || code === 'ERR_UNKNOWN_BUILTIN_MODULE' || (code === 'ERR_INVALID_MODULE_SPECIFIER' && !spec)) {
            throw missingResolveError(spec, parent, esm !== false);
        }
        throw cause;
    }
};

export const resolve = async (...args: [specifier?: unknown, from?: unknown, esm?: boolean]): Promise<string> => {
    return Reflect.apply(resolveSync, undefined, args);
};

Object.defineProperties(resolveSync, {
    length: { value: 1, configurable: true },
});
Object.defineProperties(resolve, {
    length: { value: 1, configurable: true },
});
