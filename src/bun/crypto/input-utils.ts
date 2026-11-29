const engine = import.meta.use('engine');

const sharedByteLength = typeof SharedArrayBuffer === 'function'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;
export const arrayBufferIsView = ArrayBuffer.isView;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset')!.get!;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const dataViewBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')!.get!;
const dataViewByteOffset = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')!.get!;
const dataViewByteLength = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')!.get!;

interface ViewSlots {
    buffer: ArrayBufferLike;
    byteOffset: number;
    byteLength: number;
}

export function viewSlots(value: unknown): ViewSlots | null {
    if (!arrayBufferIsView(value)) return null;
    try {
        return {
            buffer: Reflect.apply(typedArrayBuffer, value, []) as ArrayBufferLike,
            byteOffset: Reflect.apply(typedArrayByteOffset, value, []) as number,
            byteLength: Reflect.apply(typedArrayByteLength, value, []) as number,
        };
    } catch {
        return {
            buffer: Reflect.apply(dataViewBuffer, value, []) as ArrayBufferLike,
            byteOffset: Reflect.apply(dataViewByteOffset, value, []) as number,
            byteLength: Reflect.apply(dataViewByteLength, value, []) as number,
        };
    }
}

function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
    if (!sharedByteLength || (typeof value !== 'object' && typeof value !== 'function') || value === null) return false;
    try {
        Reflect.apply(sharedByteLength, value, []);
        return true;
    } catch {
        return false;
    }
}

export function isRawBuffer(value: unknown): value is ArrayBufferLike {
    return engine.isArrayBuffer(value) || isSharedArrayBuffer(value);
}

export function stringValue(value: unknown): string | undefined {
    if (typeof value === 'string') return value;
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return undefined;
    try {
        return Reflect.apply(String.prototype.valueOf, value, []) as string;
    } catch {
        return undefined;
    }
}

export function codedError<T extends Error>(error: T, code: string): T {
    Object.defineProperty(error, 'code', { value: code, writable: true, configurable: true });
    return error;
}

export function invalidArgType(message: string): TypeError {
    return codedError(new TypeError(message), 'ERR_INVALID_ARG_TYPE');
}
