/**
 * Error helpers shared across the Node polyfill.
 *
 * `code` lives in this module rather than in each caller so that the declared
 * return type carries it: a function typed `(): TypeError` loses `code` at
 * every call site even though the property is set at runtime.
 */

export function errorConstructorByName(name: string): new (message?: string) => Error {
    switch (name) {
        case 'EvalError': return EvalError;
        case 'RangeError': return RangeError;
        case 'ReferenceError': return ReferenceError;
        case 'SyntaxError': return SyntaxError;
        case 'TypeError': return TypeError;
        case 'URIError': return URIError;
        default: return Error;
    }
}

// Node attaches a `.code` to nearly every error it throws; bare Error/TypeError
// is a detectable divergence for callers that branch on err.code.
export function withCode<E extends Error>(error: E, code: string): E & { code: string } {
    const err = error as E & { code: string };
    err.code = code;
    return err;
}

export function unsupportedNodeMethod(name: string): never {
    throw Object.assign(new Error(`${name} is not supported by this runtime`), {
        code: 'ERR_METHOD_NOT_IMPLEMENTED',
    });
}

export function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

export class AbortError extends Error {
    name = 'AbortError';
    code = 'ABORT_ERR';
    declare cause?: unknown;

    constructor(reason?: unknown) {
        super('The operation was aborted');
        if (reason !== undefined) {
            Object.defineProperty(this, 'cause', {
                value: reason,
                configurable: true,
                enumerable: false,
                writable: true,
            });
        }
    }
}

export function createAbortError(reason?: unknown): Error & { code: string; cause?: unknown } {
    return new AbortError(reason);
}

export function addNumericSeparator(value: string): string {
    let result = '';
    let index = value.length;
    const start = value.charCodeAt(0) === 0x2d ? 1 : 0;
    for (; index >= start + 4; index -= 3) result = `_${value.slice(index - 3, index)}${result}`;
    return index === value.length ? value : `${value.slice(0, index)}${result}`;
}

export function describeReceived(actual: unknown): string {
    if (actual === null) return 'null';
    if (actual === undefined) return 'undefined';
    const t = typeof actual;
    if (t === 'string') return `type string ('${actual as string}')`;
    if (t === 'number') return `type number (${Object.is(actual, -0) ? '-0' : String(actual)})`;
    if (t === 'bigint') return `type bigint (${String(actual)}n)`;
    if (t === 'boolean') return `type boolean (${String(actual)})`;
    if (t === 'symbol') return `type symbol (${String(actual)})`;
    if (t === 'function') return `function ${(actual as { name?: string }).name ?? ''}`;
    if (t === 'object') {
        if (Object.getPrototypeOf(actual) === null) return '[Object: null prototype] {}';
        const ctor = (actual as object).constructor;
        return `an instance of ${ctor && ctor.name ? ctor.name : 'Object'}`;
    }
    return `type ${t}`;
}

export function describeReceivedCompat(value: unknown): string {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    const type = typeof value;
    if (type === 'string') return `type string ('${value as string}')`;
    if (type === 'number' || type === 'boolean' || type === 'bigint' || type === 'symbol') {
        return `type ${type} (${String(value)})`;
    }
    if (type === 'function') return `function ${(value as () => void).name}`;
    const name = Object.getPrototypeOf(value) === null ? null : (value as object).constructor?.name;
    return name ? `an instance of ${name}` : '[Object: null prototype] {}';
}

export function describeReceivedInstance(value: unknown): string {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    const type = typeof value;
    if (type === 'object' || type === 'function') {
        const ctor = Reflect.get(Object(value), 'constructor');
        const ctorName = typeof ctor === 'function' ? ctor.name : undefined;
        return `an instance of ${ctorName || 'Object'}`;
    }
    if (type === 'string') return `type string ('${String(value)}')`;
    if (type === 'bigint') return `type bigint (${String(value)}n)`;
    return `type ${type} (${String(value)})`;
}
