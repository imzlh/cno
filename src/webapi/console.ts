/**
 * Web/global console facade.
 *
 * The native console module owns formatting and output. Keep this layer thin so
 * globalThis.console behaves the same as import.meta.use('console').
 */

const internal = import.meta.use('console');
type ConsoleMethod = keyof typeof internal;
type NativeConsoleFunction = (this: typeof internal, ...args: unknown[]) => unknown;

let inspectionDepth: number | undefined;

export function setConsoleDepth(depth = 2): void {
    inspectionDepth = depth === 0 ? Infinity : depth;
}

function inspectArgs(args: unknown[]): unknown[] {
    const depth = inspectionDepth;
    if (depth === undefined || !args.length) return args;
    const first = args[0];
    const placeholders = typeof first === 'string' && args.length > 1 && first.includes('%')
        ? first.matchAll(/%[%sdifjoOc]/g) : undefined;
    if (depth === 2 && !placeholders) return args;
    for (let index = typeof first === 'string' ? 1 : 0; index < args.length; index++) {
        let specifier = placeholders?.next().value?.[0];
        while (specifier === '%%') specifier = placeholders?.next().value?.[0];
        if (specifier && specifier !== '%o' && specifier !== '%O') continue;
        if (depth === 2 && specifier !== '%o') continue;
        const value = args[index];
        if (value === null || typeof value !== 'object') continue;
        const output = internal.inspect(value, { depth });
        args[index] = index === 0 && args.length > 1 ? output.replaceAll('%', '%%') : output;
    }
    return args;
}

function call(name: ConsoleMethod, fallback: ConsoleMethod, args: unknown[]): void {
    const fn = internal[name] ?? internal[fallback];
    if (typeof fn === 'function') Reflect.apply(fn as NativeConsoleFunction, internal, args);
}

function format(...allArgs: unknown[]): string {
    const fn = internal.format;
    return typeof fn === 'function'
        ? String(Reflect.apply(fn, internal, allArgs))
        : allArgs.map(String).join(' ');
}

// Deno exposes console as a namespace object: its prototype is a dedicated,
// property-less object backed by Object.prototype — not Object.prototype
// itself (whose own methods would show up in getOwnPropertyNames).
const webConsole = Object.assign(Object.create({}), {
    log(...args: unknown[]) {
        call('log', 'log', inspectArgs(args));
    },

    info(...args: unknown[]) {
        call('info', 'log', inspectArgs(args));
    },

    warn(...args: unknown[]) {
        call('warn', 'error', inspectArgs(args));
    },

    error(...args: unknown[]) {
        call('error', 'log', inspectArgs(args));
    },

    debug(...args: unknown[]) {
        call('debug', 'log', inspectArgs(args));
    },

    dir(obj?: unknown, options?: { depth?: number; colors?: boolean }) {
        if (inspectionDepth !== undefined && options?.depth === undefined) options = { ...options, depth: inspectionDepth };
        call('dir', 'log', options === undefined ? [obj] : [obj, options]);
    },

    dirxml(...args: unknown[]) {
        call('dirxml', 'log', inspectArgs(args));
    },

    table(data?: unknown, columns?: readonly string[]) {
        call('table', 'log', columns === undefined ? [data] : [data, columns]);
    },

    trace(...args: unknown[]) {
        call('trace', 'error', inspectArgs(args));
    },

    clear() {
        call('clear', 'log', []);
    },

    assert(condition?: unknown, ...args: unknown[]) {
        call('assert', 'error', [condition, ...(condition ? args : inspectArgs(args))]);
    },

    count(label?: string) {
        call('count', 'log', label === undefined ? [] : [label]);
    },

    countReset(label?: string) {
        call('countReset', 'warn', label === undefined ? [] : [label]);
    },

    time(label?: string) {
        call('time', 'log', label === undefined ? [] : [label]);
    },

    timeLog(label?: string, ...args: unknown[]) {
        call('timeLog', 'log', [label === undefined ? 'default' : label, ...inspectArgs(args)]);
    },

    timeEnd(label?: string) {
        call('timeEnd', 'log', label === undefined ? [] : [label]);
    },

    timeStamp(label?: string) {
        call('timeStamp', 'log', label === undefined ? [] : [label]);
    },

    group(...args: unknown[]) {
        call('group', 'log', inspectArgs(args));
    },

    groupCollapsed(...args: unknown[]) {
        call('groupCollapsed', 'group', inspectArgs(args));
    },

    groupEnd() {
        call('groupEnd', 'log', []);
    },

    profile(_label?: string) { },
    profileEnd(_label?: string) { },

    format,
});

Object.defineProperty(globalThis, 'console', {
    value: webConsole,
    writable: true,
    enumerable: true,
    configurable: true,
});
