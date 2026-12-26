import { deepEquals } from '../utils/deep-equals';
import { deepMatch } from '../utils/deep-match';
import { peek } from '../utils/peek';
import { callsOf } from './mock';

const console = import.meta.use('console');

interface Assertions {
    count: number;
    expected?: number;
    required?: boolean;
}

let assertions: Assertions | undefined;
let pending: Promise<void>[] | undefined;

export function beginAssertions(): void {
    assertions = { count: 0 };
}

export async function evaluate(callback: () => unknown): Promise<void> {
    const checks: Promise<void>[] = [];
    pending = checks;
    try {
        await callback();
        if (checks.length) await Promise.all(checks);
    } finally {
        if (pending === checks) pending = undefined;
    }
}

export function endAssertions(): void {
    const current = assertions;
    assertions = undefined;
    if (!current) return;
    if (current.expected !== undefined && current.count !== current.expected) {
        throw new Error(`Expected ${current.expected} assertions, received ${current.count}`);
    }
    if (current.required && !current.count) throw new Error('Expected at least one assertion');
}

function inspect(value: unknown): string {
    return console.inspect(value, { colors: false, depth: 5, customInspect: false });
}

function object(value: unknown): value is object {
    return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function promise(value: unknown): value is PromiseLike<unknown> {
    return object(value) && typeof Reflect.get(value, 'then') === 'function';
}

function text(value: unknown): string {
    if (typeof value !== 'string') throw new Error('Expected a string');
    return value;
}

function numeric(value: unknown): number | bigint {
    if (typeof value !== 'number' && typeof value !== 'bigint') throw new TypeError('Expected a number or bigint');
    return value;
}

function matchString(value: string, pattern: unknown): boolean {
    return pattern instanceof RegExp ? pattern.test(value) : value.includes(text(pattern));
}

function closeTo(actual: unknown, expected: unknown, precision: unknown = 2): boolean {
    if (typeof actual !== 'number' || typeof expected !== 'number' || typeof precision !== 'number') {
        throw new TypeError('Expected numbers for toBeCloseTo');
    }
    return actual === expected || Math.abs(actual - expected) < 0.5 * 10 ** -precision;
}

class Asymmetric {
    static used = false;
    constructor(readonly matches: (actual: unknown) => boolean) { Asymmetric.used = true; }
}

const mismatch = Symbol('mismatch');

function materialize(expected: unknown, actual: unknown, visited: Map<object, object>): unknown {
    if (expected instanceof Asymmetric) return expected.matches(actual) ? actual : mismatch;
    if (!object(expected) || !object(actual)) return expected;
    const array = Array.isArray(expected);
    const prototype = Object.getPrototypeOf(expected);
    if (!array && prototype !== Object.prototype && prototype !== null) return expected;
    if (visited.has(expected)) return visited.get(expected);
    const copy = array ? new Array(expected.length) : Object.create(prototype);
    visited.set(expected, copy);
    for (const key of Reflect.ownKeys(expected)) {
        const descriptor = Object.getOwnPropertyDescriptor(expected, key);
        if (!descriptor?.enumerable) continue;
        const value = materialize(Reflect.get(expected, key), Reflect.get(actual, key), visited);
        Object.defineProperty(copy, key, { value, enumerable: true });
    }
    visited.delete(expected);
    return copy;
}

function equal(actual: unknown, expected: unknown, strict = false): boolean {
    return deepEquals(actual, Asymmetric.used ? materialize(expected, actual, new Map()) : expected, strict);
}

function subset(actual: unknown, expected: unknown): boolean {
    if (expected instanceof Asymmetric) return expected.matches(actual);
    if (!object(expected)) throw new TypeError('Expected an object to match');
    return object(actual) && deepMatch(Asymmetric.used ? materialize(expected, actual, new Map()) : expected, actual);
}

function hasProperty(value: unknown, path: unknown, ...expected: unknown[]): boolean {
    const parts = Array.isArray(path) ? path : typeof path === 'number' ? [path]
        : text(path).replace(/\[([^\]]*)\]/g, (token, key, offset) => offset ? '.' + key : key).split('.');
    for (const key of parts) {
        if (value == null || !(key in Object(value))) return false;
        value = Reflect.get(Object(value), key);
    }
    return !expected.length || equal(value, expected[0]);
}

function contains(value: unknown, expected: unknown, deep = false): boolean {
    if (typeof value === 'string') return value.includes(text(expected));
    if (!object(value) || !(Symbol.iterator in value)) throw new Error('Expected an iterable');
    for (const element of value as Iterable<unknown>) {
        if (deep ? equal(element, expected) : element === expected) return true;
    }
    return false;
}

function ownKey(value: unknown, key: unknown): boolean {
    if (!object(value)) throw new TypeError('Expected value must be an object');
    return Object.hasOwn(value, key as PropertyKey);
}

function list(value: unknown): unknown[] {
    if (!Array.isArray(value)) throw new TypeError('Expected an array');
    return value;
}

function allKeys(value: unknown, expected: unknown): boolean {
    const keys = Object.keys(value as object);
    const wanted = list(expected);
    return keys.length === wanted.length && keys.every(key => wanted.includes(key));
}

const enum Quantifier { Every, Any, Exact }

function valuesContain(value: unknown, expected: unknown, mode: Quantifier): boolean {
    const wanted = list(expected);
    const values = object(value) ? Object.values(value) : [];
    if (mode === Quantifier.Exact && (!values.length || values.length !== wanted.length)) return false;
    const found = (item: unknown) => values.some(actual => equal(actual, item));
    return mode === Quantifier.Any ? wanted.some(found) : wanted.every(found);
}

function repeated(value: unknown, expected: unknown, times: unknown): boolean {
    const needle = text(expected);
    if (typeof times !== 'number' || !Number.isInteger(times)) throw new Error('Expected a repetition count');
    if (typeof value !== 'string' || !needle.length) return false;
    let count = 0;
    let offset = 0;
    while ((offset = value.indexOf(needle, offset)) >= 0) {
        count++;
        offset += needle.length;
    }
    return count === Math.max(times, 0);
}

function empty(value: unknown): boolean {
    if (value instanceof Set || value instanceof Map) return !value.size;
    if (typeof value === 'string') return !value.length;
    if (!object(value)) return typeof value !== 'symbol' && typeof value !== 'bigint';
    if ('length' in value) return value.length === 0;
    for (const key in value) return false;
    return !Object.getOwnPropertySymbols(value).some(key => Object.prototype.propertyIsEnumerable.call(value, key));
}

function emptyObject(value: unknown): boolean {
    if (!object(value) || value instanceof Date || value instanceof RegExp || value instanceof Set ||
        value instanceof Map || value instanceof WeakMap || value instanceof WeakSet) return false;
    return !Object.keys(value).length;
}

function callCount(value: unknown, start = 0): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < start) {
        throw new TypeError(`Expected an integer greater than or equal to ${start}`);
    }
    return value;
}

function returnedAt(value: unknown, index: number, expected: unknown): boolean {
    const result = callsOf(value).results.at(index);
    return result?.type === 'return' && equal(result.value, expected);
}

function thrown(error: unknown, expected: unknown): boolean {
    if (expected === undefined) return true;
    if (expected instanceof Asymmetric) return expected.matches(error);
    if (typeof expected === 'function') return error instanceof expected;
    const message = error instanceof Error ? error.message : String(error);
    return expected instanceof Error ? message === expected.message : matchString(message, expected);
}

function toThrow(actual: unknown, expected: unknown): boolean | Promise<boolean> {
    if (typeof actual !== 'function') throw new TypeError('Expected a function that may throw');
    let result: unknown;
    try { result = actual(); }
    catch (error) { return thrown(error, expected); }
    if (!promise(result)) return false;
    return settle(Promise.resolve(result), () => false, error => thrown(error, expected));
}

type Settlement<Result> = (value: unknown) => Result | Promise<Result>;

function settle<Result>(input: Promise<unknown>, resolve: Settlement<Result>, reject: Settlement<Result>): Result | Promise<Result> {
    switch (peek.status(input)) {
    case 'fulfilled': return resolve(peek(input));
    case 'rejected':
        input.catch(() => {});
        return reject(peek(input));
    case 'pending': return input.then(resolve, reject);
    }
}

function instanceOf(actual: unknown, constructor: unknown): boolean {
    if (typeof constructor !== 'function') throw new TypeError('Expected a constructor');
    return actual instanceof constructor;
}

function anyOfType(value: unknown, constructor: unknown): boolean {
    switch (constructor) {
    case String: return typeof value === 'string' || value instanceof String;
    case Number: return typeof value === 'number' || value instanceof Number;
    case Boolean: return typeof value === 'boolean' || value instanceof Boolean;
    case Symbol: return typeof value === 'symbol';
    case BigInt: return typeof value === 'bigint';
    case Function: return typeof value === 'function';
    case Object: return typeof value === 'object';
    default: return instanceOf(value, constructor);
    }
}

type Verdict = boolean | { pass: boolean; message?: string | (() => string) };
type Matcher = (this: Expectation, actual: unknown, ...args: unknown[]) => Verdict | Promise<Verdict>;

const typeNames = new Set(['function', 'object', 'bigint', 'boolean', 'number', 'string', 'symbol', 'undefined']);

const matchers: Record<string, Matcher> = {
    pass: (_, message) => ({ pass: true, message: typeof message === 'string' ? message : undefined }),
    fail: (_, message) => ({ pass: false, message: typeof message === 'string' ? message : undefined }),
    toBe: Object.is,
    toEqual: (actual, expected) => equal(actual, expected),
    toStrictEqual: (actual, expected) => equal(actual, expected, true),
    toMatchObject: subset,
    toBeDefined: value => value !== undefined,
    toBeUndefined: value => value === undefined,
    toBeNull: value => value === null,
    toBeNil: value => value == null,
    toBeTruthy: Boolean,
    toBeFalsy: value => !value,
    toBeFalse: value => value === false,
    toBeTrue: value => value === true,
    toBeObject: object,
    toBeArray: Array.isArray,
    toBeArrayOfSize: (value, size) => Array.isArray(value) && value.length === size,
    toBeTypeOf: (value, type) => {
        if (typeof type !== 'string' || !typeNames.has(type)) throw new TypeError('Expected a valid type string');
        return typeof value === type;
    },
    toBeNumber: value => typeof value === 'number',
    toBeString: value => typeof value === 'string',
    toBeBoolean: value => typeof value === 'boolean',
    toBeSymbol: value => typeof value === 'symbol',
    toBeFunction: value => typeof value === 'function',
    toBeNaN: Number.isNaN,
    toBeFinite: Number.isFinite,
    toBeInteger: Number.isInteger,
    toBeDate: value => value instanceof Date,
    toBeValidDate: value => value instanceof Date && !Number.isNaN(value.getTime()),
    toBeInstanceOf: instanceOf,
    toBeGreaterThan: (value, limit) => numeric(value) > numeric(limit),
    toBeGreaterThanOrEqual: (value, limit) => numeric(value) >= numeric(limit),
    toBeLessThan: (value, limit) => numeric(value) < numeric(limit),
    toBeLessThanOrEqual: (value, limit) => numeric(value) <= numeric(limit),
    toBePositive: value => typeof value === 'number' && Number.isFinite(value) && value > 0,
    toBeNegative: value => typeof value === 'number' && Number.isFinite(value) && value < 0,
    toBeEven: value => typeof value === 'bigint' ? value % 2n === 0n : typeof value === 'number' && value % 2 === 0,
    toBeOdd: value => typeof value === 'bigint' ? value % 2n !== 0n : typeof value === 'number' && Math.abs(value % 2) === 1,
    toBeWithin: (value, min, max) => numeric(value) >= numeric(min) && numeric(value) < numeric(max),
    toBeCloseTo: closeTo,
    toBeOneOf: (value, values) => contains(values, value, true),
    toBeEmpty: empty,
    toBeEmptyObject: emptyObject,
    toHaveLength: (value, length) => {
        if (value == null || !('length' in Object(value))) throw new Error('Expected a value with a length');
        return Reflect.get(Object(value), 'length') === length;
    },
    toHaveProperty: hasProperty,
    toMatch: (value, pattern) => matchString(text(value), pattern),
    toStartWith: (value, prefix) => typeof value === 'string' && value.startsWith(text(prefix)),
    toEndWith: (value, suffix) => typeof value === 'string' && value.endsWith(text(suffix)),
    toInclude: (value, part) => typeof value === 'string' && value.includes(text(part)),
    toIncludeRepeated: repeated,
    toEqualIgnoringWhitespace: (value, expected) =>
        typeof value === 'string' && value.replace(/\s+/g, '') === text(expected).replace(/\s+/g, ''),
    toContain: (actual, expected) => contains(actual, expected),
    toContainEqual: (actual, expected) => contains(actual, expected, true),
    toContainKey: ownKey,
    toContainKeys: (value, keys) => list(keys).every(key => ownKey(value, key)),
    toContainAnyKeys: (value, keys) => list(keys).some(key => ownKey(value, key)),
    toContainAllKeys: allKeys,
    toContainValue: (value, expected) => valuesContain(value, [expected], Quantifier.Any),
    toContainValues: (value, values) => valuesContain(value, values, Quantifier.Every),
    toContainAnyValues: (value, values) => valuesContain(value, values, Quantifier.Any),
    toContainAllValues: (value, values) => valuesContain(value, values, Quantifier.Exact),
    toThrow,
    toThrowError: toThrow,
    toSatisfy: (actual, predicate) => {
        if (typeof predicate !== 'function') throw new Error('Expected a predicate');
        return predicate(actual) === true;
    },
    toHaveBeenCalled: value => callsOf(value).calls.length > 0,
    toHaveBeenCalledOnce: value => callsOf(value).calls.length === 1,
    toHaveBeenCalledTimes: (value, count) => callsOf(value).calls.length === callCount(count),
    toHaveBeenCalledWith: (value, ...args) => callsOf(value).calls.some(call => equal(call, args)),
    toHaveBeenLastCalledWith: (value, ...args) => equal(callsOf(value).lastCall, args),
    toHaveBeenNthCalledWith: (value, index, ...args) => equal(callsOf(value).calls[callCount(index, 1) - 1], args),
    toHaveReturned: value => callsOf(value).results.some(result => result.type === 'return'),
    toHaveReturnedTimes: (value, count) => callsOf(value).results.filter(result => result.type === 'return').length === callCount(count),
    toHaveReturnedWith: (value, expected) => callsOf(value).results.some(result => result.type === 'return' && equal(result.value, expected)),
    toHaveLastReturnedWith: (value, expected) => returnedAt(value, -1, expected),
    toHaveNthReturnedWith: (value, index, expected) => returnedAt(value, callCount(index, 1) - 1, expected),
};

const enum Resolution { Sync, Fulfilled, Rejected }

class Expectation {
    constructor(
        readonly actual: unknown,
        readonly message?: string,
        readonly negated = false,
        readonly resolution = Resolution.Sync,
    ) {}

    get not(): Expectation { return new Expectation(this.actual, this.message, !this.negated, this.resolution); }
    get resolves(): Expectation { return new Expectation(this.actual, this.message, this.negated, Resolution.Fulfilled); }
    get rejects(): Expectation { return new Expectation(this.actual, this.message, this.negated, Resolution.Rejected); }

    run(name: string, matcher: Matcher, args: unknown[]): void | Promise<void> {
        if (assertions) assertions.count++;
        const check = (value: unknown): void | Promise<void> => {
            const passed = this.resolution === Resolution.Rejected && matcher === toThrow
                ? thrown(value, args[0]) : matcher.call(this, value, ...args);
            const validate = (verdict: Verdict) => {
                const success = typeof verdict === 'boolean' ? verdict : verdict?.pass;
                if (typeof success !== 'boolean') throw new TypeError('Matcher must return a boolean pass property');
                if (success !== this.negated) return;
                const prefix = this.message ? this.message + '\n' : '';
                if (typeof verdict !== 'boolean' && verdict.message) {
                    throw new Error(prefix + (typeof verdict.message === 'function' ? verdict.message() : verdict.message));
                }
                const expected = args.length ? `\nExpected: ${args.map(inspect).join(', ')}` : '';
                throw new Error(`${prefix}expect(received).${this.negated ? 'not.' : ''}${name}()${expected}\nReceived: ${inspect(value)}`);
            };
            return passed instanceof Promise ? passed.then(validate) : validate(passed);
        };
        if (this.resolution === Resolution.Sync) return check(this.actual);
        if (!promise(this.actual)) throw new TypeError('Expected a promise');
        return settle(Promise.resolve(this.actual), value => {
            if (this.resolution === Resolution.Fulfilled) return check(value);
            throw new Error(`Expected a rejected promise, resolved with ${inspect(value)}`);
        }, reason => {
            if (this.resolution === Resolution.Rejected) return check(reason);
            throw new Error(`Expected a resolved promise, rejected with ${inspect(reason)}`);
        });
    }
}

function addMatcher(name: string, matcher: Matcher): void {
    Object.defineProperty(Expectation.prototype, name, {
        value(this: Expectation, ...args: unknown[]) {
            const result = this.run(name, matcher, args);
            if (result && pending) {
                result.catch(() => {});
                pending.push(result);
            }
            return result;
        },
        configurable: true,
    });
}

for (const [name, matcher] of Object.entries(matchers)) addMatcher(name, matcher);
for (const [alias, name] of Object.entries({
    toBeCalled: 'toHaveBeenCalled', toBeCalledTimes: 'toHaveBeenCalledTimes', toBeCalledWith: 'toHaveBeenCalledWith',
    lastCalledWith: 'toHaveBeenLastCalledWith', nthCalledWith: 'toHaveBeenNthCalledWith', toReturn: 'toHaveReturned',
    lastReturnedWith: 'toHaveLastReturnedWith', nthReturnedWith: 'toHaveNthReturnedWith',
})) addMatcher(alias, matchers[name]);

function asymmetric(negated: boolean) {
    function create(matches: (actual: unknown) => boolean): Asymmetric {
        return new Asymmetric(actual => matches(actual) !== negated);
    }
    return {
        any: (constructor: unknown) => create(value => anyOfType(value, constructor)),
        anything: () => create(value => value != null),
        closeTo: (expected: number, precision?: number) => create(value => closeTo(value, expected, precision)),
        arrayContaining: (items: unknown[]) => create(value => Array.isArray(value) && items.every(item => contains(value, item, true))),
        objectContaining: (fields: object) => create(value => subset(value, fields)),
        stringContaining: (part: string) => create(value => typeof value === 'string' && value.includes(part)),
        stringMatching: (pattern: string | RegExp) => create(value => typeof value === 'string' && new RegExp(pattern).test(value)),
    };
}

const utils = Object.freeze({
    printExpected: inspect, printReceived: inspect, stringify: inspect,
    matcherHint: (name: string, received = 'received', expected = 'expected') => `expect(${received}).${name}(${expected})`,
});

function extend(extensions: Record<string, Function>): void {
    for (const [name, fn] of Object.entries(extensions)) {
        if (typeof fn !== 'function' || name in Expectation.prototype || name in expect) {
            throw new TypeError(`Invalid or existing matcher: ${name}`);
        }
        addMatcher(name, function (actual, ...args) {
            const context = { isNot: this.negated, promise: ['', 'resolves', 'rejects'][this.resolution], equals: equal, utils };
            return Reflect.apply(fn, context, [actual, ...args]);
        });
        for (const target of [expect, expect.not]) {
            Object.defineProperty(target, name, { value: (...args: unknown[]) => new Asymmetric(actual => {
                const isNot = target === expect.not;
                const result = Reflect.apply(fn, { isNot, promise: '', equals: equal, utils }, [actual, ...args]);
                if (typeof result?.pass !== 'boolean') throw new TypeError('Expected a synchronous asymmetric matcher');
                return result.pass !== isNot;
            }) });
        }
    }
}

export const expect = Object.assign((actual?: unknown, message?: string) => new Expectation(actual, message), asymmetric(false), {
    extend,
    not: asymmetric(true),
    assertions(count: number) {
        if (!assertions) throw new Error('expect.assertions() must be called within a test');
        if (!Number.isSafeInteger(count) || count < 0) throw new TypeError('Expected a non-negative assertion count');
        assertions.expected = count;
    },
    hasAssertions() {
        if (!assertions) throw new Error('expect.hasAssertions() must be called within a test');
        assertions.required = true;
    },
    unreachable(message?: string | Error): never {
        if (message instanceof Error) throw message;
        throw Object.assign(new Error(message ?? 'Reached unreachable code'), { name: 'UnreachableError' });
    },
});

class ExpectTypeOf {
    map(): ExpectTypeOf { return new ExpectTypeOf(); }
}

export function expectTypeOf(): ExpectTypeOf {
    return new ExpectTypeOf();
}

for (const field of [
    'asserts', 'branded', 'constructorParameters', 'guards', 'instance', 'items', 'not', 'parameters',
    'resolves', 'returns', 'thisParameter',
]) {
    Object.defineProperty(ExpectTypeOf.prototype, field, { get: expectTypeOf });
}

for (const field of [
    'exclude', 'extract', 'omit', 'parameter', 'pick', 'toBeAny', 'toBeArray', 'toBeBigInt', 'toBeBoolean',
    'toBeCallableWith', 'toBeConstructibleWith', 'toBeFunction', 'toBeNever', 'toBeNull', 'toBeNumber',
    'toBeObject', 'toBeString', 'toBeSymbol', 'toBeUndefined', 'toBeUnknown', 'toBeVoid', 'toEqualTypeOf',
    'toExtend', 'toHaveProperty', 'toMatchObjectType', 'toMatchTypeOf',
]) {
    Object.defineProperty(ExpectTypeOf.prototype, field, {
        value(this: ExpectTypeOf) {
            if (!(this instanceof ExpectTypeOf)) throw new TypeError('Expected this to be instanceof ExpectTypeOf');
        },
    });
}
