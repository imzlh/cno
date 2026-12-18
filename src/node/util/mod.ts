import * as types from './types';
import { deepEqual as _deepEqual } from '../_internal/deep-equal';
import { parseNodeEnv } from '../_internal/dotenv';
import { inspect, formatNumberNoColor, formatBigIntNoColor, hasBuiltInToString } from './inspect';
import type { InspectOptions } from './inspect';
import { errnoDescription, isErrorValue, systemErrorMap, systemErrorName } from '../../utils/errno';
import { sanitizeSurrogates } from '../../utils/bytes';
import { getEnv } from '../../utils/env';
import { describeReceived, withCode } from '../_internal/errors';

/**
 * Node.js util module
 * Utility functions
 */

const console = import.meta.use('console');
const os = import.meta.use('os');
const signalBinding = import.meta.use('signals');
export { types };

type AnyCallable = { bivarianceHack(...args: unknown[]): unknown }['bivarianceHack'];
type InheritableFunction = AnyCallable & { prototype: object };

// Type checks

export function isBoolean(value: unknown): value is boolean {
    return typeof value === 'boolean';
}

export function isNull(value: unknown): value is null {
    return value === null;
}

export function isNullOrUndefined(value: unknown): value is null | undefined {
    return value === null || value === undefined;
}

export function isNumber(value: unknown): value is number {
    return typeof value === 'number';
}

export function isString(value: unknown): value is string {
    return typeof value === 'string';
}

export function isSymbol(value: unknown): value is symbol {
    return typeof value === 'symbol';
}

export function isUndefined(value: unknown): value is undefined {
    return value === undefined;
}

export function isObject(value: unknown): value is object {
    return value !== null && typeof value === 'object';
}

export function isError(value: unknown): value is Error {
    return isErrorValue(value);
}

export function isFunction(value: unknown): value is AnyCallable {
    return typeof value === 'function';
}

export function isRegExp(value: unknown): value is RegExp {
    return value instanceof RegExp;
}

export function isArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

export function isDate(value: unknown): value is Date {
    return value instanceof Date;
}

export function isPrimitive(value: unknown): value is string | number | boolean | null | undefined | symbol | bigint {
    return value === null || (typeof value !== 'object' && typeof value !== 'function');
}

export function isBuffer(value: unknown): value is Uint8Array {
    return value instanceof Uint8Array;
}

const POSIX_SIGNALS: Record<string, number> = {
    SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5,
    SIGABRT: 6, SIGIOT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9,
    SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14,
    SIGTERM: 15, SIGSTKFLT: 16, SIGCHLD: 17, SIGCONT: 18, SIGSTOP: 19,
    SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24,
    SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28,
    SIGIO: 29, SIGPOLL: 29, SIGPWR: 30, SIGSYS: 31,
};

export function convertProcessSignalToExitCode(signal: NodeJS.Signals): number {
    const signalNumber = typeof signal === 'string'
        ? signalBinding?.signals[signal] ?? POSIX_SIGNALS[signal]
        : undefined;
    if (typeof signalNumber !== 'number') {
        const received = typeof signal === 'string' ? `'${signal}'` : String(signal);
        const error = new TypeError(`The argument 'signalCode' is invalid. Received ${received}`) as TypeError & { code: string };
        error.code = 'ERR_INVALID_ARG_VALUE';
        throw error;
    }
    return 128 + signalNumber;
}

// Formatting

export function format(first?: unknown, ...args: unknown[]): string {
    if (arguments.length === 0) return '';
    return formatWithOptionsInternal(undefined, [first, ...args]);
}

export function formatWithOptions(inspectOptions: InspectOptions, first?: unknown, ...args: unknown[]): string {
    if (typeof inspectOptions !== 'object' || inspectOptions === null) {
        throw new TypeError('The "inspectOptions" argument must be of type object.');
    }
    if (arguments.length === 1) return '';
    return formatWithOptionsInternal(inspectOptions, [first, ...args]);
}

function formatWithOptionsInternal(inspectOptions: InspectOptions | undefined, args: unknown[]): string {
    const opts = inspectOptions ?? {};
    const first = args[0];
    let a = 0;
    let str = '';
    let join = '';

    if (typeof first === 'string') {
        if (args.length === 1) return first;
        let tempStr: string;
        let lastPos = 0;

        for (let i = 0; i < first.length - 1; i++) {
            if (first.charCodeAt(i) === 37) { // '%'
                const nextChar = first.charCodeAt(++i);
                if (a + 1 !== args.length) {
                    switch (nextChar) {
                        case 115: { // 's'
                            const tempArg = args[++a];
                            if (typeof tempArg === 'number') {
                                tempStr = formatNumberNoColor(tempArg, opts);
                            } else if (typeof tempArg === 'bigint') {
                                tempStr = formatBigIntNoColor(tempArg, opts);
                            } else if (
                                typeof tempArg !== 'object' || tempArg === null || !hasBuiltInToString(tempArg)
                            ) {
                                tempStr = String(tempArg);
                            } else {
                                tempStr = inspect(tempArg, { ...opts, depth: 0, colors: false, compact: 3 });
                            }
                            break;
                        }
                        case 106: // 'j'
                            tempStr = tryStringify(args[++a]);
                            break;
                        case 100: { // 'd'
                            const tempNum = args[++a];
                            tempStr = formatNumericPlaceholder(
                                tempNum,
                                opts,
                                value => typeof value === 'bigint' ? value : Number(value),
                            );
                            break;
                        }
                        case 79: // 'O'
                            tempStr = inspect(args[++a], opts);
                            break;
                        case 111: // 'o'
                            tempStr = inspect(args[++a], {
                                ...opts,
                                showHidden: true,
                                showProxy: true,
                                depth: 4,
                            });
                            break;
                        case 105: { // 'i'
                            const tempInteger = args[++a];
                            // No radix: Node uses Number.parseInt, so '0x10' is 16.
                            tempStr = formatNumericPlaceholder(
                                tempInteger,
                                opts,
                                value => typeof value === 'bigint' ? value : parseInt(value as string),
                            );
                            break;
                        }
                        case 102: { // 'f'
                            const tempFloat = args[++a];
                            tempStr = formatNumericPlaceholder(tempFloat, opts, value => parseFloat(value as string));
                            break;
                        }
                        case 99: // 'c'
                            a += 1;
                            tempStr = '';
                            break;
                        case 37: // '%'
                            str += first.slice(lastPos, i);
                            lastPos = i + 1;
                            continue;
                        default:
                            continue;
                    }
                    if (lastPos !== i - 1) str += first.slice(lastPos, i - 1);
                    str += tempStr;
                    lastPos = i + 1;
                } else if (nextChar === 37) {
                    str += first.slice(lastPos, i);
                    lastPos = i + 1;
                }
            }
        }
        if (lastPos !== 0) {
            a++;
            join = ' ';
            if (lastPos < first.length) str += first.slice(lastPos);
        }
    }

    while (a < args.length) {
        const value = args[a];
        str += join;
        str += typeof value !== 'string' ? inspect(value, opts) : value;
        join = ' ';
        a++;
    }
    return str;
}

function formatNumericPlaceholder(
    value: unknown,
    opts: InspectOptions,
    convert: (value: unknown) => number | bigint,
): string {
    if (typeof value === 'symbol') return 'NaN';
    const converted = convert(value);
    return typeof converted === 'bigint'
        ? formatBigIntNoColor(converted, opts)
        : formatNumberNoColor(converted, opts);
}

function tryStringify(arg: unknown): string {
    try {
        const res = JSON.stringify(arg);
        return res === undefined ? 'undefined' : res;
    } catch (err) {
        if (err instanceof TypeError && /circular|cyclic/i.test(err.message)) {
            return '[Circular]';
        }
        throw err;
    }
}

// VT control characters

// Matches the common ANSI/VT escape forms used in terminal output:
//   - CSI: ESC [ ... command
//   - OSC: ESC ] ... BEL / ESC \
//   - DCS/PM/APC/SOS: ESC P/^/_/X ... ESC \
//   - Single-character ESC sequences
const VT_CONTROL_PATTERN =
    /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[PX^_][\s\S]*?\x1B\\|[@-Z\\-_])/g;

export function stripVTControlCharacters(value: string): string {
    return String(value).replace(VT_CONTROL_PATTERN, '');
}

const ANSI_STYLES: Record<string, readonly [open: string, close: string]> = Object.setPrototypeOf({
    reset: ['\x1B[0m', '\x1B[0m'],
    bold: ['\x1B[1m', '\x1B[22m'],
    dim: ['\x1B[2m', '\x1B[22m'],
    italic: ['\x1B[3m', '\x1B[23m'],
    underline: ['\x1B[4m', '\x1B[24m'],
    inverse: ['\x1B[7m', '\x1B[27m'],
    hidden: ['\x1B[8m', '\x1B[28m'],
    strikethrough: ['\x1B[9m', '\x1B[29m'],
    black: ['\x1B[30m', '\x1B[39m'],
    red: ['\x1B[31m', '\x1B[39m'],
    green: ['\x1B[32m', '\x1B[39m'],
    yellow: ['\x1B[33m', '\x1B[39m'],
    blue: ['\x1B[34m', '\x1B[39m'],
    magenta: ['\x1B[35m', '\x1B[39m'],
    cyan: ['\x1B[36m', '\x1B[39m'],
    white: ['\x1B[37m', '\x1B[39m'],
    gray: ['\x1B[90m', '\x1B[39m'],
    grey: ['\x1B[90m', '\x1B[39m'],
    bgBlack: ['\x1B[40m', '\x1B[49m'],
    bgRed: ['\x1B[41m', '\x1B[49m'],
    bgGreen: ['\x1B[42m', '\x1B[49m'],
    bgYellow: ['\x1B[43m', '\x1B[49m'],
    bgBlue: ['\x1B[44m', '\x1B[49m'],
    bgMagenta: ['\x1B[45m', '\x1B[49m'],
    bgCyan: ['\x1B[46m', '\x1B[49m'],
    bgWhite: ['\x1B[47m', '\x1B[49m'],
}, null);

export function styleText(format: string | string[], text: string, options?: { validateStream?: boolean }): string {
    if (typeof text !== 'string') {
        throw invalidArgType('text', 'string', text);
    }
    const formats = Array.isArray(format) ? format : [format];
    const validate = options?.validateStream !== false;
    let skipColorize = false;
    if (validate) {
        try {
            skipColorize = os.guessHandle(os.STDOUT_FILENO) !== 'tty';
        } catch {}
    }

    // Opens accumulate in order; closes are prepended so they unwind in
    // reverse, which is what Node emits for a multi-style array.
    let openCodes = '';
    let closeCodes = '';
    for (const name of formats) {
        if (name === 'none') continue;
        const style = ANSI_STYLES[name as string];
        if (style === undefined) {
            const err = new TypeError(
                `The argument 'format' must be one of: ${Object.keys(ANSI_STYLES).join(', ')}. Received ${JSON.stringify(name)}`,
            ) as TypeError & { code?: string };
            err.code = 'ERR_INVALID_ARG_VALUE';
            throw err;
        }
        openCodes += style[0];
        closeCodes = style[1] + closeCodes;
    }
    if (skipColorize) return text;
    return `${openCodes}${text}${closeCodes}`;
}

export function debuglog(section: string, callback?: (fn: (...args: unknown[]) => void) => void): (...args: unknown[]) => void {
    const raw = getEnv('NODE_DEBUG') ?? getEnv('DEBUG');
    if (!raw) return () => {};
    
    const enabled = raw.split(/[,\s]+/).some(part => part && (part === '*' || part.toLowerCase() === section.toLowerCase()));
    const logger = (...args: unknown[]) => {
        if (!enabled) return;
        console.error(`${section.toUpperCase()} ${format(...args)}`);
    };
    if (callback) callback(logger);
    return logger;
}

export const debug = debuglog;

export function toUSVString(value: unknown): string {
    return sanitizeSurrogates(String(value));
}

export function isDeepStrictEqual(a: unknown, b: unknown): boolean {
    return _deepEqual(a, b, true);
}

// inspect

export type { InspectOptions } from './inspect';
export { inspect } from './inspect';
// Myers line diff + assert's inspect option set. `assert` imports these to build
// Node-style `+ actual` / `- expected` messages; in Node this machinery also
// lives under util (internal/util/diff).
export {
    diff,
    inspectDiff,
    inspectForAssert,
    kOperations,
    myersDiff,
    printMyersDiff,
} from './diff';
export type { DiffEntry, DiffOperation } from './diff';
// Inheritance

export function inherits(constructor: InheritableFunction, superConstructor: InheritableFunction): void {
    if (constructor === undefined || constructor === null) {
        throw invalidArgType('ctor', 'function', constructor);
    }

    if (typeof superConstructor !== 'function') {
        throw invalidArgType('superCtor', 'function', superConstructor);
    }

    if (superConstructor.prototype === undefined) {
        throw invalidArgType('superCtor.prototype', 'object', superConstructor.prototype);
    }

    Object.setPrototypeOf(constructor.prototype, superConstructor.prototype);
    // Node leaves super_ writable and configurable; locking it makes a second
    // inherits() call on the same constructor throw.
    Object.defineProperty(constructor, 'super_', {
        value: superConstructor,
        writable: true,
        enumerable: false,
        configurable: true,
    });
}

// deprecate

export function deprecate<T extends AnyCallable>(fn: T, message: string, code?: string): T {
    let warned = false;

    const deprecated = function (this: ThisParameterType<T>, ...args: Parameters<T>): ReturnType<T> {
        // Read the global lazily: a static `../process` import from util would cycle.
        const proc = (globalThis as { process?: object }).process;
        // Node checks noDeprecation SYNCHRONOUSLY here, before emitWarning, and does
        // NOT consume the once-flag when suppressed — a later call with the flag
        // cleared still warns. Verified against v24.18 (emitWarning spy 0 then 1).
        const suppressed = proc !== undefined && proc !== null &&
            Boolean(Reflect.get(proc, 'noDeprecation'));
        if (!warned && !suppressed) {
            warned = true;
            // Routing through process.emitWarning is what makes process.on('warning')
            // fire and what gives the warning its DeprecationWarning name/code.
            // A bare console.warn bypasses both.
            const emit = proc === undefined || proc === null
                ? undefined
                : (Reflect.get(proc, 'emitWarning') as unknown);
            if (typeof emit === 'function') {
                Reflect.apply(emit as (...a: unknown[]) => unknown, proc as object, [
                    message,
                    code === undefined
                        ? { type: 'DeprecationWarning' }
                        : { type: 'DeprecationWarning', code },
                ]);
            } else if (code !== undefined) {
                console.warn(`[${code}] DeprecationWarning: ${message}`);
            } else {
                console.warn(`DeprecationWarning: ${message}`);
            }
        }
        return Reflect.apply(fn, this, args) as ReturnType<T>;
    } as T;

    // Wrapping a constructor must keep its prototype, or `new wrapped()` yields an
    // object that is not `instanceof` the original and has none of its methods.
    const proto = (fn as unknown as { prototype?: unknown }).prototype;
    if (proto !== undefined && proto !== null) {
        (deprecated as unknown as { prototype: unknown }).prototype = proto;
    }

    Object.defineProperty(deprecated, 'name', { value: 'deprecated' });
    Object.defineProperty(deprecated, 'length', { value: fn.length });

    return deprecated;
}

// callbackify

export function callbackify<T, F extends (...args: never[]) => Promise<T>>(fn: F): (...args: unknown[]) => void {
    if (typeof fn !== 'function') {
        throw invalidArgType('original', 'function', fn);
    }

    return function (this: unknown, ...args: unknown[]) {
        const callback = args.pop();
        if (typeof callback !== 'function') {
            throw new TypeError('Callback must be a function');
        }

        (Reflect.apply(fn, this, args) as Promise<T>).then(
            (result: T) => callback(null, result),
            (err: unknown) => {
                if (err) {
                    callback(err);
                    return;
                }
                const wrapped = Object.assign(new Error('Promise was rejected with falsy value'), {
                    code: 'ERR_FALSY_VALUE_REJECTION',
                    reason: err,
                });
                callback(wrapped);
            }
        );
    };
}

// promisify

interface PromisifyInterface {
    __promisify__: AnyCallable;
}

const kCustomPromisifyArgs = Symbol.for('nodejs.util.promisify.customArgs');

/** Node tags these argument-validation failures with a `code`; callers match on it. */
function invalidArgType(name: string, expected: string, actual: unknown): TypeError {
    const err = new TypeError(
        `The "${name}" argument must be of type ${expected}. Received ${typeof actual}`,
    ) as TypeError & { code?: string };
    err.code = 'ERR_INVALID_ARG_TYPE';
    return err;
}

export function promisify<T>(fn: AnyCallable): (...args: unknown[]) => Promise<T> {
    const customSymbol = Symbol.for('nodejs.util.promisify.custom');

    if (typeof fn !== 'function') {
        throw invalidArgType('original', 'function', fn);
    }

    // Check for existing custom promisify implementation
    const custom = Reflect.get(fn, customSymbol);
    if (typeof custom === 'function') {
        return custom as (...args: unknown[]) => Promise<T>;
    }
    const legacyCustom = Reflect.get(fn, '__promisify__');
    if (typeof legacyCustom === 'function') {
        return legacyCustom as (...args: unknown[]) => Promise<T>;
    }

    // Multi-value callbacks (e.g. dns.lookup → { address, family })
    const argumentNames = Reflect.get(fn, kCustomPromisifyArgs) as string[] | undefined;

    const promisified = function(this: unknown, ...args: unknown[]) {
        return new Promise<T>((resolve, reject) => {
            Reflect.apply(fn, this, [...args, (err: Error | null, ...values: unknown[]) => {
                if (err) {
                    reject(err);
                    return;
                }
                if (argumentNames !== undefined && values.length > 1) {
                    const obj: Record<string, unknown> = {};
                    for (let i = 0; i < argumentNames.length; i++) {
                        obj[argumentNames[i]!] = values[i];
                    }
                    resolve(obj as T);
                    return;
                }
                resolve(values[0] as T);
            }]);
        });
    };

    // Inherit the original's prototype, then copy every own descriptor so
    // `name`, `length` and any attached metadata survive promisification.
    Object.setPrototypeOf(promisified, Object.getPrototypeOf(fn));

    Object.defineProperty(promisified, customSymbol, {
        value: promisified,
        writable: false,
        enumerable: false,
        configurable: true,
    });

    return Object.defineProperties(
        promisified,
        Object.getOwnPropertyDescriptors(fn),
    ) as (...args: unknown[]) => Promise<T>;
}

promisify.custom = Symbol.for('nodejs.util.promisify.custom');
// Node documents this as util.promisify.customPromisifyArgs (legacy name on Symbol.for).
Reflect.set(promisify, 'customPromisifyArgs', kCustomPromisifyArgs);

// TextEncoder / TextDecoder

const { Encoder: NativeTextEncoder, Decoder: NativeTextDecoder } = import.meta.use('text');
export const TextEncoder = globalThis.TextEncoder ?? NativeTextEncoder;
export const TextDecoder = globalThis.TextDecoder ?? NativeTextDecoder;

// getSystemErrorMap / getSystemErrorName

/** Deprecated in Node but still shipped, and still called by older npm packages. */
export function _extend(target: Record<PropertyKey, unknown>, source: unknown): Record<PropertyKey, unknown> {
    if (source === null || typeof source !== 'object') return target;
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; i++) {
        target[keys[i]!] = (source as Record<string, unknown>)[keys[i]!];
    }
    return target;
}

export function getSystemErrorMap(): Map<number, [string, string]> {
    return systemErrorMap();
}

function validateSystemErrorCode(err: unknown): number {
    if (typeof err !== 'number') {
        throw new TypeError('The "err" argument must be of type number');
    }
    if (!Number.isSafeInteger(err) || err >= 0) {
        throw new RangeError(`The value of "err" is out of range. It must be a negative integer. Received ${err}`);
    }
    return err;
}

export function getSystemErrorName(err: number): string {
    validateSystemErrorCode(err);
    return err < -0x80000000 ? `Unknown system error ${err}` : systemErrorName(err);
}

export function getSystemErrorMessage(err: number): string {
    validateSystemErrorCode(err);
    return err < -0x80000000 ? `Unknown system error ${err}` : errnoDescription(err);
}

type ParseArgsOption = {
    type: 'string' | 'boolean';
    short?: string;
    multiple?: boolean;
    default?: string | boolean | Array<string | boolean>;
};

type ParseArgsToken =
    | { kind: 'option'; name: string; rawName: string; index: number; value: string | undefined; inlineValue: boolean | undefined }
    | { kind: 'positional'; index: number; value: string }
    | { kind: 'option-terminator'; index: number };

function parseArgsError(code: string, message: string): TypeError {
    return Object.assign(new TypeError(message), { code });
}

function invalidParseArgsProperty(name: string, expected: string, value: unknown): never {
    throw withCode(new TypeError(`The "options.${name}" property must be ${expected}. Received ${describeReceived(value)}`), 'ERR_INVALID_ARG_TYPE');
}

function invalidParseArgsArgument(name: string, expected: string, value: unknown): never {
    throw withCode(new TypeError(`The "${name}" argument must be ${expected}. Received ${describeReceived(value)}`), 'ERR_INVALID_ARG_TYPE');
}

function validateParseArgsOption(name: string, option: unknown): string | undefined {
    if (option === null || typeof option !== 'object' || Array.isArray(option)) {
        invalidParseArgsProperty(name, 'of type object', option);
    }
    const config = option as Record<string, unknown>;

    const type = Object.hasOwn(option, 'type') ? config.type : undefined;
    if (type !== 'string' && type !== 'boolean') {
        invalidParseArgsProperty(`${name}.type`, "('string|boolean')", type);
    }
    let short: string | undefined;
    if (Object.hasOwn(option, 'short')) {
        const shortValue = config.short;
        if (typeof shortValue !== 'string') invalidParseArgsProperty(`${name}.short`, 'of type string', shortValue);
        short = shortValue;
        if (short.length !== 1) {
            throw parseArgsError('ERR_INVALID_ARG_VALUE', `The property 'options.${name}.short' must be a single character. Received '${short}'`);
        }
    }
    const multiple = Object.hasOwn(option, 'multiple') ? config.multiple : undefined;
    if (Object.hasOwn(option, 'multiple') && typeof multiple !== 'boolean') {
        invalidParseArgsProperty(`${name}.multiple`, 'of type boolean', multiple);
    }

    const fallback = Object.hasOwn(option, 'default') ? config.default : undefined;
    if (fallback !== undefined) {
        const expected = `of type ${type}`;
        if (multiple) {
            if (!Array.isArray(fallback)) invalidParseArgsProperty(`${name}.default`, 'an instance of Array', fallback);
            for (let index = 0; index < fallback.length; index++) {
                if (typeof fallback[index] !== type) {
                    invalidParseArgsProperty(`${name}.default[${index}]`, expected, fallback[index]);
                }
            }
        } else if (typeof fallback !== type) {
            invalidParseArgsProperty(`${name}.default`, expected, fallback);
        }
    }
    return short;
}

export function parseArgs(options: {
    args?: string[];
    options?: Record<string, ParseArgsOption>;
    strict?: boolean;
    allowPositionals?: boolean;
    allowNegative?: boolean;
    tokens?: boolean;
} = {}): { values: Record<string, unknown>; positionals: string[]; tokens?: ParseArgsToken[] } {
    const config = options as unknown as Record<string, unknown>;
    const rawArgs = Object.hasOwn(config, 'args') ? config.args : undefined;
    const rawStrict = Object.hasOwn(config, 'strict') ? config.strict : undefined;
    const rawAllowPositionals = Object.hasOwn(config, 'allowPositionals') ? config.allowPositionals : undefined;
    const rawAllowNegative = Object.hasOwn(config, 'allowNegative') ? config.allowNegative : undefined;
    const rawTokens = Object.hasOwn(config, 'tokens') ? config.tokens : undefined;
    const rawDefinitions = Object.hasOwn(config, 'options') ? config.options : undefined;

    const args = (rawArgs ?? []) as string[];
    if (!Array.isArray(args)) invalidParseArgsArgument('args', 'an instance of Array', args);
    const strict = (rawStrict ?? true) as boolean;
    if (typeof strict !== 'boolean') invalidParseArgsArgument('strict', 'of type boolean', strict);
    const allowPositionals = (rawAllowPositionals ?? !strict) as boolean;
    if (typeof allowPositionals !== 'boolean') invalidParseArgsArgument('allowPositionals', 'of type boolean', allowPositionals);
    const tokensEnabled = (rawTokens ?? false) as boolean;
    if (typeof tokensEnabled !== 'boolean') invalidParseArgsArgument('tokens', 'of type boolean', tokensEnabled);
    const allowNegative = (rawAllowNegative ?? false) as boolean;
    if (typeof allowNegative !== 'boolean') invalidParseArgsArgument('allowNegative', 'of type boolean', allowNegative);
    if (rawDefinitions !== undefined && rawDefinitions !== null
        && (typeof rawDefinitions !== 'object' || Array.isArray(rawDefinitions))) {
        invalidParseArgsArgument('options', 'of type object', rawDefinitions);
    }
    const definitions = (rawDefinitions ?? {}) as Record<string, ParseArgsOption>;
    const definition = (name: string) => Object.hasOwn(definitions, name) ? definitions[name] : undefined;
    const values: Record<string, unknown> = Object.create(null);
    const positionals: string[] = [];
    const tokens: ParseArgsToken[] | undefined = tokensEnabled ? [] : undefined;

    for (const [name, def] of Object.entries(definitions)) {
        validateParseArgsOption(name, def);
    }

    const findShortOption = (short: string): string => {
        for (const [name, option] of Object.entries(definitions)) {
            if (option && Object.hasOwn(option, 'short') && option.short === short) return name;
        }
        return short;
    };

    const pushPositional = (value: string, index: number) => {
        if (!allowPositionals) {
            throw parseArgsError('ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL',
                `Unexpected argument '${value}'. This command does not take positional arguments`);
        }
        positionals.push(value);
        tokens?.push({ kind: 'positional', index, value });
    };

    const readOption = (name: string, rawName: string, index: number, inline?: string, shortGroup = false) => {
        const negative = allowNegative && name.startsWith('no-');
        const positive = negative ? name.slice(3) : name;
        const def = definition(name);
        const type = def && Object.hasOwn(def, 'type') ? def.type : undefined;
        const inlineValue = shortGroup && type !== 'string' ? undefined : inline;
        const separate = type === 'string' && inlineValue === undefined;
        const value = separate ? args[index + 1] : inlineValue;
        if (strict) {
            const positiveDef = !def && negative ? definition(positive) : undefined;
            const positiveType = positiveDef && Object.hasOwn(positiveDef, 'type') ? positiveDef.type : undefined;
            const option = positiveType === 'boolean' ? positiveDef : def;
            const optionType = option && Object.hasOwn(option, 'type') ? option.type : undefined;
            if (!option) {
                const hint = allowPositionals
                    ? `. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "${rawName}"`
                    : '';
                throw parseArgsError('ERR_PARSE_ARGS_UNKNOWN_OPTION', `Unknown option '${rawName}'${hint}`);
            }
            if ((optionType === 'string') !== (value !== undefined)) {
                const known = def ? name : positive;
                const short = Object.hasOwn(option, 'short') ? option.short : undefined;
                const label = short ? `-${short}, --${known}` : `--${known}`;
                throw parseArgsError('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', value === undefined
                    ? `Option '${label} <value>' argument missing`
                    : `Option '${label}' does not take an argument`);
            }
            if (separate && value !== undefined && value.length > 1 && value.startsWith('-')) {
                const alternative = rawName.startsWith('--') ? '' : ` or '${rawName}-XYZ'`;
                throw parseArgsError('ERR_PARSE_ARGS_INVALID_OPTION_VALUE',
                    `Option '${rawName}' argument is ambiguous.\nDid you forget to specify the option argument for '${rawName}'?\n` +
                    `To specify an option argument starting with a dash use '--${name}=-XYZ'${alternative}.`);
            }
        }

        const key = value === undefined ? positive : name;
        if (name !== '__proto__') {
            const parsed = value ?? !negative;
            const option = key === name ? def : definition(key);
            if (option && Object.hasOwn(option, 'multiple') && option.multiple) {
                const list = values[key];
                if (Array.isArray(list)) list.push(parsed);
                else values[key] = [parsed];
            } else values[key] = parsed;
        }
        tokens?.push({
            kind: 'option', name: key, rawName, index, value,
            inlineValue: value === undefined ? undefined : !separate,
        });
        return { consumed: separate && value !== undefined ? 1 : 0, takesValue: type === 'string' };
    };

    argsLoop: for (let index = 0; index < args.length; index++) {
        const arg = String(args[index]);
        if (arg === '--') {
            tokens?.push({ kind: 'option-terminator', index });
            while (++index < args.length) pushPositional(String(args[index]), index);
            break;
        }

        if (arg.startsWith('--')) {
            const equals = arg.includes('=', 3) ? arg.indexOf('=') : -1;
            const rawName = equals === -1 ? arg : arg.slice(0, equals);
            index += readOption(rawName.slice(2), rawName, index, equals === -1 ? undefined : arg.slice(equals + 1)).consumed;
            continue;
        }

        if (arg.startsWith('-') && arg.length > 1) {
            for (let offset = 1; offset < arg.length; offset++) {
                const short = arg[offset];
                if (short === '-') {
                    tokens?.push({ kind: 'option-terminator', index });
                    // The remainder of a short group is positional, but Node
                    // preserves a suffix that starts with a string option as
                    // one argument (for example `-v-fg` with `f: string`
                    // becomes `-fg`). Hyphens in the remainder are their own
                    // `--` positional token.
                    let positionalIndex = index + 1;
                    for (let position = offset + 1; position < arg.length; position++, positionalIndex++) {
                        const remainder = arg[position];
                        if (remainder === '-') {
                            pushPositional('--', positionalIndex);
                            continue;
                        }
                        const remainderName = findShortOption(remainder);
                        const remainderOption = definition(remainderName);
                        if (remainderOption && Object.hasOwn(remainderOption, 'type') && remainderOption.type === 'string') {
                            pushPositional(`-${arg.slice(position)}`, positionalIndex);
                            positionalIndex++;
                            position = arg.length;
                            break;
                        }
                        pushPositional(`-${remainder}`, positionalIndex);
                    }
                    const positionalCount = positionalIndex - (index + 1);
                    while (++index < args.length) {
                        pushPositional(String(args[index]), index + positionalCount);
                    }
                    break argsLoop;
                }
                const name = findShortOption(short);
                const result = readOption(name, `-${short}`, index, offset + 1 < arg.length ? arg.slice(offset + 1) : undefined, true);
                index += result.consumed;
                if (result.takesValue) break;
            }
            continue;
        }

        pushPositional(arg, index);
    }

    for (const [name, def] of Object.entries(definitions)) {
        if (name === '__proto__' || def === null || typeof def !== 'object') continue;
        if (!Object.hasOwn(def, 'default')) continue;
        const fallback = def.default;
        if (fallback !== undefined && !(name in values)) values[name] = def.default;
    }
    return tokens ? { values, positionals, tokens } : { values, positionals };
}

const MIME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function assertMimeToken(kind: string, value: string): void {
    if (!MIME_TOKEN_RE.test(value)) {
        throw new TypeError(`Invalid MIME ${kind}: ${value}`);
    }
}

function splitMimeSections(value: string): string[] {
    const sections: string[] = [];
    let start = 0;
    let quoted = false;
    let escaped = false;
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (quoted && ch === '\\') {
            escaped = true;
            continue;
        }
        if (ch === '"') {
            quoted = !quoted;
            continue;
        }
        if (!quoted && ch === ';') {
            sections.push(value.slice(start, i));
            start = i + 1;
        }
    }
    sections.push(value.slice(start));
    return sections;
}

function unquoteMimeParamValue(value: string): string | undefined {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    if (!trimmed.startsWith('"')) return /[\r\n]/.test(trimmed) ? undefined : trimmed;
    if (!trimmed.endsWith('"') || trimmed.length === 1) return undefined;
    let out = '';
    let escaped = false;
    for (let i = 1; i < trimmed.length - 1; i++) {
        const ch = trimmed[i];
        if (escaped) {
            out += ch;
            escaped = false;
        } else if (ch === '\\') {
            escaped = true;
        } else {
            out += ch;
        }
    }
    return /[\r\n]/.test(out) ? undefined : out;
}

function quoteMimeParamValue(value: string): string {
    if (value.length > 0 && MIME_TOKEN_RE.test(value)) return value;
    return `"${value.replace(/["\\]/g, '\\$&')}"`;
}

export class MIMEParams {
    #map = new Map<string, string>();

    constructor(entries: Array<[string, string]> = []) {
        for (const [key, value] of entries) {
            const name = String(key).toLowerCase();
            if (this.#map.has(name)) continue;
            this.#map.set(name, String(value));
        }
    }

    get(key: string): string | null {
        if (arguments.length < 1) throw new TypeError('MIMEParams.get requires 1 argument');
        return this.#map.get(String(key).toLowerCase()) ?? null;
    }

    has(key: string): boolean {
        if (arguments.length < 1) throw new TypeError('MIMEParams.has requires 1 argument');
        return this.#map.has(String(key).toLowerCase());
    }

    set(key: string, value: string): void {
        if (arguments.length < 2) throw new TypeError('MIMEParams.set requires 2 arguments');
        const name = String(key).toLowerCase();
        assertMimeToken('parameter name', name);
        const next = String(value);
        if (/[\r\n]/.test(next)) throw new TypeError(`Invalid MIME parameter value: ${next}`);
        this.#map.set(name, next);
    }

    delete(key: string): void {
        if (arguments.length < 1) throw new TypeError('MIMEParams.delete requires 1 argument');
        this.#map.delete(String(key).toLowerCase());
    }

    entries(): IterableIterator<[string, string]> {
        return this.#map.entries();
    }

    keys(): IterableIterator<string> {
        return this.#map.keys();
    }

    values(): IterableIterator<string> {
        return this.#map.values();
    }

    toString(): string {
        return [...this.#map]
            .map(([key, value]) => `${key}=${quoteMimeParamValue(value)}`)
            .join(';');
    }

    toJSON(): string {
        return this.toString();
    }

    [Symbol.iterator](): IterableIterator<[string, string]> {
        return this.entries();
    }
}

export class MIMEType {
    type: string;
    subtype: string;
    params: MIMEParams;

    constructor(value: string) {
        const [essence = '', ...rawParams] = splitMimeSections(String(value));
        const normalizedEssence = essence.trim();
        const slash = normalizedEssence.indexOf('/');
        if (slash <= 0 || slash !== normalizedEssence.lastIndexOf('/') || slash === normalizedEssence.length - 1) {
            throw new TypeError(`Invalid MIME type: ${value}`);
        }
        const type = normalizedEssence.slice(0, slash);
        const subtype = normalizedEssence.slice(slash + 1);
        assertMimeToken('type', type);
        assertMimeToken('subtype', subtype);
        this.type = type.toLowerCase();
        this.subtype = subtype.toLowerCase();
        const params: Array<[string, string]> = [];
        for (const param of rawParams) {
            const trimmed = param.trim();
            if (!trimmed) continue;
            const index = trimmed.indexOf('=');
            if (index === -1) continue;
            const name = trimmed.slice(0, index).trim().toLowerCase();
            if (!MIME_TOKEN_RE.test(name)) continue;
            const paramValue = unquoteMimeParamValue(trimmed.slice(index + 1));
            if (paramValue === undefined) continue;
            params.push([name, paramValue]);
        }
        this.params = new MIMEParams(params);
    }

    get essence(): string {
        return `${this.type}/${this.subtype}`;
    }

    toString(): string {
        const params = this.params.toString();
        return params ? `${this.essence};${params}` : this.essence;
    }
}

export function transferableAbortController(): AbortController {
    return new AbortController();
}

export function transferableAbortSignal(signal: AbortSignal): AbortSignal {
    return signal;
}

export function aborted(signal: AbortSignal, _resource: object): Promise<Event> {
    if (signal.aborted) {
        return Promise.resolve(new Event('abort'));
    }
    return new Promise<Event>((resolve) => {
        signal.addEventListener('abort', () => resolve(new Event('abort')), { once: true });
    });
}

export function parseEnv(content: string): NodeJS.Dict<string> {
    return parseNodeEnv(content);
}

export default {
    types,
    isBoolean,
    isNull,
    isNullOrUndefined,
    isNumber,
    isString,
    isSymbol,
    isUndefined,
    isObject,
    isError,
    isFunction,
    isRegExp,
    isArray,
    isDate,
    isPrimitive,
    isBuffer,
    convertProcessSignalToExitCode,
    format,
    formatWithOptions,
    stripVTControlCharacters,
    styleText,
    debuglog,
    debug,
    toUSVString,
    isDeepStrictEqual,
    inspect,
    inherits,
    deprecate,
    callbackify,
    promisify,
    TextEncoder,
    TextDecoder,
    getSystemErrorMap,
    getSystemErrorName,
    getSystemErrorMessage,
    _extend,
    parseArgs,
    MIMEParams,
    MIMEType,
    transferableAbortController,
    transferableAbortSignal,
    aborted,
    parseEnv,
};

// `export type` (not `export interface`) so `export * from './mod'`
// cannot materialise these as undefined runtime exports.
export type {
    PromisifyInterface,
};
