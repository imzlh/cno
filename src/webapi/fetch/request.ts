import { Headers } from "../headers";
import { type NetworkCallFrame } from "../../utils/network-hooks";
import { bytesToArrayBuffer } from "../../utils/bytes";
import { assertBodyStreamUsable, bodyContentType, bodyToStream, ensureFormDataContentType, isBodyIterable, isBodyStreamDisturbed, isReadableStreamLike, markBodyStreamDisturbed, markRequestBodyUsed, parseFormData, readStreamBody, serializeBody, utf8Decoder } from "./helpers";
import { HttpClient } from "./http-client";

type Uint8Array = globalThis.Uint8Array<ArrayBuffer>;
type RequestBodySource = BodyInit | ReadableStream<Uint8Array> | Uint8Array | null;

const METHOD_SEPARATORS = '()<>@,;:\\"/[]?={}';
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);
const NORMALIZED_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT']);
const requestState = Symbol('cno.request.state');

interface RequestState {
    url: string;
    method: string;
    headers: Headers;
    body: ReadableStream<Uint8Array> | null;
    bodyUsed: boolean;
    cache: RequestCache;
    credentials: RequestCredentials;
    integrity: string;
    keepalive: boolean;
    mode: RequestMode;
    redirect: RequestRedirect;
    referrer: string;
    referrerPolicy: ReferrerPolicy;
    signal: AbortSignal;
    client?: HttpClient;
    bodySource: RequestBodySource;
    replayableBody: boolean;
    bodyBuffer: Uint8Array | null;
    initiatorCallFrames?: NetworkCallFrame[];
    formDataBoundary?: string;
}

function isMethodTokenCode(code: number): boolean {
    return code > 0x20 && code < 0x7f && METHOD_SEPARATORS.indexOf(String.fromCharCode(code)) === -1;
}

export function normalizeRequestMethod(value: unknown): string {
    const method = String(value);
    if (method.length === 0) throw new TypeError(`'${method}' is not a valid HTTP method`);
    for (let i = 0; i < method.length; i++) {
        if (!isMethodTokenCode(method.charCodeAt(i))) {
            throw new TypeError(`'${method}' is not a valid HTTP method`);
        }
    }

    const upper = method.toUpperCase();
    if (FORBIDDEN_METHODS.has(upper)) throw new TypeError(`'${method}' HTTP method is unsupported.`);
    return NORMALIZED_METHODS.has(upper) ? upper : method;
}

function requestInitMethod(init: RequestInit | undefined, fallback: string): string {
    return init && 'method' in init && init.method !== undefined
        ? normalizeRequestMethod(init.method)
        : fallback;
}

function followSignal(source: AbortSignal | null | undefined): AbortSignal {
    return source ? AbortSignal.any([source]) : new AbortController().signal;
}

function transferBody(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const reader = stream.getReader();
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const { done, value } = await reader.read();
                if (!done) return controller.enqueue(value);
                controller.close();
            } catch (error) {
                controller.error(error);
            }
            reader.releaseLock();
        },
        cancel(reason) {
            const pending = reader.cancel(reason);
            reader.releaseLock();
            return pending;
        },
    }, { highWaterMark: 0 });
}

/**
 * The scheme is required explicitly: the URL polyfill maps bare paths to `file:`.
 */
function parseRequestUrl(value: string): string {
    if (!/^[A-Za-z][A-Za-z\d+.-]*:/.test(value)) throw new TypeError(`Failed to parse URL from ${value}`);
    try {
        return new URL(value).href;
    } catch {
        throw new TypeError(`Failed to parse URL from ${value}`);
    }
}

export class Request implements globalThis.Request {
    declare [requestState]: RequestState;

    get url(): string { return this[requestState].url; }
    get method(): string { return this[requestState].method; }
    get headers(): Headers { return this[requestState].headers; }
    get body(): ReadableStream<Uint8Array> | null { return this[requestState].body; }
    get bodyUsed(): boolean {
        const state = this[requestState];
        return state.bodyUsed || isBodyStreamDisturbed(state.body);
    }
    get cache(): RequestCache { return this[requestState].cache; }
    get credentials(): RequestCredentials { return this[requestState].credentials; }
    get destination(): RequestDestination { return '' as RequestDestination; }
    get integrity(): string { return this[requestState].integrity; }
    get keepalive(): boolean { return this[requestState].keepalive; }
    get mode(): RequestMode { return this[requestState].mode; }
    get redirect(): RequestRedirect { return this[requestState].redirect; }
    get referrer(): string { return this[requestState].referrer; }
    get referrerPolicy(): ReferrerPolicy { return this[requestState].referrerPolicy; }
    get signal(): AbortSignal { return this[requestState].signal; }
    get isHistoryNavigation(): boolean { return false; }
    get isReloadNavigation(): boolean { return false; }
    get duplex(): 'half' { return 'half'; }

    constructor(input: URL | string | Request, init?: RequestInit) {
        const base = input instanceof Request ? input : undefined;
        const client = (init as RequestInit & { client?: unknown } | undefined)?.client;
        if (client != null && !HttpClient.isHttpClient(client)) {
            throw new TypeError("Failed to construct 'Request': Argument 2 `client` must be a Deno.HttpClient");
        }
        const body = init?.body;
        const duplex = (init as (RequestInit & { duplex?: unknown }) | undefined)?.duplex;
        if (duplex !== undefined && duplex !== 'half') {
            throw new TypeError(`${String(duplex)} is not an accepted duplex value; expected "half"`);
        }
        if (duplex === undefined && !isReadableStreamLike(body) && isBodyIterable(body)) {
            throw new TypeError('RequestInit: duplex option is required when sending a body.');
        }
        const state: RequestState = {
            url: '',
            method: 'GET',
            headers: new Headers(),
            body: null,
            bodyUsed: false,
            cache: 'default',
            credentials: 'same-origin',
            integrity: '',
            keepalive: false,
            mode: 'cors',
            redirect: 'follow',
            referrer: 'about:client',
            referrerPolicy: '',
            signal: new AbortController().signal,
            client: client === undefined ? base?.[requestState].client : client ?? undefined,
            bodySource: body ?? null,
            replayableBody: body instanceof Blob || body instanceof FormData,
            bodyBuffer: null,
        };
        Object.defineProperty(this, requestState, { value: state });
        if (input instanceof Request) {
            state.url = input.url;
            state.method = requestInitMethod(init, input.method);
            const headers = init?.headers;
            // init.headers fully replaces input.headers per spec
            state.headers = headers !== undefined ? new Headers(headers) : new Headers(input.headers);
        } else {
            state.url = input instanceof URL ? input.href : parseRequestUrl(String(input));
            state.method = requestInitMethod(init, 'GET');
            state.headers = new Headers(init?.headers);
        }
        state.cache = init?.cache || base?.cache || 'default';
        state.credentials = init?.credentials || base?.credentials || 'same-origin';
        state.integrity = init?.integrity || base?.integrity || '';
        state.keepalive = init?.keepalive ?? base?.keepalive ?? false;
        state.mode = init?.mode || base?.mode || 'cors';
        state.redirect = init?.redirect || base?.redirect || 'follow';
        state.referrer = init?.referrer || base?.referrer || 'about:client';
        state.referrerPolicy = init?.referrerPolicy || base?.referrerPolicy || '';
        state.signal = followSignal(init?.signal ?? base?.signal);
        const inherited = body == null ? base?.[requestState] : undefined;
        if ((state.method === 'GET' || state.method === 'HEAD') && (body != null || inherited?.body)) {
            throw new TypeError(`Request with ${state.method} method cannot have body`);
        }
        if (base && inherited?.body) {
            if (base.bodyUsed) throw new TypeError('Cannot construct a Request with a Request object that has already been used.');
            base[markRequestBodyUsed]();
            state.replayableBody = inherited.replayableBody || inherited.bodyBuffer !== null;
            state.bodySource = state.body = transferBody(inherited.body);
            return;
        }
        const inferredType = bodyContentType(state.bodySource);
        if (inferredType && !state.headers.has('content-type')) state.headers.set('content-type', inferredType);
        state.bodyBuffer = serializeBody(state.bodySource);
        if (state.bodySource instanceof FormData) {
            state.formDataBoundary = ensureFormDataContentType(state.headers);
        }
        state.body = state.bodySource !== null ? this.createBodyStream() : null;
    }

    private createBodyStream(): ReadableStream<Uint8Array> {
        const state = this[requestState];
        return bodyToStream(state.bodySource, {
            buffered: state.bodyBuffer,
            formDataBoundary: state.formDataBoundary,
            lazyBlob: true,
        });
    }

    clone(): Request {
        const state = this[requestState];
        if (state.bodyUsed) throw new TypeError('Already read');
        assertBodyStreamUsable(state.body);
        let clonedBody: RequestBodySource = state.bodyBuffer ?? state.bodySource;
        if (state.body && !state.bodyBuffer) {
            // Clone pulls must only mark their own branch as used.
            const [original, clone] = state.body.tee();
            state.body = original;
            state.bodySource = original;
            clonedBody = clone;
        }
        const cloned = new Request(this.url, {
            method: this.method,
            headers: this.headers,
            body: clonedBody,
            cache: this.cache,
            credentials: this.credentials,
            integrity: this.integrity,
            keepalive: this.keepalive,
            mode: this.mode,
            redirect: this.redirect,
            referrer: this.referrer,
            referrerPolicy: this.referrerPolicy,
            signal: this.signal,
        });
        cloned[requestState].replayableBody = state.replayableBody;
        cloned[requestState].client = state.client;
        cloned[requestState].initiatorCallFrames = state.initiatorCallFrames;
        return cloned;
    }

    setInitiatorCallFrames(callFrames: NetworkCallFrame[] | undefined): void {
        this[requestState].initiatorCallFrames = callFrames;
    }

    getInitiatorCallFrames(): NetworkCallFrame[] | undefined {
        return this[requestState].initiatorCallFrames;
    }

    getBufferedBody(): Uint8Array | null {
        return this[requestState].bodyBuffer;
    }

    async getBodyBuffer(): Promise<Uint8Array | null> {
        const state = this[requestState];
        this[markRequestBodyUsed]();
        if (state.bodyBuffer) return state.bodyBuffer;
        if (!state.body) return null;
        state.bodyBuffer = await readStreamBody(state.body, { bodyKind: 'Request' });
        return state.bodyBuffer;
    }

    async arrayBuffer(): Promise<ArrayBuffer> {
        return bytesToArrayBuffer((await this.getBodyBuffer()) ?? new Uint8Array(0));
    }

    async bytes(): Promise<Uint8Array> {
        return (await this.getBodyBuffer()) ?? new Uint8Array(0);
    }
    async blob(): Promise<Blob> { return new Blob([await this.arrayBuffer()], { type: this.headers.get('content-type') || '' }); }
    async formData(): Promise<FormData> {
        const state = this[requestState];
        if (state.bodySource instanceof FormData) {
            this[markRequestBodyUsed]();
            return state.bodySource;
        }
        const buf = await this.getBodyBuffer();
        if (!buf) throw new TypeError('Request body is empty');
        return parseFormData(buf, this.headers.get('content-type') ?? '');
    }
    async text(): Promise<string> { return utf8Decoder.decode(new Uint8Array(await this.arrayBuffer())); }
    async json<T = unknown>(): Promise<T> { return JSON.parse(await this.text()); }

    /** Consuming an already-buffered upload still disturbs the Request even
     * though fetch does not need to read its public stream. */
    [markRequestBodyUsed](): void {
        const state = this[requestState];
        if (state.bodyUsed) throw new TypeError('Already read');
        assertBodyStreamUsable(state.body);
        if (state.body) {
            markBodyStreamDisturbed(state.body);
            state.bodyUsed = true;
        }
    }

    get [Symbol.toStringTag](): string { return 'Request'; }
}

export function getRequestClient(request: Request): HttpClient | undefined {
    return request[requestState].client;
}

export function getRequestUploadStream(request: Request): ReadableStream<Uint8Array> | null {
    const { body, bodyBuffer, replayableBody } = request[requestState];
    if (!body || bodyBuffer || replayableBody) return null;
    return body;
}
