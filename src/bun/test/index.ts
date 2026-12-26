import type { TestOptions } from 'bun:test';
import { beginAssertions, endAssertions, evaluate, expect } from './expect';
import { mock, resetAllMocks, spyOn } from './mock';

const evbus = import.meta.use('evbus');
const timers = import.meta.use('timers');
const console = import.meta.use('console');
const now = globalThis.performance.now.bind(globalThis.performance);

interface RunnerOptions {
    only?: boolean;
    todo?: boolean;
    timeout?: number;
    retry?: number;
    shuffle?: <T>(entries: T[]) => T[];
}

const enum Mode {
    Normal = 0,
    Skip = 1,
    Only = 2,
    Todo = 4,
    Failing = 8,
}

interface Invocation {
    fn: Function;
    args: unknown[];
    timeout?: number;
}

interface Definition extends Invocation {
    name: string;
    mode: Mode;
    suite?: Scope;
    retry?: number;
    repeats?: number;
}

class Scope {
    readonly definitions: Definition[] = [];
    readonly beforeAll: Invocation[] = [];
    readonly afterAll: Invocation[] = [];
    readonly beforeEach: Invocation[] = [];
    readonly afterEach: Invocation[] = [];
    focused = false;
    failure?: Error;
}

const options = evbus.get<RunnerOptions>('cno.runtime', 'bunTestOptions');
const root = new Scope();
const active: Scope[] = [];
let collecting: Scope | undefined = root;
let finishing: Invocation[] | undefined;
let defaultTimeout = options?.timeout ?? 5000;

function duration(value: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('Expected a timeout in milliseconds');
    return Math.max(0, Math.trunc(value));
}

export function setDefaultTimeout(milliseconds: number): void {
    defaultTimeout = duration(milliseconds);
}

function registrationScope(name: string): Scope {
    if (!options) throw new Error(`Cannot use ${name} outside of the test runner. Run "bun test" to run tests.`);
    if (!collecting) throw new Error(`Cannot use ${name} inside a test`);
    return collecting;
}

function hook(name: 'beforeAll' | 'afterAll' | 'beforeEach' | 'afterEach' | 'onTestFinished') {
    return (fn: Function, config?: number | Pick<TestOptions, 'timeout'>): void => {
        if (typeof fn !== 'function') throw new TypeError(`${name} expects a function`);
        const hooks = name === 'onTestFinished' ? finishing : registrationScope(name)[name];
        if (!hooks) throw new Error('onTestFinished() must be called within a test');
        const timeout = typeof config === 'number' ? config : config?.timeout;
        hooks.push({ fn, args: [], timeout: timeout === undefined ? undefined : duration(timeout) });
    };
}

export const beforeAll = hook('beforeAll');
export const beforeEach = hook('beforeEach');
export const afterEach = hook('afterEach');
export const afterAll = hook('afterAll');
export const onTestFinished = hook('onTestFinished');

class TestTimeoutError extends Error {
    constructor(label: string, timeout: number) {
        super(`${label} timed out after ${timeout}ms`);
    }
}

async function invoke({ fn, args, timeout = defaultTimeout }: Invocation, label: string): Promise<void> {
    const deadline = timeout ? now() + timeout : 0;
    let timer: number | undefined;
    try {
        const expired = timeout ? new Promise<never>((_, reject) => {
            timer = timers.setTimeout(() => reject(new TestTimeoutError(label, timeout)), timeout);
        }) : undefined;
        const pending = evaluate(() => fn.length > args.length ? new Promise<void>((resolve, reject) => {
            const done = (error?: unknown) => error == null ? resolve() : reject(error);
            const returned = fn(...args, done);
            if (returned && typeof returned.then === 'function') Promise.resolve(returned).catch(reject);
        }) : fn(...args));
        await (expired ? Promise.race([pending, expired]) : pending);
        if (timeout && now() >= deadline) throw new TestTimeoutError(label, timeout);
    } finally {
        if (timer !== undefined) timers.clearTimeout(timer);
    }
}

async function runHooks(hooks: Invocation[], label: string): Promise<void> {
    for (const callback of hooks) await invoke(callback, label);
}

function finishAssertions(verify: boolean): void {
    finishing = undefined;
    try { endAssertions(); }
    catch (error) { if (verify) throw error; }
}

async function runSuiteHooks(scope: Scope, label: 'beforeAll' | 'afterAll'): Promise<void> {
    for (const callback of scope[label]) {
        finishing = [];
        beginAssertions();
        let completed = false;
        try {
            await invoke(callback, label);
            await runHooks(finishing, 'onTestFinished');
            completed = true;
        } finally {
            finishAssertions(completed);
        }
    }
}

function report(errors: unknown[]): void {
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, errors.join('; '));
}

const teardownErrors: unknown[] = [];

async function switchScope(path: Scope[]): Promise<void> {
    let shared = 0;
    while (shared < path.length && active[shared] === path[shared]) shared++;
    while (active.length > shared) {
        try { await runSuiteHooks(active.pop()!, 'afterAll'); }
        catch (error) { teardownErrors.push(error); }
    }
    for (const scope of active) if (scope.failure) throw scope.failure;
    for (let index = shared; index < path.length; index++) {
        const scope = path[index];
        active.push(scope);
        try {
            await runSuiteHooks(scope, 'beforeAll');
        } catch (error) {
            scope.failure = error instanceof Error ? error : new Error(String(error));
            throw scope.failure;
        }
    }
}

async function runCase(definition: Case): Promise<void> {
    const { path, mode, retry = 0, repeats = 0 } = definition;
    const inverted = mode & (Mode.Failing | Mode.Todo);
    await switchScope(path);
    for (let attempt = 0; ; attempt++) {
        const errors: unknown[] = [];
        let expectedFailure = false;
        finishing = [];
        beginAssertions();
        try {
            for (const scope of path) await runHooks(scope.beforeEach, 'beforeEach');
            try { await invoke(definition, definition.name); }
            catch (error) {
                if (!inverted || error instanceof TestTimeoutError) throw error;
                if (mode & Mode.Todo) console.error(error);
                expectedFailure = true;
            }
        } catch (error) {
            errors.push(error);
        }
        try {
            for (let index = path.length - 1; index >= 0; index--) {
                await runHooks(path[index].afterEach, 'afterEach');
            }
            await runHooks(finishing, 'onTestFinished');
        } catch (error) {
            if (expectedFailure && !(error instanceof TestTimeoutError)) console.error(error);
            else errors.push(error);
        }
        finishAssertions(!errors.length && attempt >= repeats);
        if (errors.length) {
            if (attempt >= retry) report(errors);
            console.warn(`  retry ${definition.name} (attempt ${attempt + 2}/${retry + 1})`, ...errors);
        } else if (attempt >= repeats) {
            if (inverted && !expectedFailure) throw new Error(`Test marked as ${mode & Mode.Todo ? 'todo' : 'failing'} passed`);
            return;
        }
    }
}

interface Case extends Definition { path: Scope[] }

async function collect(scope: Scope): Promise<void> {
    for (const definition of scope.definitions) {
        if (definition.suite) {
            collecting = definition.suite;
            await Reflect.apply(definition.fn, undefined, definition.args);
            await collect(definition.suite);
        }
        if ((definition.mode & Mode.Only) || definition.suite?.focused) scope.focused = true;
    }
}

function* cases(path: Scope[], prefix: string, mode: Mode): Generator<Case> {
    const scope = path[path.length - 1];
    const only = scope.focused || (scope === root && options?.only);
    const definitions = options?.shuffle?.(scope.definitions) ?? scope.definitions;
    for (const definition of definitions) {
        if (only && !(definition.mode & Mode.Only) && !definition.suite?.focused) continue;
        const name = [prefix, definition.name].filter(Boolean).join(' ');
        const inherited = mode | definition.mode;
        if (definition.suite) {
            yield* cases([...path, definition.suite], name, inherited);
        } else {
            yield { ...definition, path, name: name || '(unnamed)', mode: inherited };
        }
    }
}

if (options) {
    Deno.test.beforeAll(async () => {
        try { await collect(root); }
        finally { collecting = undefined; }
        let runnable = false;
        for (const entry of cases([root], '', Mode.Normal)) {
            const ignore = !!(entry.mode & Mode.Skip) || !!(entry.mode & Mode.Todo) && !options.todo;
            if (!ignore) runnable = true;
            Deno.test({
                name: entry.name,
                ignore,
                fn: () => runCase(entry),
            });
        }
        if (!runnable) await switchScope([root]);
    });
    Deno.test.afterAll(async () => {
        await switchScope([]);
        report(teardownErrors);
    });
}

function formatRow(template: string, args: unknown[], index: number): string {
    let column = 0;
    return template.replace(/%(.)|\$([a-zA-Z_]\w*(?:\.\w+)*)/g, (token, format: string, key: string | undefined) => {
        if (key !== undefined) {
            let data = args[0];
            if (!data || typeof data !== 'object') return token;
            for (const part of key.split('.')) {
                data = Reflect.get(Object(data), part);
                if (data == null) return token;
            }
            return typeof data === 'string' ? data : console.inspect(data, { colors: false });
        }
        if (format === '#') return String(index);
        if (!'dsifjop'.includes(format)) return format;
        if (column === args.length) return token;
        const value = args[column++];
        switch (format) {
        case 's': return typeof value === 'string' ? value : token;
        case 'i': return typeof value === 'number' && Number.isInteger(value) && value >= -(2 ** 51) && value < 2 ** 51 ? String(value) : token;
        case 'd': case 'f': return typeof value === 'number' ? String(value) : token;
        case 'j': case 'o': return JSON.stringify(value) ?? '';
        default: return typeof value === 'string' ? JSON.stringify(value) : console.inspect(value, { colors: false });
        }
    });
}

function count(value: number | undefined, name: string): number | undefined {
    if (value === undefined) return undefined;
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid test ${name}`);
    return value;
}

function register(suite: boolean, mode: Mode, rows: readonly unknown[] | undefined, label: unknown, second?: unknown, third?: unknown): void {
    const scope = registrationScope(suite ? 'describe' : 'test');
    let name = '';
    if (typeof label === 'function' && second === undefined) second = label;
    else if (typeof label === 'function') name = label.name;
    else if (typeof label === 'string' || typeof label === 'number') name = String(label);
    else throw new TypeError('Expected a test name or function');
    let fn = typeof second === 'function' ? second : third;
    if (fn === undefined && (mode & (Mode.Skip | Mode.Todo))) {
        if (suite) return;
        fn = () => {};
        mode |= Mode.Skip;
    }
    if (typeof fn !== 'function') throw new TypeError('Expected a test function');
    const raw = typeof second === 'function' ? third : second;
    const config: TestOptions = typeof raw === 'number' ? { timeout: raw } : raw ?? {};
    const retry = count(config.retry, 'retry') ?? options?.retry;
    const repeats = count(config.repeats, 'repeats');
    if (retry && repeats) throw new TypeError('test(): Cannot set both retry and repeats');
    const definition = {
        name, fn, mode, retry, repeats,
        timeout: config.timeout === undefined ? undefined : duration(config.timeout),
    };
    if (rows === undefined) scope.definitions.push({ ...definition, args: [], suite: suite ? new Scope() : undefined });
    else {
        for (const [index, row] of rows.entries()) {
            const args = Array.isArray(row) ? row : [row];
            scope.definitions.push({ ...definition, args, suite: suite ? new Scope() : undefined, name: formatRow(name, args, index) });
        }
    }
}

function registrar(suite: boolean, mode: Mode = Mode.Normal, rows?: readonly unknown[]) {
    const define = register.bind(null, suite, mode, rows);
    const variants = new Map<Mode, typeof define>();
    const variant = (flag: Mode): typeof define => {
        if (mode & flag) return define;
        const cached = variants.get(flag);
        if (cached) return cached;
        const next = registrar(suite, mode | flag, rows);
        variants.set(flag, next);
        return next;
    };
    return Object.defineProperties(define, {
        skip: { get: () => variant(Mode.Skip) },
        only: { get: () => variant(Mode.Only) },
        todo: { get: () => variant(Mode.Todo) },
        failing: { get: () => variant(Mode.Failing) },
        serial: { value: define },
        concurrent: { value: define },
        if: { value: (condition: boolean) => condition ? define : variant(Mode.Skip) },
        skipIf: { value: (condition: boolean) => condition ? variant(Mode.Skip) : define },
        todoIf: { value: (condition: boolean) => condition ? variant(Mode.Todo) : define },
        failingIf: { value: (condition: boolean) => condition ? variant(Mode.Failing) : define },
        each: { value: (table: unknown[]) => {
            if (!Array.isArray(table)) throw new TypeError('each() expects an array of cases');
            return registrar(suite, mode, table);
        } },
    });
}

export const test = registrar(false);
export const xtest = registrar(false, Mode.Skip);
export const describe = registrar(true);
export const xdescribe = registrar(true, Mode.Skip);
export const vi = { fn: mock, spyOn, clearAllMocks: mock.clearAllMocks, restoreAllMocks: mock.restore, resetAllMocks };
export const jest = { ...vi, setTimeout: setDefaultTimeout, now: () => Date.now() };
export { test as it, xtest as xit, expect, mock, spyOn };
export { expectTypeOf } from './expect';
