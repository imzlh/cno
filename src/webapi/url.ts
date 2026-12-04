// URL API Polyfill for QuickJS ng
// Full implementation of URL and URLSearchParams, supports special path formats

import { Blob } from './formdata';
import {
    createObjectUrlId,
    registerObjectURL,
    setObjectURLConstructor,
    unregisterObjectURL,
} from './object-url';
export { resolveObjectURL, resolveObjectURLBytes } from './object-url';
import { percentDecodeBytes, sanitizeSurrogates } from '../utils/bytes';
import { convertToASCII } from '../utils/idna';
import { formatIpv6 } from '../utils/ip';

const textMod = import.meta.use('text');
const utf8Encoder = new textMod.Encoder('utf-8');

// Decode to bytes then UTF-8 (U+FFFD on malformed); per-byte fromCharCode would be Latin-1.
const percentDecodeUtf8 = (str: string): string => {
    const source = utf8Encoder.encode(sanitizeSurrogates(str));
    return new textMod.Decoder().decode(percentDecodeBytes(source));
};

// ==================== Utility Functions ====================

const USERINFO_ENCODE_SET = /[^\w.~!$&'()*+,;=:-]/gu;
const PATH_ENCODE_SET = /[^\w.~!$&'()*+,;=:@\/%-]/gu;
// Backslash is a separator only for special schemes. In a hierarchical
// non-special URL it is ordinary path data and serializes literally.
const NON_SPECIAL_PATH_ENCODE_SET = /[^\w.~!$&'()*+,;=:@\/%\\-]/gu;
const FRAGMENT_ENCODE_SET = /[^\w.~!$&'()*+,;=:@\/?%-]/gu;
const denoCustomInspect = Symbol.for('Deno.customInspect');

const isWindowsDriveLetter = (str: string | undefined): str is string =>
    typeof str === 'string' && /^[a-zA-Z][:|]$/.test(str);
// Single-pass replace over code points (the `u` flag makes a surrogate pair
// match as one, and a lone surrogate still hits the FFFD fallback).
const percentEncode = (str: string, encodeSet: RegExp): string =>
    str.replace(encodeSet, (char) => {
        try {
            return encodeURIComponent(char).replace(/[!'()*]/g, (value) =>
                `%${value.charCodeAt(0).toString(16).toUpperCase()}`,
            );
        } catch {
            return '%EF%BF%BD';
        }
    });

const percentDecode = (str: string): string => {
    try {
        return decodeURIComponent(str);
    } catch {
        return percentDecodeUtf8(str);
    }
};

const URL_TEXT_ENCODE_SET = /[^\x21-\x7E]/gu;
const FORBIDDEN_HOST_CODE_POINT = /[\u0000-\u0020\u007F#%/:<>?@[\\\]^|]/u;

function parseSpecialIpv6(input: string): string | null {
    if (!input.startsWith('[')) return null;
    const end = input.indexOf(']');
    if (end === -1 || (input.length > end + 1 && !input.slice(end + 1).startsWith(':'))) return '';
    const address = formatIpv6(input.slice(1, end));
    return address === null ? '' : `[${address}]`;
}

function stripHostSuffix(input: string): string {
    input = input.replace(/[\t\n\r]/g, '');
    const end = input.search(/[/?#\\]/);
    return end === -1 ? input : input.slice(0, end);
}

// Lone surrogates make encodeURIComponent throw; the URL spec UTF-8-encodes
// them as U+FFFD instead.
const formUrlEncode = (str: string): string => {
    return encodeURIComponent(sanitizeSurrogates(str))
        .replace(/[!'()~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
        .replace(/%20/g, '+');
};

const formUrlDecode = (str: string): string => {
    // Nothing to unescape: `+` becomes a space and `%` starts an escape, so a
    // string with neither is returned untouched (the common case for query
    // strings).
    if (!str.includes('+') && !str.includes('%')) return str;
    const normalized = str.replace(/\+/g, ' ').replace(/%(?![0-9A-Fa-f]{2})/g, '%25');
    try {
        return decodeURIComponent(normalized);
    } catch {
        // Malformed UTF-8 in the escapes — decode to bytes and substitute U+FFFD.
        return percentDecodeUtf8(str.replace(/\+/g, ' '));
    }
};

function parseSpecialDomain(input: string): string | null {
    const decoded = percentDecode(input);
    if (FORBIDDEN_HOST_CODE_POINT.test(decoded)) return null;

    const result = convertToASCII(decoded);
    if (result.error && /[^\x00-\x7F]/u.test(decoded)) return null;
    const host = result.error ? decoded.toLowerCase() : result.domain;
    if (FORBIDDEN_HOST_CODE_POINT.test(host)) return null;
    return parseIpv4Host(host);
}

function parseIpv4Number(input: string): number | null {
    if (input === '') return null;
    let radix = 10;
    let digits = input;
    if (/^0[xX]/.test(digits)) {
        radix = 16;
        digits = digits.slice(2);
    } else if (digits.length > 1 && digits.startsWith('0')) {
        radix = 8;
        digits = digits.slice(1);
    }
    if (!digits) return 0;
    if (!(radix === 16 ? /^[\da-fA-F]+$/ : radix === 8 ? /^[0-7]+$/ : /^\d+$/).test(digits)) return null;
    const value = Number.parseInt(digits, radix);
    return Number.isSafeInteger(value) && value <= 0xFFFFFFFF ? value : null;
}

function endsInIpv4Number(parts: readonly string[]): boolean {
    const last = parts[parts.length - 1]!;
    return parseIpv4Number(last) !== null || /^\d+$/.test(last) || /^0[xX][\da-fA-F]*$/.test(last);
}

function parseIpv4Host(host: string): string | null {
    const parts = host.split('.');
    if (parts[parts.length - 1] === '') parts.pop();
    if (!parts.length || !endsInIpv4Number(parts)) return host;
    if (parts.length > 4) return null;

    const numbers: number[] = [];
    for (const part of parts) {
        const number = parseIpv4Number(part);
        if (number === null) return null;
        numbers.push(number);
    }
    for (let index = 0; index < numbers.length - 1; index++) {
        if (numbers[index]! > 255) return null;
    }
    const lastLimit = 2 ** (8 * (5 - numbers.length));
    if (numbers[numbers.length - 1]! >= lastLimit) return null;

    let address = numbers[numbers.length - 1]!;
    for (let index = 0; index < numbers.length - 1; index++) {
        address += numbers[index]! * 2 ** (8 * (3 - index));
    }
    return [24, 16, 8, 0].map(shift => String((address >>> shift) & 0xFF)).join('.');
}

const isIterable = (value: unknown): value is Iterable<unknown> => {
    if (value === null || value === undefined) return false;
    const iterator = Reflect.get(Object(value), Symbol.iterator);
    return typeof iterator === 'function';
};

// Only dot forms are dot segments; '' is ordinary and carries a trailing slash.
const SINGLE_DOT_SEGMENTS = new Set(['.', '%2e']);
const DOUBLE_DOT_SEGMENTS = new Set(['..', '.%2e', '%2e.', '%2e%2e']);

/** 0 = ordinary segment, 1 = single-dot, 2 = double-dot. */
const dotSegmentKind = (segment: string): number => {
    // Every dot form is at most 6 characters, so longer segments skip the
    // lowercasing allocation entirely.
    if (segment.length === 0 || segment.length > 6) return 0;
    const lower = segment.toLowerCase();
    if (DOUBLE_DOT_SEGMENTS.has(lower)) return 2;
    if (SINGLE_DOT_SEGMENTS.has(lower)) return 1;
    return 0;
};

function requireArguments(name: string, actual: number, required: number): void {
    if (actual >= required) return;
    throw new TypeError(`${name} requires at least ${required} argument${required === 1 ? '' : 's'}`);
}

/**
 * URL parse failures must carry `code: 'ERR_INVALID_URL'` like Node's, or every
 * `catch (e) { if (e.code === 'ERR_INVALID_URL') ... }` in the wild silently
 * takes the wrong branch. Node also exposes the offending input as `.input`.
 */
function invalidUrl(message: string, input?: string): TypeError {
    const err = new TypeError(message) as TypeError & { code?: string; input?: string };
    err.code = 'ERR_INVALID_URL';
    if (input !== undefined) err.input = input;
    return err;
}

const normalizeWindowsPath = (path: string): string => {
    // C:\aaa\bbb -> C:/aaa/bbb
    // /C:\aaa -> C:/aaa
    // /C:/aaa -> C:/aaa

    path = path.replace(/\\/g, '/');

    // Remove leading slash (if followed by a drive letter)
    if (path.startsWith('/') && isWindowsDriveLetter(path.slice(1, 3))) {
        path = path.slice(1);
    }

    // Handle C| format
    if (isWindowsDriveLetter(path.slice(0, 2)) && path[1] === '|') {
        path = path[0] + ':' + path.slice(2);
    }

    return path;
};


// ==================== URLSearchParams ====================

class URLSearchParams implements URLSearchParams {
    #params: Array<[string, string]> = [];
    #updateCallback?: () => void;

    constructor(init?: string | URLSearchParams | Record<string, string> | Iterable<[string, string]>) {
        if (init === undefined || init === null) {
            return;
        }

        if (typeof init === 'string') {
            this.#parseQuery(init);
        } else if (init instanceof URLSearchParams) {
            this.#params = [...init.#params];
        } else if (typeof init === 'object') {
            if (isIterable(init)) {
                for (const pair of init) {
                    if (!isIterable(pair)) throw new TypeError('Each query pair must be iterable');
                    const values = [...pair];
                    if (values.length !== 2) {
                        throw new TypeError('Each query pair must contain exactly two items');
                    }
                    this.#params.push([String(values[0]), String(values[1])]);
                }
            } else {
                for (const [key, value] of Object.entries(init)) {
                    this.#params.push([key, String(value)]);
                }
            }
        }
    }

    #parseQuery(query: string): void {
        query = query.replace(/^\?/, '');

        if (!query) return;

        const pairs = query.split('&');
        for (const pair of pairs) {
            if (!pair) continue;

            const index = pair.indexOf('=');
            if (index === -1) {
                this.#params.push([formUrlDecode(pair), '']);
            } else {
                const key = formUrlDecode(pair.slice(0, index));
                const value = formUrlDecode(pair.slice(index + 1));
                this.#params.push([key, value]);
            }
        }
    }

    append(name: string, value: string): void {
        requireArguments('URLSearchParams.append', arguments.length, 2);
        this.#params.push([String(name), String(value)]);
        this.#updateCallback?.();
    }

    delete(name: string, value?: string): void {
        requireArguments('URLSearchParams.delete', arguments.length, 1);
        const nameStr = String(name);

        if (value !== undefined) {
            const valueStr = String(value);
            this.#params = this.#params.filter(
                ([k, v]) => !(k === nameStr && v === valueStr)
            );
        } else {
            this.#params = this.#params.filter(([k]) => k !== nameStr);
        }

        this.#updateCallback?.();
    }

    get(name: string): string | null {
        requireArguments('URLSearchParams.get', arguments.length, 1);
        const nameStr = String(name);
        const entry = this.#params.find(([k]) => k === nameStr);
        return entry ? entry[1] : null;
    }

    getAll(name: string): string[] {
        requireArguments('URLSearchParams.getAll', arguments.length, 1);
        const nameStr = String(name);
        return this.#params
            .filter(([k]) => k === nameStr)
            .map(([, v]) => v);
    }

    has(name: string, value?: string): boolean {
        requireArguments('URLSearchParams.has', arguments.length, 1);
        const nameStr = String(name);

        if (value !== undefined) {
            const valueStr = String(value);
            return this.#params.some(([k, v]) => k === nameStr && v === valueStr);
        }

        return this.#params.some(([k]) => k === nameStr);
    }

    set(name: string, value: string): void {
        requireArguments('URLSearchParams.set', arguments.length, 2);
        const nameStr = String(name);
        const valueStr = String(value);

        let index = -1;
        this.#params = this.#params.filter(([key], position) => {
            if (key !== nameStr) return true;
            if (index !== -1) return false;
            index = position;
            return true;
        });

        if (index !== -1) {
            this.#params[index] = [nameStr, valueStr];
        } else {
            this.#params.push([nameStr, valueStr]);
        }

        this.#updateCallback?.();
    }

    sort(): void {
        this.#params.sort((a, b) => {
            if (a[0] < b[0]) return -1;
            if (a[0] > b[0]) return 1;
            return 0;
        });
        this.#updateCallback?.();
    }

    toString(): string {
        return this.#params
            .map(([key, value]) => {
                const encodedKey = formUrlEncode(key);
                const encodedValue = formUrlEncode(value);
                return `${encodedKey}=${encodedValue}`;
            })
            .join('&');
    }

    *entries(): URLSearchParamsIterator<[string, string]> {
        let index = 0;
        while (index < this.#params.length) {
            const [key, value] = this.#params[index];
            index++;
            yield [key, value];
        }
    }

    *keys(): URLSearchParamsIterator<string> {
        let index = 0;
        while (index < this.#params.length) {
            const [key] = this.#params[index];
            index++;
            yield key;
        }
    }

    *values(): URLSearchParamsIterator<string> {
        let index = 0;
        while (index < this.#params.length) {
            const [, value] = this.#params[index];
            index++;
            yield value;
        }
    }

    forEach(callback: (value: string, key: string, parent: this) => void, thisArg?: unknown): void {
        requireArguments('URLSearchParams.forEach', arguments.length, 1);
        for (const [key, value] of this.#params) {
            callback.call(thisArg, value, key, this);
        }
    }

    [Symbol.iterator](): URLSearchParamsIterator<[string, string]> {
        return this.entries();
    }

    get size(): number {
        return this.#params.length;
    }

    _setUpdateCallback(callback: () => void): void {
        this.#updateCallback = callback;
    }

    _replaceFromQuery(query: string): void {
        this.#params = [];
        this.#parseQuery(query);
    }

    get [Symbol.toStringTag]() {
        return 'URLSearchParams';
    }
}

const SPECIAL_SCHEMES: Record<string, number> = {
    'ftp': 21,
    'file': -1,
    'http': 80,
    'https': 443,
    'ws': 80,
    'wss': 443
};

class URL implements globalThis.URL {
    #scheme = '';
    #username = '';
    #password = '';
    #host = '';
    #port = '';
    #path: string[] = [];
    /**
     * "Cannot-be-a-base" URLs (`data:`, `mailto:`, `blob:` — any non-special
     * scheme not followed by `//`) keep an opaque path: one verbatim string that
     * is never split, normalized, or given a leading `/`.
     */
    #opaquePath: string | null = null;
    #hasQuery = false;
    #query: string | null = null;
    #fragment = '';
    #hasFragment = false;
    #searchParams: URLSearchParams;

    static parse(url: string, base?: string | globalThis.URL): URL | null {
        try {
            return new URL(url, base);
        } catch {
            return null;
        }
    }

    static canParse(url: string, base?: string): boolean {
        try {
            new URL(url, base);
            return true;
        } catch {
            return false;
        }
    }

    constructor(url: string | globalThis.URL, base?: string | globalThis.URL) {
        this.#searchParams = new URLSearchParams();
        this.#searchParams._setUpdateCallback(() => {
            this.#query = this.#searchParams.toString();
            this.#hasQuery = this.#query !== '';
        });

        this.#parse(String(url), base);
    }

    #parse(input: string, base?: string | globalThis.URL): void {
        // Strip C0/space at the ends, then all tab/LF/CR; `.trim()` gets both wrong.
        input = String(input)
            .replace(/^[\u0000- ]+/, '')
            .replace(/[\u0000- ]+$/, '')
            .replace(/[\t\n\r]/g, '');

        // Standard URL parsing
        const baseUrl = base ? (typeof base === 'string' ? new URL(base) : base as URL) : null;

        // Handle special formats (only when there is no base URL)
        if (!baseUrl) {
            if (/^[a-zA-Z]:[\/\\]/.test(input) || /^[a-zA-Z]\|[\/\\]/.test(input)) {
                this.#scheme = 'file';
                this.#path = normalizeWindowsPath(input).split('/').filter(p => p);
                return;
            }

            if (input.startsWith('/') && !input.startsWith('//')) {
                this.#scheme = 'file';
                this.#path = input.split('/').slice(1);
                return;
            }
        }

        // Extract fragment
        const fragmentIndex = input.indexOf('#');
        if (fragmentIndex !== -1) {
            this.#hasFragment = true;
            this.#fragment = input.slice(fragmentIndex + 1);
            input = input.slice(0, fragmentIndex);
        }

        // Extract query
        const queryIndex = input.indexOf('?');
        if (queryIndex !== -1) {
            this.#hasQuery = true;
            this.#query = input.slice(queryIndex + 1);
            input = input.slice(0, queryIndex);
        }

        // Parse scheme
        const schemeMatch = input.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
        // Opaque path only for a scheme spelled out in the input; an inherited
        // scheme is a relative reference.
        const schemeFromInput = schemeMatch !== null;
        if (schemeMatch) {
            this.#scheme = schemeMatch[1].toLowerCase();
            input = input.slice(schemeMatch[0].length);
            while (input.startsWith(':')) {
                input = input.slice(1);
            }
        } else if (baseUrl) {
            this.#scheme = baseUrl.#scheme;
        } else {
            throw invalidUrl('Invalid URL: no scheme');
        }

        // Special scheme handling
        const isSpecial = this.#scheme in SPECIAL_SCHEMES;

        // Opaque only when `/` does not follow the scheme: `foo:/a/b` has a list
        // path (`pack:/…` bases depend on this).
        if (!isSpecial && schemeFromInput && !input.startsWith('/')) {
            this.#opaquePath = input;
            if (this.#query !== null) {
                this.#searchParams._replaceFromQuery(this.#query);
            }
            return;
        }

        if (!isSpecial && !schemeFromInput && baseUrl !== null && baseUrl.#opaquePath !== null) {
            if (input !== '' || this.#hasQuery || !this.#hasFragment) {
                throw invalidUrl('Invalid URL');
            }
            // Fragment-only against an opaque base keeps the base path verbatim.
            this.#opaquePath = baseUrl.#opaquePath;
            if (this.#query === null && baseUrl.#hasQuery) {
                this.#query = baseUrl.#query;
                this.#hasQuery = true;
            }
            if (this.#query !== null) {
                this.#searchParams._replaceFromQuery(this.#query);
            }
            return;
        }

        // Parse authority
        if (input.startsWith('//')) {
            input = input.slice(2);

            const authorityEnd = input.search(isSpecial ? /[/?#\\]/ : /[/?#]/);
            let authority = authorityEnd === -1 ? input : input.slice(0, authorityEnd);
            let rest = authorityEnd === -1 ? '' : input.slice(authorityEnd);

            if (isSpecial && this.#scheme !== 'file' && authority === '' && rest !== '') {
                const hostStart = rest.search(/[^/\\]/);
                if (hostStart !== -1) {
                    const hostEnd = rest.slice(hostStart).search(/[/?#\\]/);
                    authority = hostEnd === -1 ? rest.slice(hostStart) : rest.slice(hostStart, hostStart + hostEnd);
                    rest = hostEnd === -1 ? '' : rest.slice(hostStart + hostEnd);
                }
            }

            // "file host state": a Windows drive letter is never a host — it starts
            // the path (`file://C:/x` is `file:///C:/x`), and `localhost` drops.
            if (this.#scheme === 'file' && isWindowsDriveLetter(authority)) {
                input = '/' + authority + rest;
            } else {
                input = rest;
                this.#parseAuthority(authority, isSpecial);
                if (isSpecial && this.#scheme !== 'file' && this.#host === '') {
                    throw invalidUrl('Invalid URL: empty host');
                }
                if (this.#scheme === 'file' && this.#host.toLowerCase() === 'localhost') {
                    this.#host = '';
                }
            }
        } else if (baseUrl && this.#scheme === baseUrl.#scheme) {
            this.#username = baseUrl.#username;
            this.#password = baseUrl.#password;
            this.#host = baseUrl.#host;
            this.#port = baseUrl.#port;
            this.#path = [...baseUrl.#path];
            if (input && !input.startsWith('/')) {
                if (this.#path.length > 0) {
                    this.#path.pop();
                }
            }
        }

        // Parse path
        if (input) {
            this.#parsePath(input, isSpecial);
        }

        // Update searchParams
        if (this.#query !== null) {
            this.#searchParams._replaceFromQuery(this.#query);
        }
    }

    #parseAuthority(authority: string, isSpecial: boolean): void {
        // Extract userinfo
        const atIndex = authority.lastIndexOf('@');
        if (atIndex !== -1) {
            const userinfo = authority.slice(0, atIndex);
            authority = authority.slice(atIndex + 1);

            const colonIndex = userinfo.indexOf(':');
            if (colonIndex === -1) {
                this.#username = percentDecode(userinfo);
            } else {
                this.#username = percentDecode(userinfo.slice(0, colonIndex));
                this.#password = percentDecode(userinfo.slice(colonIndex + 1));
            }
        }

        // Extract host and port
        if (authority.startsWith('[')) {
            // IPv6
            const endBracket = authority.indexOf(']');
            const host = parseSpecialIpv6(authority);
            if (endBracket === -1 || host === null || host === '') {
                throw invalidUrl('Invalid URL: unclosed IPv6 address');
            }
            this.#host = host;
            authority = authority.slice(endBracket + 1);
        } else {
            const colonIndex = authority.lastIndexOf(':');
            if (colonIndex === -1) {
                if (isSpecial && authority !== '') {
                    const host = parseSpecialDomain(authority);
                    if (host === null) throw invalidUrl('Invalid URL: invalid host');
                    this.#host = host;
                } else {
                    this.#host = authority.toLowerCase();
                }
            } else {
                const domain = authority.slice(0, colonIndex);
                if (isSpecial && domain === '') throw invalidUrl('Invalid URL: empty host');
                if (isSpecial && domain !== '') {
                    const host = parseSpecialDomain(domain);
                    if (host === null) throw invalidUrl('Invalid URL: invalid host');
                    this.#host = host;
                } else {
                    this.#host = domain.toLowerCase();
                }
                authority = authority.slice(colonIndex);
            }
        }

        // Extract port
        if (authority.startsWith(':')) {
            const portStr = authority.slice(1);
            if (portStr && /^\d+$/.test(portStr)) {
                const port = parseInt(portStr, 10);
                if (port > 65535) {
                    throw invalidUrl('Invalid URL: invalid port');
                }
                // Only set when non-default port
                const defaultPort = SPECIAL_SCHEMES[this.#scheme];
                if (defaultPort !== port) {
                    this.#port = String(port);
                }
            } else if (portStr) {
                throw invalidUrl('Invalid URL: invalid port');
            }
        }
    }

    #parsePath(path: string, isSpecial: boolean): void {
        // Special schemes treat `\` as a path separator (query/fragment are already split off).
        if (isSpecial) path = path.replace(/\\/g, '/');

        if (path.startsWith('/')) {
            // An absolute reference resets the path — except that for `file:` the
            // spec's path-start state PRESERVES a Windows drive letter from the
            // base. Without this, `new URL('/x','file:///C:/dir/f.txt')` yields
            // `file:///x` instead of Node's `file:///C:/x`, silently losing the
            // drive on the Windows module-resolution path.
            const firstSegment = this.#path[0];
            const baseDrive = this.#scheme === 'file' && isWindowsDriveLetter(firstSegment)
                ? firstSegment
                : null;
            this.#path = baseDrive !== null ? [baseDrive] : [];
            path = path.slice(1);
        }

        if (!path) return;

        const segments = path.split('/');
        for (let i = 0; i < segments.length; i++) {
            const segment = segments[i]!;
            const isLast = i === segments.length - 1;
            const kind = dotSegmentKind(segment);
            if (kind === 2) {
                const onlyDrive = this.#scheme === 'file' && this.#path.length === 1
                    && isWindowsDriveLetter(this.#path[0]);
                if (this.#path.length > 0 && !onlyDrive) {
                    this.#path.pop();
                }
                if (isLast) this.#path.push('');
            } else if (kind === 1) {
                if (isLast) this.#path.push('');
            } else {
                this.#path.push(segment);
            }
        }

        // A leading Windows drive letter normalizes `C|` to `C:`.
        const first = this.#path[0];
        if (this.#scheme === 'file' && first !== undefined && isWindowsDriveLetter(first) && first[1] === '|') {
            this.#path[0] = first[0] + ':';
        }

    }

    // ==================== Getters ====================

    get href(): string {
        return this.toString();
    }

    set href(value: string) {
        this.#scheme = ''; this.#host = ''; this.#port = '';
        this.#username = ''; this.#password = '';
        this.#path = []; this.#opaquePath = null; this.#query = null; this.#hasQuery = false; this.#fragment = '';
        this.#hasFragment = false;
        this.#parse(value);
    }

    get origin(): string {
        if (this.#scheme === 'blob') {
            try {
                const url = new URL(this.pathname);
                return url.origin;
            } catch {
                return 'null';
            }
        }

        if (this.#scheme === 'file') {
            return 'null';
        }

        if (!(this.#scheme in SPECIAL_SCHEMES)) {
            return 'null';
        }

        let origin = `${this.#scheme}://${this.#host}`;
        if (this.#port) {
            origin += `:${this.#port}`;
        }
        return origin;
    }

    get protocol(): string {
        return this.#scheme + ':';
    }

    set protocol(value: string) {
        const scheme = String(value).replace(/:$/, '').toLowerCase();
        if (scheme && /^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(scheme)) {
            this.#scheme = scheme;
        }
    }

    get username(): string {
        return this.#username;
    }

    set username(value: string) {
        if (this.#scheme === 'file') return;
        this.#username = percentEncode(String(value), USERINFO_ENCODE_SET);
    }

    get password(): string {
        return this.#password;
    }

    set password(value: string) {
        if (this.#scheme === 'file') return;
        this.#password = percentEncode(String(value), USERINFO_ENCODE_SET);
    }

    get host(): string {
        if (!this.#host) return '';
        return this.#port ? `${this.#host}:${this.#port}` : this.#host;
    }

    set host(value: string) {
        if (this.#scheme === 'file') return;

        const str = this.#scheme in SPECIAL_SCHEMES ? stripHostSuffix(String(value)) : String(value);
        if (str === '') return;
        let hostPart: string;
        let portStr = '';
        let hasPortDelimiter = false;

        if (str.startsWith('[')) {
            const endBracket = str.indexOf(']');
            const host = parseSpecialIpv6(str);
            if (endBracket === -1 || host === null || host === '') return;
            hostPart = host;
            hasPortDelimiter = str[endBracket + 1] === ':';
            if (hasPortDelimiter) portStr = str.slice(endBracket + 2);
        } else {
            const colonIndex = str.indexOf(':');
            if (colonIndex === -1) {
                if (this.#scheme in SPECIAL_SCHEMES) {
                    const host = parseSpecialDomain(str);
                    if (host === null) return;
                    hostPart = host;
                } else {
                    hostPart = str.toLowerCase();
                }
            } else {
                const domain = str.slice(0, colonIndex);
                if (this.#scheme in SPECIAL_SCHEMES) {
                    if (domain === '') return;
                    const host = parseSpecialDomain(domain);
                    if (host === null) return;
                    hostPart = host;
                } else {
                    hostPart = domain.toLowerCase();
                }
                hasPortDelimiter = true;
                portStr = str.slice(colonIndex + 1);
            }
        }

        let port = this.#port;
        if (hasPortDelimiter && portStr !== '') {
            const digits = /^(\d+)/.exec(portStr)?.[1];
            if (digits !== undefined) {
                const parsed = parseInt(digits, 10);
                if (parsed <= 65535) {
                    const defaultPort = SPECIAL_SCHEMES[this.#scheme];
                    port = defaultPort === parsed ? '' : String(parsed);
                }
            }
        }
        this.#host = hostPart;
        this.#port = port;
    }

    get hostname(): string {
        return this.#host;
    }

    set hostname(value: string) {
        if (this.#scheme === 'file') return;
        const hostname = this.#scheme in SPECIAL_SCHEMES ? stripHostSuffix(String(value)) : String(value);
        if (hostname === '') return;
        if (this.#scheme in SPECIAL_SCHEMES && hostname.startsWith('[')) {
            const host = parseSpecialIpv6(hostname);
            if (host === null || host === '' || hostname.includes(']:')) return;
            this.#host = host;
        } else if (this.#scheme in SPECIAL_SCHEMES) {
            const host = parseSpecialDomain(hostname);
            if (host === null) return;
            this.#host = host;
        } else {
            this.#host = hostname.toLowerCase();
        }
    }

    get port(): string {
        return this.#port;
    }

    set port(value: string) {
        if (this.#scheme === 'file') return;

        const portStr = String(value);
        if (!portStr) {
            this.#port = '';
            return;
        }

        if (/^\d+$/.test(portStr)) {
            const port = parseInt(portStr, 10);
            if (port <= 65535) {
                const defaultPort = SPECIAL_SCHEMES[this.#scheme];
                this.#port = defaultPort === port ? '' : String(port);
            }
        }
    }

    get pathname(): string {
        // Opaque paths serialize verbatim — no leading '/', no re-encoding.
        if (this.#opaquePath !== null) return this.#opaquePath;

        const encodeSet = this.#scheme in SPECIAL_SCHEMES ? PATH_ENCODE_SET : NON_SPECIAL_PATH_ENCODE_SET;
        return percentEncode('/' + this.#path.join('/'), encodeSet);
    }

    set pathname(value: string) {
        // Spec: the pathname setter is a no-op on an opaque path.
        if (this.#opaquePath !== null) return;

        if (this.#scheme === 'file') {
            this.#path = [];
            this.#parsePath(String(value).replace(/\\/g, '/'), true);
            return;
        }

        this.#path = [];
        this.#parsePath(String(value), this.#scheme in SPECIAL_SCHEMES);
    }

    get search(): string {
        if (this.#query === null || this.#query === '') return '';
        return '?' + percentEncode(this.#query, URL_TEXT_ENCODE_SET);
    }

    set search(value: string) {
        const str = String(value);
        if (!str) {
            this.#query = null;
            this.#hasQuery = false;
            this.#searchParams._replaceFromQuery('');
            return;
        }

        this.#query = str.startsWith('?') ? str.slice(1) : str;
        this.#hasQuery = true;
        this.#searchParams._replaceFromQuery(this.#query);
    }

    get searchParams(): URLSearchParams {
        return this.#searchParams;
    }

    get hash(): string {
        if (!this.#fragment) return '';
        return '#' + percentEncode(this.#fragment, URL_TEXT_ENCODE_SET);
    }

    set hash(value: string) {
        const str = String(value);
        if (!str) {
            this.#fragment = '';
            this.#hasFragment = false;
            return;
        }
        this.#hasFragment = true;
        this.#fragment = percentEncode(
            str.startsWith('#') ? str.slice(1) : str,
            FRAGMENT_ENCODE_SET
        );
    }

    // ==================== Methods ====================

    toString(): string {
        let result = this.#scheme + ':';

        if (this.#host || this.#scheme === 'file' || (this.#scheme in SPECIAL_SCHEMES)) {
            result += '//';
            if (this.#username || this.#password) {
                result += percentEncode(this.#username, USERINFO_ENCODE_SET);
                if (this.#password) {
                    result += ':' + percentEncode(this.#password, USERINFO_ENCODE_SET);
                }
                result += '@';
            }

            result += this.#host;

            if (this.#port) {
                result += ':' + this.#port;
            }
        }

        result += this.pathname;

        if (this.#hasQuery) result += '?' + percentEncode(this.#query ?? '', URL_TEXT_ENCODE_SET);

        if (this.#hasFragment) {
            result += '#' + percentEncode(this.#fragment, URL_TEXT_ENCODE_SET);
        }

        return result;
    }

    toJSON(): string {
        return this.toString();
    }

    static createObjectURL(blob: Blob): string {
        if (!(blob instanceof Blob)) {
            throw new TypeError('URL.createObjectURL requires a Blob');
        }
        const url = new URL(createObjectUrlId()).href;
        registerObjectURL(url, blob);
        return url;
    }

    static revokeObjectURL(url: string): void {
        unregisterObjectURL(url);
    }

    get [Symbol.toStringTag]() {
        return 'URL';
    }

    [denoCustomInspect]() {
        return `URL {
  href: ${JSON.stringify(this.href)},
  origin: ${JSON.stringify(this.origin)},
  protocol: ${JSON.stringify(this.protocol)},
  username: ${JSON.stringify(this.username)},
  password: ${JSON.stringify(this.password)},
  host: ${JSON.stringify(this.host)},
  hostname: ${JSON.stringify(this.hostname)},
  port: ${JSON.stringify(this.port)},
  pathname: ${JSON.stringify(this.pathname)},
  hash: ${JSON.stringify(this.hash)},
  search: ${JSON.stringify(this.search)}
}`;
    }
}

setObjectURLConstructor(URL);
Reflect.set(globalThis, 'URL', URL);
Reflect.set(globalThis, 'URLSearchParams', URLSearchParams);

export {
    URL,
    URLSearchParams,
};
