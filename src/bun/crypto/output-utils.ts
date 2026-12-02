import { Buffer } from 'node:buffer';
import { codedError, invalidArgType, isRawBuffer, stringValue, viewSlots } from './input-utils';

type Digest = Uint8Array<ArrayBuffer>;

// Names accepted by digest()/hash(), compared case-insensitively. Notably
// absent: 'utf-16le'. 'buffer' returns a Buffer.
const ENCODINGS = new Set([
    'hex', 'base64', 'base64url', 'binary', 'latin1', 'ascii',
    'utf8', 'utf-8', 'utf16le', 'ucs2', 'ucs-2', 'buffer',
]);

export interface OutputPlanOptions {
    minimumLength: number;
    nullMeansDefault: boolean;
    defaultOutput: (digest: Digest) => unknown;
}

export function planOutput(output: unknown, options: OutputPlanOptions): (digest: Digest) => unknown {
    if (output === undefined || (output === null && options.nullMeansDefault)) {
        return options.defaultOutput;
    }
    const requested = stringValue(output);
    if (requested !== undefined) {
        const encoding = requested.toLowerCase();
        if (!ENCODINGS.has(encoding)) {
            throw codedError(new TypeError(`Unknown encoding: ${requested}`), 'ERR_INVALID_ARG_VALUE');
        }
        return digest => {
            const buffer = new Buffer(digest.byteLength);
            buffer.set(digest);
            return encoding === 'buffer'
                ? buffer
                : Reflect.apply(buffer.toString, buffer, [encoding]) as string;
        };
    }
    if (isRawBuffer(output)) {
        const target = new Uint8Array(output);
        if (target.byteLength < options.minimumLength) {
            throw invalidArgType(`TypedArray must be at least ${options.minimumLength} bytes`);
        }
        return digest => {
            target.set(digest);
            return output;
        };
    }
    const slots = viewSlots(output);
    if (slots) {
        if (slots.byteLength < options.minimumLength) {
            throw invalidArgType(`TypedArray must be at least ${options.minimumLength} bytes`);
        }
        const target = new Uint8Array(slots.buffer, slots.byteOffset, slots.byteLength);
        return digest => {
            target.set(digest);
            return output;
        };
    }
    throw invalidArgType('output must be of type string or ArrayBuffer or ArrayBufferView');
}
