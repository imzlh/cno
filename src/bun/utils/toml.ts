import { arrayBufferViewBytes, rawBufferByteLength, sanitizeSurrogates, utf8Decode } from '../../utils/bytes';
import { TomlParser, TomlTemporalValue } from '../../utils/toml';
import { blobBytesOf } from '../blob-intrinsics';
import { isBunFile } from '../file';

type BrandGetter<T> = (this: unknown) => T;

const sharedArrayBufferByteLengthGetter = typeof SharedArrayBuffer === 'function'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get as BrandGetter<number> | undefined
    : undefined;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayBufferGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get! as BrandGetter<ArrayBufferLike>;
const arrayBufferIsView = ArrayBuffer.isView;
const dateGetTime = Date.prototype.getTime;
const dateToISOString = Date.prototype.toISOString;
const emptyBytes = new Uint8Array();

function hasSharedArrayBufferSlot(value: unknown): value is SharedArrayBuffer {
    if (!sharedArrayBufferByteLengthGetter || value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
    try {
        Reflect.apply(sharedArrayBufferByteLengthGetter, value, []);
        return true;
    } catch {
        return false;
    }
}

function windowBytes(buffer: ArrayBufferLike, byteOffset: number, byteLength: number): Uint8Array {
    if (byteLength === 0) return emptyBytes;
    const bytes = new Uint8Array(buffer, byteOffset, byteLength);
    return hasSharedArrayBufferSlot(buffer) ? Uint8Array.from(bytes) : bytes;
}

function viewBytes(value: ArrayBufferView): Uint8Array {
    try {
        const bytes = arrayBufferViewBytes(value);
        const buffer = Reflect.apply(typedArrayBufferGetter, bytes, []);
        return hasSharedArrayBufferSlot(buffer) ? Uint8Array.from(bytes) : bytes;
    } catch {
        return emptyBytes;
    }
}

const parse = (input: unknown): Record<string, any> => {
    if (input == null || typeof input === 'symbol') throw new TypeError('input must be a string, ArrayBuffer, ArrayBufferView or Blob');
    if (isBunFile(input)) {
        throw Object.assign(new TypeError('File blob cannot be used here'), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    let s: string;
    const blob = blobBytesOf(input);
    const rawByteLength = rawBufferByteLength(input);
    if (blob !== undefined || rawByteLength !== undefined || arrayBufferIsView(input)) {
        const bytes = blob ?? (rawByteLength !== undefined
            ? windowBytes(input as ArrayBufferLike, 0, rawByteLength)
            : viewBytes(input as ArrayBufferView));
        try {
            s = utf8Decode(bytes, true);
        } catch (error) {
            if (error instanceof TypeError) throw new SyntaxError('TOML Parse error: Invalid UTF-8 byte sequence');
            throw error;
        }
    } else s = sanitizeSurrogates(String(input));
    return new TomlParser(s).parse();
};

const quoteText = (text: string) => JSON.stringify(sanitizeSurrogates(text)).replace(/\x7f/g, '\\u007f');
const keyText = (key: string) => /^[A-Za-z0-9_-]+$/.test(key) ? key : quoteText(key);
const dateValue = (value: unknown): number | undefined => {
    try {
        return Reflect.apply(dateGetTime, value, []) as number;
    } catch {
        return undefined;
    }
};
const temporalValue = (value: any): string | undefined => {
    const time = dateValue(value);
    if (time !== undefined) {
        if (Number.isNaN(time)) throw new Error('TOML.stringify cannot serialize an invalid Date');
        return (Reflect.apply(dateToISOString, value, []) as string).replace(/\.000Z$/, 'Z');
    }
    if (value instanceof TomlTemporalValue) return value.toString();
    return undefined;
};
const tableValue = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v) && temporalValue(v) === undefined;

const stringify = (input?: unknown, replacer?: unknown, _space?: unknown): string | undefined => {
    if (input === undefined || typeof input === 'function' || typeof input === 'symbol') return undefined;
    if (replacer !== undefined && replacer !== null) throw new Error('TOML.stringify does not support the replacer argument');
    if (!input || typeof input !== 'object' || Array.isArray(input) || dateValue(input) !== undefined || input instanceof String || input instanceof Number || input instanceof Boolean) throw new Error('TOML.stringify expects an object at the top level (a TOML document is a table)');
    const ancestors = new Set<object>();
    const enter = (o: object) => { if (ancestors.has(o)) throw new Error('TOML.stringify cannot serialize circular references'); ancestors.add(o); };
    const scalar = (v: any, context: string): string => {
        if (v === null) throw new Error(context === 'array' ? 'TOML cannot represent null in an array' : `TOML cannot represent null (key '${context}'); remove the key or use a sentinel value`);
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') throw new Error(`TOML cannot represent ${typeof v} in an array`);
        if (typeof v === 'string') return quoteText(v).replace(/\\u0008/g, '\\b').replace(/\\u000c/g, '\\f');
        if (typeof v === 'boolean') return String(v);
        if (typeof v === 'bigint') throw new Error('TOML.stringify cannot serialize BigInt');
        if (typeof v === 'number') { if (Number.isNaN(v)) return 'nan'; if (!Number.isFinite(v)) return v < 0 ? '-inf' : 'inf'; if (Object.is(v, -0)) return '-0.0'; return String(v) + (Number.isInteger(v) && !Number.isSafeInteger(v) && !/[eE]/.test(String(v)) ? '.0' : ''); }
        const t = temporalValue(v); if (t !== undefined) return t;
        enter(v);
        let result: string;
        if (Array.isArray(v)) result = `[${Array.from(v, x => scalar(x, 'array')).join(', ')}]`;
        else result = `{ ${Object.keys(v).filter(k => !['undefined', 'function', 'symbol'].includes(typeof v[k])).map(k => `${keyText(k)} = ${scalar(v[k], k)}`).join(', ')} }`;
        ancestors.delete(v); return result;
    };
    const sections: string[] = [];
    const walk = (obj: any, path: string[], header: string | null) => {
        enter(obj);
        const values: string[] = [], children: Array<[string, any, boolean]> = [];
        for (const k of Object.keys(obj)) {
            const v = obj[k]; if (['undefined', 'function', 'symbol'].includes(typeof v)) continue;
            if (tableValue(v)) children.push([k, v, false]);
            else if (Array.isArray(v) && v.length > 0 && v.every(tableValue)) children.push([k, v, true]);
            else values.push(`${keyText(k)} = ${scalar(v, k)}`);
        }
        if (header !== null && (values.length > 0 || children.length === 0 || header.startsWith('[['))) sections.push([header, ...values].join('\n'));
        else if (values.length) sections.push(values.join('\n'));
        for (const [k, v, array] of children) { const next = [...path, keyText(k)]; if (array) { enter(v); for (const item of v) walk(item, next, `[[${next.join('.')}]]`); ancestors.delete(v); } else walk(v, next, `[${next.join('.')}]`); }
        ancestors.delete(obj);
    };
    walk(input, [], null);
    return sections.length ? sections.join('\n\n') + '\n' : '';
};

export { parse as parseTOML, stringify as stringifyTOML };
export const TOML = { parse, stringify };
