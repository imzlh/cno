import type { BinaryInput, KeyInput } from './types';
import { toBuffer, encodeOutput, concatBuffers, getKeyBytes, kKeyData, isKeyObject } from './helpers';
import { errMsg } from '../../utils/error';
import { createUnknownCipherError, withCode } from './errors';

/**
 * ECB/CBC mode plumbing: the native function tables and the incremental
 * cipher/decipher cores that createCipheriv and createDecipheriv build on.
 */

const crypto = import.meta.use('crypto');

// createCipher / createDecipher

export type CipherCore = {
    update(data: BinaryInput, inputEncoding?: string, outputEncoding?: string): Uint8Array | string;
    final(outputEncoding?: string): Uint8Array | string;
    setAutoPadding?(value: boolean): void;
    setAAD?(aad: ArrayBuffer | ArrayBufferView): unknown;
    setAuthTag?(tag: ArrayBuffer | ArrayBufferView): unknown;
    getAuthTag?(): Uint8Array;
};
type BlockFns<Iv extends Uint8Array | null> = {
    keyLength: number;
    encrypt: (key: Uint8Array, iv: Iv, data: Uint8Array) => ArrayBuffer;
    encryptRaw: (key: Uint8Array, iv: Iv, data: Uint8Array) => ArrayBuffer;
    decrypt: (key: Uint8Array, iv: Iv, data: Uint8Array) => ArrayBuffer;
    decryptRaw: (key: Uint8Array, iv: Iv, data: Uint8Array) => ArrayBuffer;
};

export const GCM_KEY_LENGTHS: Record<string, number> = {
    'aes-128-gcm': 16,
    'aes-192-gcm': 24,
    'aes-256-gcm': 32,
};

export function toCipherKey(key: KeyInput): Uint8Array {
    if (isKeyObject(key)) {
        if (key.type !== 'secret') throw new TypeError(`Invalid key object type ${key.type}, expected secret`);
        return key[kKeyData];
    }
    return getKeyBytes(key);
}

export function getEcbFns(algorithm: string): BlockFns<null> {
    let bits: 128 | 192 | 256;
    switch (algorithm) {
        case 'aes-128-ecb': bits = 128; break;
        case 'aes-192-ecb': bits = 192; break;
        case 'aes-256-ecb': bits = 256; break;
        default: throw createUnknownCipherError(algorithm);
    }
    return {
        keyLength: bits / 8,
        encrypt: crypto[`aes${bits}EcbEncrypt`],
        encryptRaw: crypto[`aes${bits}EcbEncryptRaw`],
        decrypt: crypto[`aes${bits}EcbDecrypt`],
        decryptRaw: crypto[`aes${bits}EcbDecryptRaw`],
    };
}

export function getCbcFns(algorithm: string): BlockFns<Uint8Array> {
    let bits: 128 | 192 | 256;
    switch (algorithm) {
        case 'aes-128-cbc': bits = 128; break;
        case 'aes-192-cbc': bits = 192; break;
        case 'aes-256-cbc':
        case 'aes256': bits = 256; break;
        default: throw createUnknownCipherError(algorithm);
    }
    return {
        keyLength: bits / 8,
        encrypt: crypto[`aes${bits}CbcEncrypt`],
        encryptRaw: crypto[`aes${bits}CbcEncryptRaw`],
        decrypt: crypto[`aes${bits}CbcDecrypt`],
        decryptRaw: crypto[`aes${bits}CbcDecryptRaw`],
    };
}

// The C layer (circu.js mod_crypto.c) collapses every OpenSSL failure into a
// generic InternalError, so a padded decipher final() failure is remapped here
// to Node's code. Only applied to decipher final(), where bad padding is the
// dominant cause.
function mapBadDecrypt<T>(operation: () => T): T {
    try {
        return operation();
    } catch (error) {
        const message = errMsg(error);
        if (message === 'Cipher operation failed') {
            const err = withCode(
                new Error('error:1C800064:Provider routines::bad decrypt'),
                'ERR_OSSL_BAD_DECRYPT',
            );
            (err as Error & { cause?: unknown }).cause = error;
            throw err;
        }
        throw error;
    }
}

export function makeBlockCipher<Iv extends Uint8Array | null>(decrypt: boolean, key: Uint8Array, iv: Iv, fns: BlockFns<Iv>): CipherCore {
    let autoPadding = true;
    const chunks: Uint8Array[] = [];
    const raw = decrypt ? fns.decryptRaw : fns.encryptRaw;
    const padded = decrypt ? fns.decrypt : fns.encrypt;

    return {
        update(data: BinaryInput, inputEncoding?: string, outputEncoding?: string) {
            chunks.push(toBuffer(data, inputEncoding));
            const buf = concatBuffers(chunks);
            const fullLength = Math.floor(buf.byteLength / 16) * 16;
            const processLength = decrypt && autoPadding ? Math.max(0, fullLength - 16) : fullLength;
            chunks.length = 0;
            if (buf.byteLength > processLength) chunks.push(buf.subarray(processLength));
            if (processLength === 0) return encodeOutput(new ArrayBuffer(0), outputEncoding);
            const input = buf.subarray(0, processLength);
            const out = raw(key, iv, input);
            if (iv !== null) {
                const chain = decrypt ? input : new Uint8Array(out);
                iv.set(chain.subarray(chain.byteLength - 16));
            }
            return encodeOutput(out, outputEncoding);
        },
        final(outputEncoding?: string) {
            const buf = concatBuffers(chunks);
            chunks.length = 0;
            const out = !autoPadding ? raw(key, iv, buf)
                : decrypt ? mapBadDecrypt(() => padded(key, iv, buf))
                : padded(key, iv, buf);
            return encodeOutput(out, outputEncoding);
        },
        setAutoPadding(value: boolean) {
            autoPadding = value;
        },
    };
}
