
const wasmModule = import.meta.use('wasm');
const evbus = import.meta.use('evbus');
if (!wasmModule) throw new Error('WASM support is not available in this build');
const wasm = wasmModule;

type BufferSource = ArrayBuffer | ArrayBufferView;
type WasmImportObject = Record<string, Record<string, unknown>>;
type WasmFunctionExport = (...args: CModuleWASM.WasmFunctionArgument[]) => CModuleWASM.WasmFunctionResult;
type WasmExportValue = WasmFunctionExport | Memory | Table | Global;
type WasmExports = Record<string, WasmExportValue>;
type WebAssemblyFacade = {
    Module: typeof Module;
    Instance: typeof Instance;
    Memory: typeof Memory;
    Table: typeof Table;
    Global: typeof Global;
    CompileError: typeof CompileError;
    LinkError: typeof LinkError;
    RuntimeError: typeof RuntimeError;
    readonly [Symbol.toStringTag]: string;
    validate(bufferSource: BufferSource): boolean;
    compile(bufferSource: BufferSource): Promise<Module>;
    instantiate(source: BufferSource | Module, importObject?: WasmImportObject): Promise<Instance | { module: Module; instance: Instance }>;
    compileStreaming(source: Response | Promise<Response>): Promise<Module>;
    instantiateStreaming(source: Response | Promise<Response>, importObject?: WasmImportObject): Promise<{ module: Module; instance: Instance }>;
};
type WasmErrorLike = {
    message?: unknown;
    name?: unknown;
    code?: unknown;
    /** Native error class tag; the C layer cannot set `name` on a bare Error. */
    wasmError?: unknown;
};

function toArrayBuffer(source: BufferSource): ArrayBuffer {
    if (source instanceof ArrayBuffer) return source;
    const ret = source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
    if (ret instanceof SharedArrayBuffer)
        throw new TypeError('SharedArrayBuffer is not supported');
    return ret;
}

function toUint8Array(source: BufferSource): Uint8Array {
    if (source instanceof Uint8Array) return source;
    if (source instanceof ArrayBuffer) return new Uint8Array(source);
    /*
     * A non-BufferSource must raise a TypeError, not be reported as an invalid
     * module. WebAssembly.validate('x') returning false claimed the argument was
     * a well-formed-but-invalid module, hiding the caller's type error.
     */
    if (typeof source !== 'object' || source === null || !('buffer' in source)) {
        throw new TypeError('first argument must be an ArrayBuffer or a typed array object');
    }
    if (source.buffer instanceof SharedArrayBuffer)
        throw new TypeError('SharedArrayBuffer is not supported');
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
}

function wrapWasmError<T>(fn: () => T): T {
    try {
        return fn();
    } catch (e: unknown) {
        const record = typeof e === 'object' && e !== null ? e as WasmErrorLike : undefined;
        const msg = typeof record?.message === 'string' ? record.message : String(e);
        const tag = String(record?.wasmError || record?.name || record?.code || '');
        if (tag.includes('Compile')) throw new CompileError(msg);
        if (tag.includes('Link')) throw new LinkError(msg);
        if (tag.includes('Runtime')) throw new RuntimeError(msg);
        if (tag === 'RangeError' && !(e instanceof RangeError)) throw new RangeError(msg);
        if (tag === 'TypeError' && !(e instanceof TypeError)) throw new TypeError(msg);
        throw e;
    }
}

// Absent section name must yield [], not one zero-length buffer.
function customSectionsByName(module: CModuleWASM.Module, sectionName: string): ArrayBuffer[] {
    const section = module.customSections(sectionName);
    return Array.isArray(section) ? section : section ? [section] : [];
}

type ExternKind = CModuleWASM.ModuleExportDescriptor['kind'];
type NativeExternBinding = {
    kind: ExternKind;
    instance: CModuleWASM.Instance;
    index: number;
};
type StandaloneTableBinding = {
    kind: 'table';
    read(): Pick<CModuleWASM.TableImportDescriptor, 'element' | 'initial' | 'maximum' | 'values'>;
    bind(instance: CModuleWASM.Instance, index: number): void;
};
type NativeBindings = {
    externs: WeakMap<object, NativeExternBinding | StandaloneTableBinding>;
    functions: WeakMap<CModuleWASM.Instance, Map<number, WasmFunctionExport>>;
};
type PendingExternBinding = {
    index: number;
    bind(instance: CModuleWASM.Instance, index: number): void;
};
type ResolvedImports = {
    pendingBindings: PendingExternBinding[];
    functionDescs: CModuleWASM.ImportFunctionDescriptor[];
};

function getNativeBindings(): NativeBindings {
    let bindings = evbus.get<NativeBindings>('cno.wasm', 'nativeBindings');
    if (!bindings) {
        bindings = { externs: new WeakMap(), functions: new WeakMap() };
        evbus.set('cno.wasm', 'nativeBindings', bindings);
    }
    return bindings;
}

function nativeExternBinding(value: unknown): NativeExternBinding | StandaloneTableBinding | undefined {
    return value !== null && (typeof value === 'object' || typeof value === 'function')
        ? getNativeBindings().externs.get(value)
        : undefined;
}

function registerNativeExport(target: object, kind: ExternKind, instance: CModuleWASM.Instance, index: number): void {
    getNativeBindings().externs.set(target, { kind, instance, index });
}

function externKey(kind: ExternKind, index: number): string {
    return `${kind}:${index}`;
}

const WASM_HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
const OWNER_EXPORT_NAME = [1, 0x78]; // "x"

function encodeULEB(value: number): number[] {
    const result: number[] = [];
    let remaining = value;
    do {
        let byte = remaining % 128;
        remaining = Math.floor(remaining / 128);
        if (remaining) byte |= 0x80;
        result.push(byte);
    } while (remaining);
    return result;
}

function encodeSLEB(value: bigint): number[] {
    const result: number[] = [];
    let remaining = value;
    while (true) {
        let byte = Number(remaining & 0x7fn);
        remaining >>= 7n;
        const sign = (byte & 0x40) !== 0;
        if ((remaining === 0n && !sign) || (remaining === -1n && sign)) {
            result.push(byte);
            return result;
        }
        byte |= 0x80;
        result.push(byte);
    }
}

function wasmSection(id: number, payload: number[]): number[] {
    return [id, ...encodeULEB(payload.length), ...payload];
}

function wasmLimits(initial: number, maximum: number | undefined): number[] {
    return maximum === undefined
        ? [0, ...encodeULEB(initial)]
        : [1, ...encodeULEB(initial), ...encodeULEB(maximum)];
}

function instantiateOwner(sections: number[][]): CModuleWASM.Instance {
    const bytes = Uint8Array.from([...WASM_HEADER, ...sections.flat()]);
    return wrapWasmError(() => wasm.load(bytes).instantiate());
}

function createMemoryOwner(initial: number, maximum: number | undefined): CModuleWASM.Instance {
    return instantiateOwner([
        wasmSection(5, [1, ...wasmLimits(initial, maximum)]),
        wasmSection(7, [1, ...OWNER_EXPORT_NAME, 2, 0]),
    ]);
}

function createTableOwner(
    element: string,
    initial: number,
    maximum: number | undefined,
): CModuleWASM.Instance {
    return instantiateOwner([
        wasmSection(4, [
            1,
            isFuncrefElement(element) ? 0x70 : 0x6f,
            ...wasmLimits(initial, maximum),
        ]),
        wasmSection(7, [1, ...OWNER_EXPORT_NAME, 1, 0]),
    ]);
}

function floatBytes(value: number, bits: 32 | 64): number[] {
    const buffer = new ArrayBuffer(bits / 8);
    const view = new DataView(buffer);
    if (bits === 32) view.setFloat32(0, value, true);
    else view.setFloat64(0, value, true);
    return [...new Uint8Array(buffer)];
}

function createGlobalOwner(
    type: string,
    mutable: boolean,
    value: CModuleWASM.WasmGlobalValue,
): CModuleWASM.Instance {
    let valueType: number;
    let initializer: number[];
    switch (type) {
        case 'i32':
            valueType = 0x7f;
            initializer = [0x41, ...encodeSLEB(BigInt(toWasmNumber(value) | 0))];
            break;
        case 'i64':
            valueType = 0x7e;
            initializer = [0x42, ...encodeSLEB(value as bigint)];
            break;
        case 'f32':
            valueType = 0x7d;
            initializer = [0x43, ...floatBytes(toWasmNumber(value), 32)];
            break;
        case 'f64':
            valueType = 0x7c;
            initializer = [0x44, ...floatBytes(toWasmNumber(value), 64)];
            break;
        default:
            throw new TypeError(`Invalid global type: '${type}'`);
    }
    return instantiateOwner([
        wasmSection(6, [1, valueType, mutable ? 1 : 0, ...initializer, 0x0b]),
        wasmSection(7, [1, ...OWNER_EXPORT_NAME, 3, 0]),
    ]);
}

/* The element type reaches this layer from two sources with different spellings:
 * a JS-constructed Table uses the descriptor's "anyfunc" (the WebAssembly JS API
 * name), while an imported/exported one is described by Instance.tableInfo(),
 * which reports WAMR's "funcref". Both denote a function table. */
function isFuncrefElement(element: string): boolean {
    return element === 'anyfunc' || element === 'funcref';
}

function wrapFuncref(instance: CModuleWASM.Instance, funcIndex: number): WasmFunctionExport {
    const bindings = getNativeBindings();
    let cache = bindings.functions.get(instance);
    if (!cache) {
        cache = new Map();
        bindings.functions.set(instance, cache);
    }
    const cached = cache.get(funcIndex);
    if (cached) return cached;
    const fn = (...args: CModuleWASM.WasmFunctionArgument[]) =>
        wrapWasmError(() => instance.callByIndex(funcIndex, ...args));
    registerNativeExport(fn, 'function', instance, funcIndex);
    cache.set(funcIndex, fn);
    return fn;
}

function funcrefBacking(value: unknown): NativeExternBinding | undefined {
    const binding = nativeExternBinding(value);
    return binding?.kind === 'function' && 'instance' in binding ? binding : undefined;
}

class CompileError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CompileError';
    }
    
    get [Symbol.toStringTag]() {
        return 'CompileError';
    }
}

class LinkError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'LinkError';
    }
    
    get [Symbol.toStringTag]() {
        return 'LinkError';
    }
}

class RuntimeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RuntimeError';
    }
    
    get [Symbol.toStringTag]() {
        return 'RuntimeError';
    }
}

class Module {
    _native: CModuleWASM.Module;
    #bytes: ArrayBuffer;

    constructor(bufferSource: BufferSource) {
        /* Snapshot the caller's BufferSource: a compiled Module must never see
         * later writes, and non-function extern resolvers need a fresh native
         * copy per instantiation (function callbacks are instance-scoped). */
        this.#bytes = bufferSource instanceof ArrayBuffer
            ? bufferSource.slice(0)
            : toArrayBuffer(bufferSource);
        this._native = wrapWasmError(() => wasm.load(this.#bytes));
    }

    _nativeForInstantiation(): CModuleWASM.Module {
        /* Non-function extern resolvers mutate Module state; isolate them in a
         * fresh native copy so repeated instantiations stay independent. */
        return this._native.imports().some(({ kind }) => kind !== 'function')
            ? wrapWasmError(() => wasm.load(this.#bytes))
            : this._native;
    }

    static exports(module: Module): WebAssembly.ModuleExportDescriptor[] {
        /* Native descriptors carry full type info; the JS API exposes only name and kind. */
        return module._native.exports().map(({ name, kind }) => ({ name, kind }));
    }

    static imports(module: Module): WebAssembly.ModuleImportDescriptor[] {
        /* Native imports report type/link state; keep the standard shape. */
        return module._native.imports().map(({ module: moduleName, name, kind }) => ({
            module: moduleName,
            name,
            kind,
        }));
    }

    static customSections(module: Module, sectionName: string): ArrayBuffer[] {
        return customSectionsByName(module._native, sectionName);
    }
    
    get [Symbol.toStringTag]() {
        return 'WebAssembly.Module';
    }
}

class Memory {
    _instance: CModuleWASM.Instance;
    _index: number;
    _maxPages: number | undefined;

    constructor(descriptor: { initial: number; maximum?: number; shared?: boolean }) {
        /* `initial` is required by the JS API. Without this check `new
         * Memory({})` produced a 0-page memory whose NaN-sized buffer surfaced
         * much later as an unrelated failure. */
        const rawInitial = descriptor !== null && typeof descriptor === 'object'
            ? descriptor.initial
            : undefined;
        const initial = toWasmPageCount(rawInitial, 'initial');
        const rawMaximum = descriptor !== null && typeof descriptor === 'object'
            ? descriptor.maximum
            : undefined;
        const maximum = rawMaximum === undefined ? undefined : toWasmPageCount(rawMaximum, 'maximum');
        if (maximum !== undefined && maximum < initial) {
            throw new RangeError('WebAssembly.Memory(): Property "maximum" is below the initial size');
        }
        if (descriptor?.shared === true) {
            /* The native bridge currently exposes ArrayBuffer-backed memories
             * only. Silently accepting shared:true would violate the API's
             * SharedArrayBuffer/atomic semantics, so fail at construction. */
            throw new TypeError('WebAssembly.Memory shared memories are not supported');
        }
        this._instance = createMemoryOwner(initial, maximum);
        this._index = 0;
        this._maxPages = maximum;
        registerNativeExport(this, 'memory', this._instance, 0);
    }

    get buffer(): ArrayBuffer {
        return wrapWasmError(() => this._instance.memoryBufferAt(this._index));
    }

    grow(delta: number): number {
        const pages = toWasmPageCount(delta, 'delta');
        return wrapWasmError(() => this._instance.growMemoryAt(this._index, pages));
    }
    
    get [Symbol.toStringTag]() {
        return 'WebAssembly.Memory';
    }
}

function toWasmPageCount(value: unknown, name: string): number {
    if (typeof value === 'bigint') {
        throw new TypeError(`WebAssembly.Memory(): Property '${name}' must be convertible to a valid number`);
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) {
        throw new TypeError(`WebAssembly.Memory(): Property '${name}' must be non-negative and finite`);
    }
    const pages = Math.trunc(number);
    if (pages > 65536) throw new RangeError(`WebAssembly.Memory(): Property '${name}' is too large`);
    return pages;
}

const VALID_GLOBAL_TYPES = new Set(['i32', 'i64', 'f32', 'f64']);
const VALID_ELEMENT_TYPES = new Set(['anyfunc', 'funcref', 'externref']);
const MAX_TABLE_ELEMENTS = 10_000_000;

class Table {
    _instance: CModuleWASM.Instance | null;
    _index: number;
    _element: string;
    _array: CModuleWASM.WasmTableValue[];
    _maxSize: number | undefined;

    constructor(descriptor: { element: string; initial: number; maximum?: number }) {
        const element = descriptor !== null && typeof descriptor === 'object'
            ? String(descriptor.element)
            : '';
        if (!VALID_ELEMENT_TYPES.has(element)) {
            throw new TypeError(`Invalid table element type: '${element}'`);
        }
        const initial = toTableSize(descriptor.initial, 'initial');
        const maximum = descriptor.maximum === undefined
            ? undefined
            : toTableSize(descriptor.maximum, 'maximum');
        if (maximum !== undefined && maximum < initial) {
            throw new RangeError('WebAssembly.Table(): Property "maximum" is below the initial size');
        }
        this._instance = element === 'externref'
            ? createTableOwner(element, initial, maximum)
            : null;
        this._index = 0;
        this._element = element;
        this._maxSize = maximum;
        this._array = this._instance ? [] : new Array(initial).fill(null);
        if (this._instance) {
            registerNativeExport(this, 'table', this._instance, 0);
        } else {
            getNativeBindings().externs.set(this, {
                kind: 'table',
                read: () => ({
                    element: 'funcref',
                    initial: this._array.length,
                    maximum: this._maxSize,
                    values: this._array,
                }),
                bind: (instance, index) => {
                    this._instance = instance;
                    this._index = index;
                    this._array = [];
                    registerNativeExport(this, 'table', instance, index);
                },
            });
        }
    }

    get length(): number {
        const instance = this._instance;
        if (instance) return wrapWasmError(() => instance.tableSizeAt(this._index));
        return this._array.length;
    }

    get(index: number): CModuleWASM.WasmTableValue {
        const tableIndex = toTableIndex(index);
        const instance = this._instance;
        if (instance) {
            if (tableIndex >= instance.tableSizeAt(this._index)) {
                throw new RangeError('index out of bounds');
            }
            const raw = wrapWasmError(() => instance.tableGetAt(this._index, tableIndex));
            /* C returns {owner, index} for funcref slots: the defining Instance
             * travels with the function. */
            if (isFuncrefElement(this._element) && raw !== null) {
                const ref = raw as unknown as CModuleWASM.WasmFuncref;
                return wrapFuncref(ref.owner, ref.index) as unknown as CModuleWASM.WasmTableValue;
            }
            return raw;
        }
        if (tableIndex >= this._array.length) {
            throw new RangeError('index out of bounds');
        }
        return this._array[tableIndex];
    }

    set(index: number, value: CModuleWASM.WasmTableValue): void {
        const tableIndex = toTableIndex(index);
        const instance = this._instance;
        if (instance) {
            if (tableIndex >= instance.tableSizeAt(this._index)) {
                throw new RangeError('index out of bounds');
            }
            let toStore = value;
            if (isFuncrefElement(this._element) && value !== null) {
                /* Only a wasm funcref may be stored. Without this check the C
                 * layer's JS_ToUint32 turns any other value into 0 and silently
                 * aliases the slot to function index 0. */
                const backing = funcrefBacking(value);
                if (!backing || backing.instance !== instance) {
                    throw new TypeError('Argument 1 must be null or a WebAssembly function');
                }
                toStore = backing.index;
            }
            wrapWasmError(() => instance.tableSetAt(this._index, tableIndex, toStore));
            return;
        }
        if (tableIndex >= this._array.length) {
            throw new RangeError('index out of bounds');
        }
        if (isFuncrefElement(this._element) && value !== null && !funcrefBacking(value)) {
            throw new TypeError('Argument 1 must be null or a WebAssembly function');
        }
        this._array[tableIndex] = value;
    }

    grow(delta: number, init?: CModuleWASM.WasmTableValue): number {
        const count = toTableSize(delta, 'delta');
        const initialValue = arguments.length < 2 ? null : init;
        const instance = this._instance;
        if (instance) {
            let toStore = initialValue;
            if (isFuncrefElement(this._element) && initialValue !== null) {
                const backing = funcrefBacking(initialValue);
                if (!backing || backing.instance !== instance) {
                    throw new TypeError('Argument 1 must be null or a WebAssembly function');
                }
                toStore = backing.index;
            }
            const grown = wrapWasmError(() => instance.tableGrowAt(this._index, count, toStore));
            /* WAMR reports refusal as -1; the JS API specifies a RangeError. */
            if (grown < 0) throw new RangeError('failed to grow table');
            return grown;
        }
        const oldLength = this._array.length;
        const newLength = oldLength + count;
        if (this._maxSize !== undefined && newLength > this._maxSize) {
            throw new RangeError('failed to grow table');
        }
        if (newLength > MAX_TABLE_ELEMENTS) throw new RangeError('failed to grow table');
        if (isFuncrefElement(this._element) && initialValue !== null && !funcrefBacking(initialValue)) {
            throw new TypeError('Argument 1 must be null or a WebAssembly function');
        }
        for (let i = 0; i < count; i++) {
            this._array.push(initialValue);
        }
        return oldLength;
    }
    
    get [Symbol.toStringTag]() {
        return 'WebAssembly.Table';
    }
}

function toTableSize(value: unknown, name: string): number {
    if (typeof value === 'bigint') throw new TypeError('Cannot convert a BigInt value to a number');
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) {
        throw new TypeError(`WebAssembly.Table(): Property '${name}' must be non-negative and finite`);
    }
    const size = Math.trunc(number);
    if (size > MAX_TABLE_ELEMENTS) throw new RangeError(`WebAssembly.Table(): Property '${name}' is too large`);
    return size;
}

function toTableIndex(value: unknown): number {
    if (typeof value === 'bigint') throw new TypeError('Cannot convert a BigInt value to a number');
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) throw new TypeError('table index must be non-negative and finite');
    const index = Math.trunc(number);
    if (index > 0xffffffff) throw new RangeError('index out of bounds');
    return index;
}

class Global {
    _instance: CModuleWASM.Instance;
    _index: number;
    _mutable: boolean;
    _type: string;

    constructor(descriptor: { value: string; mutable: boolean }, initialValue: CModuleWASM.WasmGlobalValue) {
        if (!VALID_GLOBAL_TYPES.has(descriptor.value)) {
            throw new TypeError(`Invalid global type: '${descriptor.value}'`);
        }
        const value = coerceGlobalValue(descriptor.value, initialValue);
        this._instance = createGlobalOwner(
            descriptor.value,
            descriptor.mutable,
            value,
        );
        this._index = 0;
        this._type = descriptor.value;
        this._mutable = descriptor.mutable;
        registerNativeExport(this, 'global', this._instance, 0);
    }

    get value(): CModuleWASM.WasmGlobalValue {
        const instance = this._instance;
        return wrapWasmError(() => instance.getGlobalAt(this._index));
    }

    set value(newValue: CModuleWASM.WasmGlobalValue) {
        if (!this._mutable) throw new TypeError('Global is immutable');
        const coerced = coerceGlobalValue(this._type, newValue);
        const instance = this._instance;
        wrapWasmError(() => instance.setGlobalAt(this._index, coerced));
    }

    valueOf(): CModuleWASM.WasmGlobalValue {
        return this.value;
    }
    
    get [Symbol.toStringTag]() {
        return 'WebAssembly.Global';
    }
}

// f32 globals must read back at f32 precision (Math.fround).
function coerceGlobalValue(type: string, value: CModuleWASM.WasmGlobalValue): CModuleWASM.WasmGlobalValue {
    switch (type) {
        case 'i32': return toWasmNumber(value) | 0;
        case 'i64':
            if (typeof value === 'bigint') return value;
            throw new TypeError('Global value must be a BigInt for i64 type');
        case 'f32': return Math.fround(toWasmNumber(value));
        case 'f64': return toWasmNumber(value);
        default: return value;
    }
}

function toWasmNumber(value: unknown): number {
    /* ToNumber, unlike Number(), rejects BigInt values for WebAssembly's
     * numeric conversion. */
    if (typeof value === 'bigint') throw new TypeError('Cannot convert a BigInt value to a number');
    return Number(value);
}

class Instance {
    _instance: CModuleWASM.Instance;
    _exports: WasmExports;

    constructor(module: Module, importObject?: WasmImportObject) {
        const nativeModule = module._nativeForInstantiation();
        let pendingBindings: PendingExternBinding[] = [];
        let functionDescs: CModuleWASM.ImportFunctionDescriptor[] = [];
        if (importObject !== undefined && (typeof importObject !== 'object' || importObject === null)) {
            throw new TypeError('WebAssembly.Instance(): Argument 1 must be an object');
        }
        if (importObject) {
            ({ pendingBindings, functionDescs } = resolveImportObject(
                nativeModule, importObject,
            ));
        } else if (nativeModule.imports().some(({ module: moduleName }) =>
            moduleName !== 'wasi_snapshot_preview1' && moduleName !== 'wasi_unstable'
        )) {
            /* A module declaring non-WASI imports cannot be instantiated with no
             * import object. Skipping resolution entirely linked it against
             * nothing and produced a live Instance whose imported calls were
             * unbound. */
            throw new TypeError('WebAssembly.Instance(): Argument 1 must be an object');
        }
        this._instance = wrapWasmError(() => nativeModule.instantiate(
            functionDescs.length > 0 || pendingBindings.length > 0 ? {
                functions: functionDescs.length > 0 ? functionDescs : undefined,
                beforeInitialize: pendingBindings.length > 0 ? instance => {
                    for (const binding of pendingBindings) {
                        binding.bind(instance, binding.index);
                    }
                } : undefined,
            } : undefined,
        ));
        this._exports = createExports(this._instance, nativeModule);
        Object.freeze(this._exports);
    }

    get exports(): WasmExports {
        return this._exports;
    }
    
    get [Symbol.toStringTag]() {
        return 'WebAssembly.Instance';
    }
}

function resolveImportObject(
    nativeModule: CModuleWASM.Module,
    importObject: WasmImportObject
): ResolvedImports {
    const imports = nativeModule.imports();
    const functionDescs: CModuleWASM.ImportFunctionDescriptor[] = [];
    const globalDescs: CModuleWASM.GlobalImportDescriptor[] = [];
    const memoryDescs: CModuleWASM.MemoryImportDescriptor[] = [];
    const tableDescs: CModuleWASM.TableImportDescriptor[] = [];
    const pendingBindings: PendingExternBinding[] = [];
    const standaloneImports = new WeakMap<object, number>();
    let wasiSet = false;

    for (const imp of imports) {
        const isWasi = imp.module === 'wasi_snapshot_preview1' || imp.module === 'wasi_unstable';
        const moduleObj = importObject[imp.module];
        const value = moduleObj ? moduleObj[imp.name] : undefined;

        if (value === undefined) {
            if (isWasi) {
                if (!wasiSet) {
                    nativeModule.configureWasi({ args: [] });
                    wasiSet = true;
                }
                continue;
            }
            throw new LinkError(
                `import object field '${imp.module}.${imp.name}' is not provided`
            );
        }

        const backing = nativeExternBinding(value);
        if (backing && backing.kind !== imp.kind) {
            throw new LinkError('WebAssembly extern kind mismatch');
        }
        switch (imp.kind) {
            case 'function':
                if (typeof value !== 'function') {
                    throw new LinkError(
                        `import object field '${imp.module}.${imp.name}' is not a Function`
                    );
                }
                functionDescs.push({
                    module: imp.module,
                    name: imp.name,
                    func: value as CModuleWASM.ImportFunctionDescriptor['func'],
                    ...(backing && 'instance' in backing ? {
                        provider: backing.instance,
                        sourceIndex: backing.index,
                        owner: value,
                    } : {}),
                });
                break;
            case 'global':
                if (backing && 'instance' in backing) {
                    const info = backing.instance.globalInfoAt(backing.index);
                    const type = info.type;
                    if (type !== 'i32' && type !== 'i64' && type !== 'f32' && type !== 'f64') {
                        throw new LinkError(`Unsupported WebAssembly.Global import type '${type}'`);
                    }
                    globalDescs.push({
                        module: imp.module,
                        name: imp.name,
                        value: toGlobalImportValue(backing.instance.getGlobalAt(backing.index)),
                        type,
                        mutable: info.mutable,
                        owner: value,
                        provider: backing.instance,
                        sourceIndex: backing.index,
                    });
                } else {
                    globalDescs.push({
                        module: imp.module,
                        name: imp.name,
                        value: typeof value === 'bigint' ? value : Number(value),
                        type: inferGlobalType(value),
                        mutable: false,
                    });
                }
                break;
            case 'memory':
                if (!backing || !('instance' in backing)) {
                    throw new LinkError(
                        `import object field '${imp.module}.${imp.name}' is not a WebAssembly.Memory`
                    );
                }
                {
                    const info = backing.instance.memoryInfoAt(backing.index);
                    memoryDescs.push({
                        module: imp.module,
                        name: imp.name,
                        initial: info.currentPages,
                        maximum: info.maximumPages,
                        owner: value,
                        provider: backing.instance,
                        sourceIndex: backing.index,
                    });
                }
                break;
            case 'table':
                if (!backing || backing.kind !== 'table') {
                    throw new LinkError(
                        `import object field '${imp.module}.${imp.name}' is not a WebAssembly.Table`
                    );
                }
                {
                    if ('instance' in backing) {
                        const info = backing.instance.tableInfoAt(backing.index);
                        tableDescs.push({
                            module: imp.module,
                            name: imp.name,
                            element: info.element === 'unknown' ? 'funcref' : info.element,
                            initial: info.cur_size,
                            maximum: info.max_size,
                            owner: value,
                            provider: backing.instance,
                            sourceIndex: backing.index,
                        });
                    } else {
                        const owner = value as object;
                        const firstIndex = standaloneImports.get(owner);
                        tableDescs.push({
                            module: imp.module,
                            name: imp.name,
                            ...backing.read(),
                            owner,
                            ...(firstIndex === undefined ? {} : { sourceImportIndex: firstIndex }),
                        });
                        if (firstIndex === undefined) {
                            standaloneImports.set(owner, imp.externIndex);
                            pendingBindings.push({ index: imp.externIndex, bind: backing.bind });
                        }
                    }
                }
                break;
        }
    }

    if (globalDescs.length > 0) {
        wrapWasmError(() => nativeModule.resolveGlobals(globalDescs));
    }
    if (memoryDescs.length > 0) {
        wrapWasmError(() => nativeModule.resolveMemories(memoryDescs));
    }
    if (tableDescs.length > 0) {
        wrapWasmError(() => nativeModule.resolveTables(tableDescs));
    }
    return { pendingBindings, functionDescs };
}

function inferGlobalType(value: unknown): 'i32' | 'i64' | 'f32' | 'f64' {
    if (typeof value === 'bigint') return 'i64';
    if (typeof value === 'number' && Number.isInteger(value)) return 'i32';
    return 'f64';
}

function toGlobalImportValue(value: CModuleWASM.WasmGlobalValue): number | bigint {
    if (typeof value === 'number' || typeof value === 'bigint') return value;
    throw new LinkError('WebAssembly.Global import value must be numeric');
}

function createExports(
    instance: CModuleWASM.Instance,
    nativeModule: CModuleWASM.Module
): WasmExports {
    const exports = nativeModule.exports();
    const result: WasmExports = {};
    const cache = new Map<string, WasmExportValue>();

    for (const exp of exports) {
        const imported = instance.importedExtern(exp.kind, exp.externIndex);
        if (imported !== undefined) {
            result[exp.name] = imported as WasmExportValue;
            cache.set(externKey(exp.kind, exp.externIndex), imported as WasmExportValue);
            continue;
        }
        const key = externKey(exp.kind, exp.externIndex);
        const cached = cache.get(key);
        if (cached) {
            result[exp.name] = cached;
            continue;
        }
        let exported: WasmExportValue;
        switch (exp.kind) {
            case 'function': {
                exported = wrapFuncref(instance, exp.externIndex);
                break;
            }
            case 'memory': {
                const mem: Memory = Object.create(Memory.prototype);
                mem._instance = instance;
                mem._index = exp.externIndex;
                const info = instance.memoryInfoAt(exp.externIndex);
                mem._maxPages = info.maximumPages;
                exported = mem;
                break;
            }
            case 'table': {
                const info = instance.tableInfoAt(exp.externIndex);
                const table: Table = Object.create(Table.prototype);
                table._instance = instance;
                table._index = exp.externIndex;
                /* 'unknown' is the C side's funcref placeholder for bytecode
                 * tables; treat it as funcref like the cts compiler does. */
                table._element = info.element === 'unknown' ? 'funcref' : info.element;
                table._array = [];
                table._maxSize = info.max_size;
                exported = table;
                break;
            }
            case 'global': {
                const info = instance.globalInfoAt(exp.externIndex);
                const global: Global = Object.create(Global.prototype);
                global._instance = instance;
                global._index = exp.externIndex;
                global._type = info.type;
                global._mutable = info.mutable;
                exported = global;
                break;
            }
        }
        registerNativeExport(exported!, exp.kind, instance, exp.externIndex);
        cache.set(key, exported!);
        result[exp.name] = exported!;
    }

    return result;
}

if (wasm) {
    const webAssembly: WebAssemblyFacade = {
        Module,
        Instance,
        Memory,
        Table,
        Global,
        CompileError,
        LinkError,
        RuntimeError,

        [Symbol.toStringTag]: 'WebAssembly',

        validate(bufferSource: BufferSource): boolean {
            return wasm.validate(toUint8Array(bufferSource));
        },

        compile(bufferSource: BufferSource): Promise<Module> {
            return Promise.resolve().then(() => new Module(bufferSource));
        },

        instantiate(
            source: BufferSource | Module,
            importObject?: WasmImportObject
        ): Promise<Instance | { module: Module; instance: Instance }> {
            return Promise.resolve().then(() => {
                if (source instanceof Module) {
                    return new Instance(source, importObject);
                }
                const module = new Module(source);
                const instance = new Instance(module, importObject);
                return { module, instance };
            });
        },

        async compileStreaming(source: Response | Promise<Response>): Promise<Module> {
            return new Module(await readStreamingBuffer(source));
        },

        async instantiateStreaming(
            source: Response | Promise<Response>,
            importObject?: WasmImportObject
        ): Promise<{ module: Module; instance: Instance }> {
            const module = new Module(await readStreamingBuffer(source));
            const instance = new Instance(module, importObject);
            return { module, instance };
        },
    };

    Reflect.set(globalThis, 'WebAssembly', webAssembly);
}

async function readStreamingBuffer(source: Response | Promise<Response>): Promise<ArrayBuffer> {
    const response = await source;
    validateWasmMimeType(response);
    return response.arrayBuffer();
}

function validateWasmMimeType(response: Response): void {
    const contentType = response.headers.get('Content-Type') || '';
    if (!contentType.includes('application/wasm')) {
        throw new TypeError(
            `Invalid MIME type: expected 'application/wasm', got '${contentType}'`
        );
    }
}
