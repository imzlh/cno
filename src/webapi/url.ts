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
import { formatIpv6, parseIpv4Host } from '../utils/ip';

const textMod = import.meta.use('text');
const utf8Encoder = new textMod.Encoder('utf-8');
const updateSearchParams = Symbol('cno.url.updateSearchParams');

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
const FRAGMENT_ENCODE_SET = /[^\x21-\x7E]|["<>`]/gu;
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
const QUERY_ENCODE_SET = /[^\x21-\x7E]|["#<>]/gu;
const SPECIAL_QUERY_ENCODE_SET = /[^\x21-\x7E]|["#'<>]/gu;
const FORBIDDEN_HOST_CODE_POINT = /[\u0000-\u0020\u007F#%/:<>?@[\\\]^|]/u;
const FORBIDDEN_OPAQUE_HOST_CODE_POINT = /[\u0000\t\n\r #/:<>?@[\\\]^|]/u;

function parseSpecialIpv6(input: string): string | null {
    if (!input.startsWith('[')) return null;
    const end = input.indexOf(']');
    if (end === -1 || (input.length > end + 1 && !input.slice(end + 1).startsWith(':'))) return '';
    const address = formatIpv6(input.slice(1, end));
    return address === null ? '' : `[${address}]`;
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

function parseDomain(input: string, isSpecial: boolean): string | null {
    if (!isSpecial) {
        return FORBIDDEN_OPAQUE_HOST_CODE_POINT.test(input) ? null : percentEncode(input, URL_TEXT_ENCODE_SET);
    }
    const decoded = percentDecode(input);
    if (FORBIDDEN_HOST_CODE_POINT.test(decoded)) return null;

    const result = convertToASCII(decoded);
    if (result.error && /[^\x00-\x7F]/u.test(decoded)) return null;
    const host = result.error ? decoded.toLowerCase() : result.domain;
    if (FORBIDDEN_HOST_CODE_POINT.test(host)) return null;
    return parseIpv4Host(host);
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
            this[updateSearchParams](init.startsWith('?') ? init.slice(1) : init);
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

    [updateSearchParams](query: string, callback?: () => void): void {
        if (callback) this.#updateCallback = callback;
        this.#params.length = 0;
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

    get [Symbol.toStringTag]() {
        return 'URLSearchParams';
    }
}

const SPECIAL_SCHEMES = new Map([
    ['ftp', 21], ['file', -1], ['http', 80], ['https', 443], ['ws', 80], ['wss', 443],
]);

class URL implements globalThis.URL {
    #scheme = '';
    #username = '';
    #password = '';
    #host: string | null = null;
    #port = '';
    #path: string[] = [];
    /**
     * "Cannot-be-a-base" URLs (`data:`, `mailto:`, `blob:` — any non-special
     * scheme not followed by `/`) keep an opaque path: one verbatim string that
     * is never split, normalized, or given a leading `/`.
     */
    #opaquePath: string | null = null;
    #query: string | null = null;
    #fragment: string | null = null;
    #searchParams?: URLSearchParams;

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
        // Strip C0/space at the ends, then all tab/LF/CR; `.trim()` gets both wrong.
        let input = String(url)
            .replace(/^[\u0000- ]+/, '')
            .replace(/[\u0000- ]+$/, '')
            .replace(/[\t\n\r]/g, '');

        // Standard URL parsing
        const baseUrl = base ? (typeof base === 'string' ? new URL(base) : base as URL) : null;

        // Handle special formats (only when there is no base URL)
        if (!baseUrl) {
            if (/^[a-zA-Z]:(?:\/(?!\/)|\\)/.test(input) || /^[a-zA-Z]\|[\/\\]/.test(input)) {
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
            this.#fragment = percentEncode(input.slice(fragmentIndex + 1), FRAGMENT_ENCODE_SET);
            input = input.slice(0, fragmentIndex);
        }

        // Extract query
        const queryIndex = input.indexOf('?');
        const query = queryIndex === -1 ? null : input.slice(queryIndex + 1);
        if (queryIndex !== -1) input = input.slice(0, queryIndex);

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
        const isSpecial = SPECIAL_SCHEMES.has(this.#scheme);
        if (query !== null) this.#setQuery(query);

        // Opaque only when `/` does not follow the scheme: `foo:/a/b` has a list
        // path (`pack:/…` bases depend on this).
        if (!isSpecial && schemeFromInput && !input.startsWith('/')) {
            this.#opaquePath = input;
            return;
        }

        if (!isSpecial && !schemeFromInput && baseUrl !== null && baseUrl.#opaquePath !== null) {
            if (input !== '' || this.#query !== null || this.#fragment === null) {
                throw invalidUrl('Invalid URL');
            }
            // Fragment-only against an opaque base keeps the base path verbatim.
            this.#opaquePath = baseUrl.#opaquePath;
            this.#query = baseUrl.#query;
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
                if (this.#scheme === 'file' && this.#host === 'localhost') {
                    this.#host = '';
                }
            }
        } else if (baseUrl && this.#scheme === baseUrl.#scheme && (!schemeFromInput || isSpecial)) {
            this.#username = baseUrl.#username;
            this.#password = baseUrl.#password;
            this.#host = baseUrl.#host;
            this.#port = baseUrl.#port;
            this.#path = [...baseUrl.#path];
            if (!input) this.#query ??= baseUrl.#query;
            else if (!input.startsWith('/')) this.#shortenPath();
        }

        if (input) this.#parsePath(input, isSpecial);
        else if (isSpecial && !this.#path.length) this.#path.push('');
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
            const domain = colonIndex === -1 ? authority : authority.slice(0, colonIndex);
            if (domain === '' && (colonIndex !== -1 || atIndex !== -1)) {
                throw invalidUrl('Invalid URL: empty host');
            }
            this.#host = domain === '' ? '' : parseDomain(domain, isSpecial);
            if (this.#host === null) throw invalidUrl('Invalid URL: invalid host');
            if (colonIndex !== -1) authority = authority.slice(colonIndex);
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
                const defaultPort = SPECIAL_SCHEMES.get(this.#scheme);
                if (defaultPort !== port) {
                    this.#port = String(port);
                }
            } else if (portStr) {
                throw invalidUrl('Invalid URL: invalid port');
            }
        }
    }

    #shortenPath(): void {
        if (this.#scheme === 'file' && this.#path.length === 1 && isWindowsDriveLetter(this.#path[0])) return;
        this.#path.pop();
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

        const segments = path.split('/');
        for (let i = 0; i < segments.length; i++) {
            const segment = segments[i]!;
            const isLast = i === segments.length - 1;
            const kind = dotSegmentKind(segment);
            if (kind === 2) {
                this.#shortenPath();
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
        const parsed = new URL(value);
        this.#scheme = parsed.#scheme;
        this.#host = parsed.#host;
        this.#port = parsed.#port;
        this.#username = parsed.#username;
        this.#password = parsed.#password;
        this.#path = parsed.#path;
        this.#opaquePath = parsed.#opaquePath;
        this.#query = parsed.#query;
        this.#fragment = parsed.#fragment;
        this.#searchParams?.[updateSearchParams](this.#query ?? '');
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

        if (!SPECIAL_SCHEMES.has(this.#scheme)) {
            return 'null';
        }

        let origin = `${this.#scheme}://${this.#host ?? ''}`;
        if (this.#port) {
            origin += `:${this.#port}`;
        }
        return origin;
    }

    get protocol(): string {
        return this.#scheme + ':';
    }

    set protocol(value: string) {
        const scheme = /^([a-z][a-z\d+.-]*)(?::|$)/i.exec(String(value).replace(/[\t\n\r]/g, ''))?.[1]?.toLowerCase();
        if (!scheme || SPECIAL_SCHEMES.has(scheme) !== SPECIAL_SCHEMES.has(this.#scheme)) return;
        if (scheme === 'file' && (this.#username || this.#password || this.#port)) return;
        if (this.#scheme === 'file' && !this.#host) return;
        this.#scheme = scheme;
        if (this.#port && Number(this.#port) === SPECIAL_SCHEMES.get(scheme)) this.#port = '';
    }

    get username(): string {
        return this.#username;
    }

    set username(value: string) {
        if (this.#scheme === 'file' || this.#opaquePath !== null || !this.#host) return;
        this.#username = percentEncode(String(value), USERINFO_ENCODE_SET);
    }

    get password(): string {
        return this.#password;
    }

    set password(value: string) {
        if (this.#scheme === 'file' || this.#opaquePath !== null || !this.#host) return;
        this.#password = percentEncode(String(value), USERINFO_ENCODE_SET);
    }

    get host(): string {
        if (!this.#host) return '';
        return this.#port ? `${this.#host}:${this.#port}` : this.#host;
    }

    set host(value: string) {
        this.#setHost(value, false);
    }

    get hostname(): string {
        return this.#host ?? '';
    }

    set hostname(value: string) {
        this.#setHost(value, true);
    }

    #setHost(value: string, hostnameOnly: boolean): void {
        if (this.#scheme === 'file' || this.#opaquePath !== null) return;

        const isSpecial = SPECIAL_SCHEMES.has(this.#scheme);
        let str = String(value).replace(/[\t\n\r]/g, '');
        const end = str.search(isSpecial ? /[/?#\\]/ : /[/?#]/);
        if (end !== -1) str = str.slice(0, end);
        if (str === '') {
            if (isSpecial || this.#username || this.#password || this.#port) return;
            this.#host = '';
            return;
        }
        const ipv6 = str.startsWith('[');
        const colon = str.indexOf(':', ipv6 ? str.indexOf(']') + 1 : 0);
        if (colon === 0 || (hostnameOnly && colon !== -1)) return;
        const domain = colon === -1 ? str : str.slice(0, colon);
        const host = ipv6 ? parseSpecialIpv6(domain) : parseDomain(domain, isSpecial);
        if (!host) return;
        this.#host = host;
        if (colon !== -1) {
            const digits = /^\d+/.exec(str.slice(colon + 1))?.[0];
            if (digits) {
                const port = Number(digits);
                if (port <= 65535) this.#port = SPECIAL_SCHEMES.get(this.#scheme) === port ? '' : String(port);
            }
        }
    }

    get port(): string {
        return this.#port;
    }

    set port(value: string) {
        if (this.#scheme === 'file' || this.#opaquePath !== null || !this.#host) return;

        const portStr = String(value);
        if (!portStr) {
            this.#port = '';
            return;
        }

        if (/^\d+$/.test(portStr)) {
            const port = parseInt(portStr, 10);
            if (port <= 65535) {
                const defaultPort = SPECIAL_SCHEMES.get(this.#scheme);
                this.#port = defaultPort === port ? '' : String(port);
            }
        }
    }

    get pathname(): string {
        // Opaque paths serialize verbatim — no leading '/', no re-encoding.
        if (this.#opaquePath !== null) return this.#opaquePath;
        if (!this.#path.length) return '';

        const encodeSet = SPECIAL_SCHEMES.has(this.#scheme) ? PATH_ENCODE_SET : NON_SPECIAL_PATH_ENCODE_SET;
        return percentEncode('/' + this.#path.join('/'), encodeSet);
    }

    set pathname(value: string) {
        // Spec: the pathname setter is a no-op on an opaque path.
        if (this.#opaquePath !== null) return;

        const path = String(value);
        const isSpecial = SPECIAL_SCHEMES.has(this.#scheme);
        this.#path = [];
        if (path || isSpecial || !this.#host) this.#parsePath(path, isSpecial);
    }

    get search(): string {
        return this.#query ? '?' + this.#query : '';
    }

    set search(value: string) {
        const str = String(value);
        const query = str.startsWith('?') ? str.slice(1) : str;
        this.#setQuery(str ? query.replace(/[\t\n\r]/g, '') : null);
    }

    #setQuery(query: string | null): void {
        const encodeSet = SPECIAL_SCHEMES.has(this.#scheme) ? SPECIAL_QUERY_ENCODE_SET : QUERY_ENCODE_SET;
        this.#query = query === null ? null : percentEncode(query, encodeSet);
        this.#searchParams?.[updateSearchParams](this.#query ?? '');
    }

    get searchParams(): URLSearchParams {
        if (!this.#searchParams) {
            const params = new URLSearchParams();
            params[updateSearchParams](this.#query ?? '', () => { this.#query = params.toString() || null; });
            this.#searchParams = params;
        }
        return this.#searchParams;
    }

    get hash(): string {
        return this.#fragment ? '#' + this.#fragment : '';
    }

    set hash(value: string) {
        const str = String(value);
        const fragment = str.startsWith('#') ? str.slice(1) : str;
        this.#fragment = str ? percentEncode(fragment.replace(/[\t\n\r]/g, ''), FRAGMENT_ENCODE_SET) : null;
    }

    // ==================== Methods ====================

    toString(): string {
        let result = this.#scheme + ':';

        if (this.#host !== null || SPECIAL_SCHEMES.has(this.#scheme)) {
            result += '//';
            if (this.#username || this.#password) {
                result += percentEncode(this.#username, USERINFO_ENCODE_SET);
                if (this.#password) {
                    result += ':' + percentEncode(this.#password, USERINFO_ENCODE_SET);
                }
                result += '@';
            }

            result += this.#host ?? '';

            if (this.#port) {
                result += ':' + this.#port;
            }
        } else if (this.#path.length > 1 && this.#path[0] === '') {
            result += '/.';
        }

        result += this.pathname;

        if (this.#query !== null) result += '?' + this.#query;

        if (this.#fragment !== null) result += '#' + this.#fragment;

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
