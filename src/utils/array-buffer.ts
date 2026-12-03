const Uint8ArrayConstructor = Uint8Array;
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const sharedArrayBufferByteLength = typeof SharedArrayBuffer === 'function'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;
const typedArrayPrototype = Object.getPrototypeOf(Uint8ArrayConstructor.prototype) as object;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset')!.get!;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const dataViewBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')!.get!;
const dataViewByteOffset = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')!.get!;
const dataViewByteLength = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')!.get!;
const emptyBytes = new Uint8ArrayConstructor();

export function rawBufferByteLength(value: unknown): number | undefined {
    try {
        return Reflect.apply(arrayBufferByteLength, value, []);
    } catch {
        if (!sharedArrayBufferByteLength) return undefined;
        try {
            return Reflect.apply(sharedArrayBufferByteLength, value, []);
        } catch {
            return undefined;
        }
    }
}

export function arrayBufferViewBytes(value: ArrayBufferView): Uint8Array<ArrayBufferLike> {
    let buffer: ArrayBufferLike;
    let byteOffset: number;
    let byteLength: number;
    try {
        buffer = Reflect.apply(typedArrayBuffer, value, []);
        byteOffset = Reflect.apply(typedArrayByteOffset, value, []);
        byteLength = Reflect.apply(typedArrayByteLength, value, []);
    } catch {
        try {
            buffer = Reflect.apply(dataViewBuffer, value, []);
            byteOffset = Reflect.apply(dataViewByteOffset, value, []);
            byteLength = Reflect.apply(dataViewByteLength, value, []);
        } catch {
            return emptyBytes;
        }
    }
    return byteLength === 0 ? emptyBytes : new Uint8ArrayConstructor(buffer, byteOffset, byteLength);
}
