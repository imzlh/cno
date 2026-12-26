type CallResult = { type: 'incomplete' | 'return' | 'throw'; value: unknown };

class Calls {
    readonly calls: unknown[][] = [];
    readonly results: CallResult[] = [];
    readonly contexts: unknown[] = [];
    readonly instances: object[] = [];
    readonly invocationCallOrder: number[] = [];

    get lastCall(): unknown[] | undefined {
        return this.calls[this.calls.length - 1];
    }
}

export interface MockFunction extends Function {
    (...args: unknown[]): unknown;
    readonly mock: Calls;
    mockClear(): MockFunction;
    mockReset(): MockFunction;
    mockRestore(): MockFunction;
    mockImplementation(fn: Function): MockFunction;
    mockImplementationOnce(fn: Function): MockFunction;
}

let callNumber = 0;
const mocks = new Set<WeakRef<MockFunction>>();
const spies = new Set<MockFunction>();

export function callsOf(value: unknown): Calls {
    if (typeof value === 'function') {
        const state = Reflect.get(value, 'mock');
        if (state instanceof Calls) return state;
    }
    throw new Error('Expected a mock function or spy');
}

function createMock(initial?: unknown, restore?: () => void): MockFunction {
    let state = new Calls();
    let implementation = typeof initial === 'function' ? initial : undefined;
    let fallback = implementation ? undefined : initial;
    let queue: Function[] = [];

    function invoke(this: unknown, ...args: unknown[]) {
        const selected = queue.shift() ?? implementation;
        const result: CallResult = { type: 'incomplete', value: undefined };
        state.calls.push(args);
        state.results.push(result);
        state.contexts.push(this);
        state.invocationCallOrder.push(++callNumber);
        if (new.target) state.instances.push(this as object);
        try {
            result.value = selected ? Reflect.apply(selected, this, args) : fallback;
            result.type = 'return';
            return result.value;
        } catch (error) {
            result.type = 'throw';
            result.value = error;
            throw error;
        }
    }

    const methods = {
        getMockImplementation: () => implementation,
        getMockName: () => invoke.name,
        mockName(name: string) {
            Object.defineProperty(invoke, 'name', { value: String(name) });
            return callable;
        },
        mockClear() {
            state = new Calls();
            return callable;
        },
        mockReset() {
            queue.length = 0;
            implementation = undefined;
            fallback = undefined;
            return callable.mockClear();
        },
        mockRestore() {
            if (spies.delete(callable)) restore?.();
            return callable.mockReset();
        },
        mockImplementation(fn: Function) {
            if (typeof fn !== 'function') throw new TypeError('Expected a mock implementation');
            implementation = fn;
            return callable;
        },
        mockImplementationOnce(fn: Function) {
            if (typeof fn !== 'function') throw new TypeError('Expected a mock implementation');
            queue.push(fn);
            return callable;
        },
        withImplementation(fn: Function, callback: () => unknown) {
            const previous = implementation;
            const pending = queue;
            const reset = () => {
                implementation = previous;
                queue = pending;
            };
            queue = [];
            implementation = fn;
            try {
                const result = callback();
                if (result && typeof result === 'object' && typeof Reflect.get(result, 'then') === 'function') {
                    return Promise.resolve(result).finally(reset);
                }
            } catch (error) {
                reset();
                throw error;
            }
            reset();
        },
        mockReturnThis: () => callable.mockImplementation(function (this: unknown) { return this; }),
        mockReturnValue: (value: unknown) => callable.mockImplementation(() => value),
        mockReturnValueOnce: (value: unknown) => callable.mockImplementationOnce(() => value),
        mockResolvedValue: (value: unknown) => callable.mockImplementation(() => Promise.resolve(value)),
        mockResolvedValueOnce: (value: unknown) => callable.mockImplementationOnce(() => Promise.resolve(value)),
        mockRejectedValue: (value: unknown) => callable.mockImplementation(() => Promise.reject(value)),
        mockRejectedValueOnce: (value: unknown) => callable.mockImplementationOnce(() => Promise.reject(value)),
    };
    const callable = Object.defineProperties(invoke, {
        name: { value: implementation?.name ?? 'mockConstructor', configurable: true },
        length: { value: implementation?.length ?? 0, configurable: true },
        mock: { get: () => state },
        _isMockFunction: { value: true },
        ...Object.fromEntries(Object.entries(methods).map(([name, value]) => [name, { value }])),
    }) as unknown as MockFunction;
    if (Symbol.dispose) Object.defineProperty(callable, Symbol.dispose, { value: methods.mockRestore });
    mocks.add(new WeakRef(callable));
    return callable;
}

function updateMocks(reset: boolean): void {
    for (const reference of mocks) {
        const fn = reference.deref();
        if (!fn) mocks.delete(reference);
        else if (reset) fn.mockReset();
        else fn.mockClear();
    }
}

export function resetAllMocks(): void {
    updateMocks(true);
}

export const mock = Object.assign((fn?: Function) => createMock(fn), {
    restore() {
        for (const fn of spies) fn.mockRestore();
    },
    clearAllMocks() {
        updateMocks(false);
    },
});

export function spyOn(target: object, key: PropertyKey): MockFunction {
    let descriptor = Object.getOwnPropertyDescriptor(target, key);
    for (let parent = Object.getPrototypeOf(target); !descriptor && parent; parent = Object.getPrototypeOf(parent)) {
        descriptor = Object.getOwnPropertyDescriptor(parent, key);
    }
    const current = descriptor?.get ?? descriptor?.value;
    if (spies.has(current)) return current;
    if (descriptor && !('value' in descriptor)) throw new Error('spyOn(target, prop) does not support accessor properties yet');
    const original = descriptor ?? { configurable: true, enumerable: true, writable: true, value: undefined };
    const spy = createMock(current, () => Object.defineProperty(target, key, original));
    if (typeof current === 'function') {
        Object.defineProperty(target, key, { ...original, value: spy });
    } else {
        Object.defineProperty(target, key, { configurable: true, enumerable: original.enumerable, get: spy, set: spy });
    }
    spies.add(spy);
    return spy;
}
