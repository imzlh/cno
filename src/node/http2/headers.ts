/** node:http2 header conversions and content-length integrity checks. */

import type { H2Header } from '@cnojs/http/h2-native';

export function headerObject(pairs: H2Header[]): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    for (const [n, v] of pairs) {
        const key = n.toLowerCase();
        const prev = out[key];
        if (prev === undefined) out[key] = v;
        else if (Array.isArray(prev)) prev.push(v);
        else out[key] = [prev, v];
    }
    return out;
}

export function toHeaderPairs(headers: Record<string, unknown>): H2Header[] {
    const pseudo: H2Header[] = [];
    const regular: H2Header[] = [];
    for (const [name, value] of Object.entries(headers)) {
        if (value === undefined || value === null) continue;
        const lower = name.toLowerCase();
        const pairs = lower.startsWith(':') ? pseudo : regular;
        if (Array.isArray(value)) {
            for (const item of value) pairs.push([lower, String(item)]);
        } else {
            pairs.push([lower, String(value)]);
        }
    }
    return [...pseudo, ...regular];
}

/**
 * Declared `content-length`, or null when absent/unusable. The only integrity
 * signal here: HEADERS + partial DATA + RST_STREAM(0) otherwise reads as a clean
 * finish. See node-internals.md "h2 body truncation".
 */
export function declaredContentLength(pairs: H2Header[] | null): number | null {
    if (!pairs) return null;
    let found: number | null = null;
    for (const [name, value] of pairs) {
        if (name.toLowerCase() !== 'content-length') continue;
        // Must be a bare non-negative integer; anything else is not a length we
        // can hold the peer to, and a duplicate that disagrees is unusable.
        if (!/^\d+$/.test(value.trim())) return null;
        const n = Number(value.trim());
        if (!Number.isSafeInteger(n)) return null;
        if (found !== null && found !== n) return null;
        found = n;
    }
    return found;
}

export function contentLengthMismatch(
    id: number, expected: number, actual: number,
): Error & { code: string } {
    return Object.assign(
        new Error(
            `HTTP/2 stream ${id} body is ${actual} bytes but content-length declared `
            + `${expected} (stream ended without a complete body)`,
        ),
        { code: 'ERR_HTTP2_STREAM_ERROR' },
    );
}
