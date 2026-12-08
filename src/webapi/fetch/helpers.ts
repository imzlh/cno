import { Headers } from "../headers";
import { DOMException } from "../events";
import type { ReadableStream as InternalReadableStream } from "../streams";
import { type FetchConnectionInfo } from "../../utils/network-hooks";
import { getTierLimits } from "../../utils/memory-tier";
import { arrayBufferBackedBytes, sanitizeSurrogates, toOwnedBytes } from "../../utils/bytes";
import type { Request } from "./request";

const { maxPendingBodyBytes, streamHighWaterMark, hookPayloadCap } = getTierLimits();
export { maxPendingBodyBytes, streamHighWaterMark, hookPayloadCap };

export const curlMod = import.meta.use("curl");
export const asyncfs = import.meta.use("asyncfs");
export const os = import.meta.use("os");
export const engine = import.meta.use("engine");
const algorithm = import.meta.use("algorithm");
export const { Decoder } = import.meta.use("text");

// Whole-buffer decode is stateless; shared to avoid a native allocation per call.
export const utf8Decoder = new Decoder();

type Uint8Array = globalThis.Uint8Array<ArrayBuffer>;
type BodyIterable = Iterable<unknown> | AsyncIterable<unknown>;

/** Internal capability used by fetch to disturb buffered Request bodies. */
export const markRequestBodyUsed = Symbol('markRequestBodyUsed');

// Pre-compiled: these run per request.
export const HTTP_LINE_RE = /^HTTP\//i;
export const TIMEOUT_ERR_RE = /\b(timed?\s*out|timeout)\b/i;
export const BOUNDARY_RE = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s"]+))/i;
export const CHARSET_RE = /charset\s*=\s*["']?([^\s;'"]+)/i;
export const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

export function abortCurlQuietly(curl: CModuleCURL.CURL): void {
    try {
        curl.abort();
    } catch {
        // Cancellation is best-effort after the request has been stopped.
    }
}

// curl.getInfo() returns C module wrapper objects; structured clone (pipe) cannot
// serialize them — they become [object Object] or fail silently. Coerce every
// value to a JS primitive at the boundary.
function curlNum(curl: CModuleCURL.CURL, flag: number): number | undefined {
    const v = curl.getInfo(flag);
    return v != null ? Number(v) : undefined;
}
function curlStr(curl: CModuleCURL.CURL, flag: number): string | undefined {
    const v = curl.getInfo(flag);
    return v != null ? String(v) : undefined;
}

export interface CurlDebugTrace {
    requestHeadersText?: string;
    responseHeadersText?: string;
    debugStart?: number;
    headerOutStart?: number;
    dataOutStart?: number;
    headerInStart?: number;
    dataInStart?: number;
}

export function attachCurlDebugTrace(curl: CModuleCURL.CURL): CurlDebugTrace {
    const trace: CurlDebugTrace = {};
    curl.onDebug((type, data) => {
        const now = Date.now() / 1000;
        if (trace.debugStart == null) trace.debugStart = now;
        if (type === curlMod.CURLINFO_HEADER_OUT) {
            if (trace.headerOutStart == null) trace.headerOutStart = now;
            // Only decode if request header text is actually needed.
            if (trace.requestHeadersText == null) {
                trace.requestHeadersText = engine.decodeString(new Uint8Array(data));
            }
        } else if (type === curlMod.CURLINFO_HEADER_IN) {
            if (trace.headerInStart == null) trace.headerInStart = now;
            const text = engine.decodeString(new Uint8Array(data));
            trace.responseHeadersText = HTTP_LINE_RE.test(text) ? text : (trace.responseHeadersText ?? '') + text;
        } else if (type === curlMod.CURLINFO_DATA_OUT) {
            if (trace.dataOutStart == null) trace.dataOutStart = now;
        } else if (type === curlMod.CURLINFO_DATA_IN) {
            if (trace.dataInStart == null) trace.dataInStart = now;
        }
    });
    return trace;
}

export function buildConnectionInfo(curl: CModuleCURL.CURL, reqStartTime: number, trace?: CurlDebugTrace): FetchConnectionInfo | undefined {
    try {
        const info = curl.getInfo();
        // Force C-wrapper values to JS primitives.
        const httpVersion   = Number(info.httpVersion  ?? 0);
        const totalTime     = Number(info.totalTime    ?? 0);
        const downloadSize  = Number(info.downloadSize ?? 0);

        // curl timing values are durations (seconds from request start).
        const dnsDur    = curlNum(curl, curlMod.CURLINFO_NAMELOOKUP_TIME);
        const connDur   = curlNum(curl, curlMod.CURLINFO_CONNECT_TIME);
        const sslDur    = curlNum(curl, curlMod.CURLINFO_APPCONNECT_TIME);
        const sendDur   = curlNum(curl, curlMod.CURLINFO_PRETRANSFER_TIME);
        const ttfbDur   = curlNum(curl, curlMod.CURLINFO_STARTTRANSFER_TIME);
        const totalDur  = curlNum(curl, curlMod.CURLINFO_TOTAL_TIME);
        const sizeDL    = curlNum(curl, curlMod.CURLINFO_SIZE_DOWNLOAD_T);
        const numConn   = curlNum(curl, curlMod.CURLINFO_NUM_CONNECTS);
        const sslVerify = curlNum(curl, curlMod.CURLINFO_SSL_VERIFYRESULT);
        const cType     = curlStr(curl, curlMod.CURLINFO_CONTENT_TYPE);
        const hdrSize   = curlNum(curl, curlMod.CURLINFO_HEADER_SIZE);
        const redirCnt  = curlNum(curl, curlMod.CURLINFO_REDIRECT_COUNT);
        const redirUrl  = curlStr(curl, curlMod.CURLINFO_REDIRECT_URL);
        return {
            remoteIPAddress: curlStr(curl, curlMod.CURLINFO_PRIMARY_IP),
            remotePort:      curlNum(curl, curlMod.CURLINFO_PRIMARY_PORT),
            httpVersion,
            totalTime,
            downloadSize,
            timing: {
                dnsEnd:    dnsDur  != null ? reqStartTime + dnsDur  : undefined,
                connectEnd: connDur != null ? reqStartTime + connDur : undefined,
                sslEnd:    sslDur  != null ? reqStartTime + sslDur  : undefined,
                sendEnd:   sendDur != null ? reqStartTime + sendDur : undefined,
                receiveHeadersStart: ttfbDur != null ? reqStartTime + ttfbDur : undefined,
                dnsDuration:   dnsDur  ?? undefined,
                connectDuration: connDur ?? undefined,
                sslDuration:   sslDur  ?? undefined,
                sendDuration:  sendDur ?? undefined,
                receiveHeadersDuration: ttfbDur ?? undefined,
                totalTime:     totalDur ?? undefined,
                sizeDownload:  sizeDL   ?? undefined,
                numConnects:   numConn  ?? undefined,
                sslVerifyResult: sslVerify ?? undefined,
                contentType:   cType    ?? undefined,
                headerSize:    hdrSize  ?? undefined,
                redirectCount: redirCnt ?? undefined,
                redirectUrl:   redirUrl ?? undefined,
                requestHeadersText: trace?.requestHeadersText,
                responseHeadersText: trace?.responseHeadersText,
                debugStart: trace?.debugStart,
                headerOutStart: trace?.headerOutStart,
                dataOutStart: trace?.dataOutStart,
                headerInStart: trace?.headerInStart,
                dataInStart: trace?.dataInStart,
            },
        };
    } catch {
        return undefined;
    }
}

// ---------------------------------------------------------------------------
// Connection pool
// ---------------------------------------------------------------------------

let curlPool: CModuleCURL.ConnPool | null = null;

export function createCurlPool(): CModuleCURL.ConnPool {
    return new curlMod.ConnPool({
        maxConnections: 64,
        maxConnectionsPerHost: 8,
        pipelining: true,
    });
}

export function getCurlPool(): CModuleCURL.ConnPool {
    return curlPool ??= createCurlPool();
}

export function closeCurlPool(): void {
    const pool = curlPool;
    curlPool = null;
    pool?.close();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function abortError(signal?: AbortSignal): unknown {
    if (signal) {
        const reason = signal.reason;
        if (reason !== undefined) return reason;
    }
    return new DOMException('The operation was aborted', 'AbortError');
}

export function timeoutError(): DOMException {
    return new DOMException('The operation timed out', 'TimeoutError');
}

export function compressionAcceptEncoding(headers: Headers): string | undefined {
    const value = headers.get('accept-encoding');
    if (!value) return undefined;
    const trimmed = value.trim();
    // Only honour explicit "identity" (caller wants no compression).
    return trimmed === 'identity' ? 'identity' : undefined;
}

export function isCurlTimeoutError(err: unknown): boolean {
    const record = (typeof err === 'object' || typeof err === 'function') && err !== null ? err : undefined;
    const code = record ? Reflect.get(record, 'code') : undefined;
    const message = record ? Reflect.get(record, 'message') : undefined;
    return code === 28 || TIMEOUT_ERR_RE.test(String(message ?? err));
}

export function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortError(signal);
}


export function mergeChunks(chunks: Uint8Array[]): Uint8Array {
    if (chunks.length === 0) return new Uint8Array(0);
    const first = chunks[0];
    if (chunks.length === 1 && first !== undefined) return first;
    // bytesConcat's output is freshly allocated; view it without the extra copy.
    return arrayBufferBackedBytes(algorithm.bytesConcat(chunks));
}

export function headerPairsToHeaders(pairs: Array<[string, string]>): Headers {
    const h = new Headers();
    for (const [k, v] of pairs) h.append(k, v);
    return h;
}

/**
 * Parse raw HTTP headers into pairs. Single-pass with pre-compiled regex.
 */
export function parseHeaders(raw: string): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    let last: [string, string] | null = null;
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line === undefined) continue;
        if (!line) continue;
        if (HTTP_LINE_RE.test(line)) { out.length = 0; last = null; continue; }
        const ch = line.charCodeAt(0);
        // continuation line (starts with space or tab)
        if ((ch === 0x20 || ch === 0x09) && last) { last[1] += " " + line.trim(); continue; }
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const header: [string, string] = [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
        out.push(header); last = header;
    }
    return out;
}

export function responseBodyToBytes(body?: string | ArrayBuffer): Uint8Array {
    if (!body) return new Uint8Array(0);
    if (typeof body === "string") return engine.encodeString(body);
    return new Uint8Array(body);
}

export function isReadableStreamLike(body: unknown): body is ReadableStream<Uint8Array> {
    return !!body && typeof body === 'object' && typeof Reflect.get(body, 'getReader') === 'function';
}

type BodyStream = ReadableStream<Uint8Array>;

export function isBodyStreamDisturbed(stream: BodyStream | null): boolean {
    return !!(stream as InternalReadableStream<Uint8Array> | null)?._controller?._disturbed;
}

export function assertBodyStreamUsable(stream: BodyStream | null): void {
    if (stream && (stream.locked || isBodyStreamDisturbed(stream))) {
        throw new TypeError('Body stream is locked or has already been read');
    }
}

export function markBodyStreamDisturbed(stream: BodyStream): void {
    (stream as InternalReadableStream<Uint8Array>)._controller?._markDisturbed();
}

function bytesWithArrayBuffer(body: globalThis.Uint8Array<ArrayBufferLike>): Uint8Array {
    return body.buffer instanceof ArrayBuffer
        ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
        : toOwnedBytes(body);
}

function isAsyncIterable(body: BodyIterable): body is AsyncIterable<unknown> {
    return typeof Reflect.get(body, Symbol.asyncIterator) === 'function';
}

function isIterable(body: BodyIterable): body is Iterable<unknown> {
    return typeof Reflect.get(body, Symbol.iterator) === 'function';
}

function blobFilename(value: Blob): string {
    const name = Reflect.get(value, 'name');
    return typeof name === 'string' && name.length > 0 ? name : 'blob';
}

export function isBodyIterable(body: unknown): body is BodyIterable {
    if (!body || typeof body !== 'object') return false;
    if (body instanceof String) return false;
    if (body instanceof URLSearchParams) return false;
    if (body instanceof Blob) return false;
    if (body instanceof FormData) return false;
    if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) return false;
    return typeof Reflect.get(body, Symbol.asyncIterator) === 'function'
        || typeof Reflect.get(body, Symbol.iterator) === 'function';
}

export function bodyContentType(body: unknown): string | undefined {
    if (body === null || body === undefined) return undefined;
    if (body instanceof URLSearchParams) return 'application/x-www-form-urlencoded;charset=UTF-8';
    if (body instanceof Blob) return body.type || undefined;
    if (body instanceof FormData || isReadableStreamLike(body) || isBodyIterable(body)) return undefined;
    if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) return undefined;
    return 'text/plain;charset=UTF-8';
}

export function serializeBody(body: unknown): Uint8Array | null {
    if (body === null || body === undefined) return null;
    if (isReadableStreamLike(body)) return null;
    if (body instanceof Uint8Array) return bytesWithArrayBuffer(body);
    if (ArrayBuffer.isView(body)) return toOwnedBytes(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    // Bodies are UTF-8 encoded per spec: lone surrogates become U+FFFD, not WTF-8.
    if (typeof body === 'string') return engine.encodeString(sanitizeSurrogates(body));
    if (body instanceof String) return engine.encodeString(sanitizeSurrogates(String(body)));
    if (body instanceof URLSearchParams) return engine.encodeString(body.toString());
    if (body instanceof Blob) return null; // async, handled separately
    if (body instanceof FormData) return null; // async, handled separately
    if (isBodyIterable(body)) return null;
    return engine.encodeString(sanitizeSurrogates(String(body)));
}

function serializeBodyChunk(chunk: unknown): Uint8Array {
    const data = serializeBody(chunk);
    if (data === null) throw new TypeError('Body iterable chunks must be serializable body parts');
    return data;
}

export function iterableBodyToStream(body: BodyIterable): ReadableStream<Uint8Array> {
    const iterator = isAsyncIterable(body)
        ? body[Symbol.asyncIterator]()
        : isIterable(body)
            ? body[Symbol.iterator]()
            : undefined;
    if (!iterator) throw new TypeError('Body iterable chunks must be iterable');
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            const next = await iterator.next();
            if (next.done) {
                controller.close();
                return;
            }
            controller.enqueue(serializeBodyChunk(next.value));
        },
        async cancel() {
            await iterator.return?.();
        },
    });
}

export function bodyToStream(
    body: unknown,
    options: { buffered?: Uint8Array | null; formDataBoundary?: string; stringifyFallback?: boolean; lazyBlob?: boolean } = {},
): ReadableStream<Uint8Array> {
    if (isReadableStreamLike(body)) {
        assertBodyStreamUsable(body);
        return body;
    }
    const data = options.buffered ?? serializeBody(body);
    if (data !== null) {
        return new ReadableStream({
            start(controller: ReadableStreamDefaultController<Uint8Array>) {
                controller.enqueue(data);
                controller.close();
            },
        });
    }
    if (body instanceof Blob) {
        const read = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
            controller.enqueue(new Uint8Array(await body.arrayBuffer()));
            controller.close();
        };
        return new ReadableStream(options.lazyBlob ? { pull: read } : { start: read });
    }
    if (body instanceof FormData) {
        return new ReadableStream({
            start: async (controller: ReadableStreamDefaultController<Uint8Array>) => {
                controller.enqueue(await serializeFormData(body, options.formDataBoundary));
                controller.close();
            },
        });
    }
    if (isBodyIterable(body)) return iterableBodyToStream(body);
    return new ReadableStream({
        start(controller: ReadableStreamDefaultController<Uint8Array>) {
            if (options.stringifyFallback) controller.enqueue(engine.encodeString(String(body)));
            controller.close();
        },
    });
}

export function isNullBodyStatus(status: number): boolean {
    return NULL_BODY_STATUS.has(status);
}

function createMultipartBoundary(): string {
    return '----CNOFormBoundary' + Math.random().toString(36).slice(2);
}

export function ensureFormDataContentType(headers: Headers): string {
    const existing = headers.get('content-type');
    const boundaryMatch = existing ? BOUNDARY_RE.exec(existing) : null;
    const existingBoundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
    if (existingBoundary) return existingBoundary;
    const boundary = createMultipartBoundary();
    if (!existing || /^multipart\/form-data\s*(?:;.*)?$/i.test(existing)) {
        headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    }
    return boundary;
}

/** Cap hook payloads so debug observers never copy an unbounded request body. */
export function truncateHookPostData(
    body?: globalThis.Uint8Array<ArrayBufferLike> | null,
): Uint8Array | null | undefined {
    if (!body) return body;
    if (body.byteLength > hookPayloadCap) return new Uint8Array(body.subarray(0, hookPayloadCap));
    return body as Uint8Array;
}

export function toCurlBody(body: globalThis.Uint8Array<ArrayBufferLike>): Uint8Array | ArrayBuffer {
    return body.buffer instanceof ArrayBuffer && body.byteOffset === 0 && body.byteLength === body.buffer.byteLength
        ? body.buffer
        : toOwnedBytes(body);
}

export async function readStreamBody(
    stream: ReadableStream<Uint8Array>,
    { signal, bodyKind }: { signal?: AbortSignal; bodyKind?: 'Request' | 'Response' } = {},
): Promise<Uint8Array> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    const onAbort = () => {
        // Cancel wakes a pending read even if the producer's cleanup never settles.
        void reader.cancel(abortError(signal)).catch(() => {});
    };
    try {
        signal?.addEventListener('abort', onAbort, { once: true });
        while (true) {
            throwIfAborted(signal);
            const { done, value } = await reader.read();
            throwIfAborted(signal);
            if (done) break;
            if (bodyKind && !(value instanceof Uint8Array)) {
                throw new TypeError(`${bodyKind} body stream chunks must be Uint8Array values`);
            }
            chunks.push(value);
        }
    } finally {
        signal?.removeEventListener('abort', onAbort);
        reader.releaseLock();
    }
    return mergeChunks(chunks);
}

export async function prepareRequestBody(request: Request): Promise<Uint8Array | null> {
    const buffered = request.getBufferedBody();
    if (buffered) {
        request[markRequestBodyUsed]();
        return buffered;
    }
    if (!request.body) return null;
    request[markRequestBodyUsed]();
    return await readStreamBody(request.body, { signal: request.signal });
}

// ---------------------------------------------------------------------------
// FormData serialization
// ---------------------------------------------------------------------------

function escapeMultipartParameter(value: string, normalizeLineFeeds: boolean): string {
    let escaped = sanitizeSurrogates(value);
    if (normalizeLineFeeds) escaped = escaped.replace(/\r\n|\r|\n/g, '\r\n');
    /* Fetch's multipart serializer percent-encodes the three bytes that can
     * terminate or escape a quoted Content-Disposition parameter. Leaving them
     * literal permits a filename/key to inject arbitrary part headers. */
    return escaped
        .replace(/\r/g, '%0D')
        .replace(/\n/g, '%0A')
        .replace(/"/g, '%22');
}

export async function serializeFormData(fd: FormData, boundary: string = createMultipartBoundary()): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    const entries: Array<[string, FormDataEntryValue]> = [];
    fd.forEach((value, key) => { entries.push([key, value]); });
    for (const [key, value] of entries) {
        const escapedName = escapeMultipartParameter(key, true);
        let header = `--${boundary}\r\nContent-Disposition: form-data; name="${escapedName}"`;
        if (value instanceof Blob) {
            const filename = escapeMultipartParameter(blobFilename(value), false);
            header += `; filename="${filename}"\r\nContent-Type: ${value.type || 'application/octet-stream'}`;
        }
        header += '\r\n\r\n';
        parts.push(engine.encodeString(sanitizeSurrogates(header)));
        if (value instanceof Blob) {
            parts.push(new Uint8Array(await value.arrayBuffer()));
        } else {
            parts.push(engine.encodeString(sanitizeSurrogates(value)));
        }
        parts.push(engine.encodeString('\r\n'));
    }
    parts.push(engine.encodeString(`--${boundary}--\r\n`));
    return mergeChunks(parts);
}

export function parseFormData(body: Uint8Array, contentType: string): FormData {
    if (contentType.includes('multipart/form-data')) {
        const boundaryMatch = BOUNDARY_RE.exec(contentType);
        const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
        if (!boundary) throw new TypeError('Missing multipart boundary');
        return parseMultipart(body, boundary);
    }
    if (contentType.includes('application/x-www-form-urlencoded')) return parseUrlEncoded(body);
    throw new TypeError(`Unsupported content type for formData(): ${contentType}`);
}

export function parseUrlEncoded(body: Uint8Array): FormData {
    const str = utf8Decoder.decode(body);
    const params = new URLSearchParams(str);
    const fd = new FormData();
    for (const [key, value] of params) fd.append(key, value);
    return fd;
}

// Pre-built to avoid a per-call allocation.
const CRLF2 = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]);

export function parseMultipart(body: Uint8Array, boundary: string): FormData {
    const fd = new FormData();
    const delimiter = engine.encodeString(`\r\n--${boundary}`);
    const firstBnd = engine.encodeString(`--${boundary}`);
    let pos = 0;

    pos = algorithm.bytesIndexOf(body, firstBnd, 0);
    if (pos < 0) return fd;
    pos += firstBnd.length;

    while (pos < body.length) {
        if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2;
        if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break;

        const hdrEnd = algorithm.bytesIndexOf(body, CRLF2, pos);
        if (hdrEnd < 0) break;
        const hdrStr = utf8Decoder.decode(body.subarray(pos, hdrEnd));
        pos = hdrEnd + 4;

        const nameMatch = hdrStr.match(/name="([^"]+)"/);
        const filenameMatch = hdrStr.match(/filename="([^"]+)"/);
        const ctMatch = hdrStr.match(/Content-Type:\s*(.+)/i);
        const name = nameMatch?.[1] ?? '';

        const nextBnd = algorithm.bytesIndexOf(body, delimiter, pos);
        if (nextBnd < 0) break;
        const partBody = body.subarray(pos, nextBnd);
        pos = nextBnd + delimiter.length;

        if (filenameMatch) {
            const ct = ctMatch?.[1]?.trim() || 'application/octet-stream';
            const blob = new Blob([partBody], { type: ct });
            // Blob polyfill has no `name`.
            Object.defineProperty(blob, 'name', { value: filenameMatch[1] });
            fd.append(name, blob, filenameMatch[1]);
        } else {
            // Field values are UTF-8 decoded per spec, so malformed bytes become U+FFFD.
            fd.append(name, utf8Decoder.decode(partBody));
        }
    }
    return fd;
}
