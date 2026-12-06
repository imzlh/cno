/** node:tls shared helpers and the CA trust state. */

import type { Duplex } from '../stream';
import type { PromiseLikeResult, TlsCertInput, TlsKeyInput, TlsPemValue } from './types';
import { readSystemCaCerts } from '../../utils/ca-certs';
export { flattenPrototype } from '../_internal/prototype';
import { closeQuietly } from '../_internal/close';

const engine = import.meta.use('engine');
const fs = import.meta.use('fs');

// Preserve the exact byte window returned by the native layer.
export function bufferFromRaw(raw: ArrayBuffer | ArrayBufferView): Buffer {
    return ArrayBuffer.isView(raw)
        ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
        : Buffer.from(raw);
}

export function normalizeAlpnProtocols(value: string[] | Buffer[] | Buffer | undefined): string[] | undefined {
    if (value === undefined) return undefined;
    // Node wire format Buffer: length-prefixed protocol list
    if (typeof value === 'object' && value !== null && !Array.isArray(value)
        && typeof (value as { length?: unknown }).length === 'number'
        && typeof (value as { subarray?: unknown }).subarray === 'function') {
        const buf = value as Buffer;
        const out: string[] = [];
        let i = 0;
        while (i < buf.length) {
            const len = buf[i]!;
            i++;
            if (i + len > buf.length) break;
            out.push(engine.decodeString(buf.subarray(i, i + len)));
            i += len;
        }
        return out.length > 0 ? out : undefined;
    }
    if (!Array.isArray(value)) return undefined;
    const list: string[] = [];
    for (const v of value) {
        if (typeof v === 'string') {
            if (v.length > 0) list.push(v);
        } else if (v && typeof (v as { byteLength?: unknown }).byteLength === 'number') {
            const s = engine.decodeString(v as Uint8Array);
            if (s.length > 0) list.push(s);
        }
    }
    return list.length > 0 ? list : undefined;
}

function pemValueToString(value: TlsPemValue | undefined): string | undefined {
    if (value === undefined) return undefined;
    return typeof value === 'string' ? value : value.toString();
}

function isTlsKeyObject(value: TlsKeyInput): value is Exclude<TlsKeyInput, TlsPemValue> {
    return typeof value === 'object' && value !== null && !(value instanceof Uint8Array);
}

function isTlsCertObject(value: TlsCertInput): value is Exclude<TlsCertInput, TlsPemValue> {
    return typeof value === 'object' && value !== null && !(value instanceof Uint8Array);
}

export function keyInputToString(input: TlsKeyInput): string | undefined {
    if (isTlsKeyObject(input)) return pemValueToString(input.pem ?? input.key);
    return pemValueToString(input);
}

export function certInputToString(input: TlsCertInput): string | undefined {
    if (isTlsCertObject(input)) return pemValueToString(input.pem ?? input.cert);
    return pemValueToString(input);
}

export function isPromiseLikeResult(value: unknown): value is PromiseLikeResult {
    return !!value && typeof value === 'object' && 'then' in value;
}

export function isSocketAddressStream(stream: Duplex | CModuleStreams.Stream): stream is CModuleStreams.TCP {
    return 'sockname' in stream;
}

export function callStreamMethodQuietly(stream: CModuleStreams.Stream, method: 'ref' | 'unref'): void {
    try {
        const fn = Reflect.get(stream, method);
        if (typeof fn === 'function') Reflect.apply(fn, stream, []);
    } catch {
        // Best-effort lifetime hint for native streams.
    }
}

export function shutdownSslPipeQuietly(pipe: CModuleSSL.Pipe): void {
    try {
        pipe.shutdown();
    } catch {
        // destroy() must continue cleaning up the underlying stream.
    }
}

export function closeNativeStreamQuietly(stream: CModuleStreams.Stream): void {
    closeQuietly(stream);
}

// One unit, read and written only here. Docs: docs/node-internals.md

let defaultCACertificates: string[] = [];
/** null = not probed yet; [] = probed, nothing found. */
let systemCACertificates: string[] | null = null;
let defaultCAOverridden = false;

function loadSystemCACertificates(): string[] {
    return systemCACertificates ??= readSystemCaCerts(path => {
        const bytes = fs.readFile(path);
        return engine.decodeString(new Uint8Array(bytes));
    });
}

/** CA PEMs to trust when the caller supplied no explicit `ca`. */
export function effectiveDefaultCACertificates(): string[] {
    // An explicit setDefaultCACertificates() call replaces the system store,
    // matching Node, where it overrides the bundled roots.
    if (defaultCAOverridden) return defaultCACertificates;
    return loadSystemCACertificates();
}

/** POSIX bundles are concatenated; `tls.rootCertificates` needs one PEM per entry. */
function splitPemCertificates(input: string): string[] {
    const blocks: string[] = [];
    const re = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
    for (const match of input.match(re) ?? []) blocks.push(match);
    return blocks;
}

/** Platform trust anchors, one PEM per certificate. */
export const rootCertificates: string[] = (() => {
    try {
        const collected: string[] = [];
        for (const pem of loadSystemCACertificates()) collected.push(...splitPemCertificates(pem));
        return collected;
    } catch {
        // Never let trust-store probing break `import 'node:tls'`.
        return [];
    }
})();

export function setDefaultCACertificates(certs: string[]): void {
    if (!Array.isArray(certs)) {
        throw new TypeError('The "certs" argument must be an array');
    }
    for (const cert of certs) {
        if (typeof cert !== 'string') {
            throw new TypeError('The "certs" array elements must be a string');
        }
    }
    defaultCACertificates = [...certs];
    // Explicit defaults replace, rather than extend, the system store.
    defaultCAOverridden = true;
}
