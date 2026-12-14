import { Readable, Writable } from '../stream';
import { createWriteAfterEndError } from '../stream/_shared';
import type { EventEmitter } from '../events';
import { Socket, Server as NetServer, AddressInfo, type HttpOwnedTransport } from '../net';
import { refreshSocketTimeout } from '../net/socket';
import { normalizeTcpHost } from '../net/_shared';
import { closeQuietly } from '../_internal/close';
import { deferTick } from '../_internal/defer-tick';
import { validateAbortSignal, validateNumber } from '../util/dgram-validate';
import { withCode } from '../_internal/errors';
import type { H1ServerConnection } from '@cnojs/http/h1';
import type { HttpRequest, HttpResponse, Server as HttpServer } from '@cnojs/http/server';
import {
    buildNodeServerUrl,
    captureNodeNetworkCallFrames,
    getNodeServeHook,
    headerEntriesToRecord,
    nextNodeRequestId,
    nodeTs,
    toUint8Array,
} from '../_internal/network-debug';
import { isTransportDisconnectError, normalizeErrnoError } from '../_internal/errno';
import { arrayBufferBackedBytes, viewToUint8Array } from '../_internal/buffer';
import {
    createHeadersSentError,
    encoderForEncoding,
    ServerResponseAdapter,
    type ResponseAdapterServeHook,
} from '../_internal/server-response-adapter';
import { dispatchServerRequest } from '../_internal/server-request-runtime';
import {
    appendIncomingHeader,
    pumpIncomingRequestBody,
} from '../_internal/server-request-stream';
import { emitNodeServerUpgrade } from '../_internal/server-upgrade';
import {
    onNetServerSocket,
    onServerRequestStart,
    onServerResponseCreated,
    onServerResponseFinish,
} from '../diagnostics_channel/builtins';
import type { OutgoingHttpHeader, OutgoingHttpHeaders, IncomingMessage, OutgoingMessage, ServerResponse, ListenOptions, Server, RequestListener, MessageSocket } from './types';
import type { IOpaque } from '../_internal/inject';
import { flattenPrototype } from '../_internal/prototype';
import { STATUS_CODES } from './constants';
export type { IncomingHttpHeaders, OutgoingHttpHeader, OutgoingHttpHeaders, IncomingMessage, OutgoingMessage, ServerResponse, ListenOptions, Server, RequestListener } from './types';

const engine = import.meta.use('engine');
const { createServer: createHttpServer } = (import.meta.use('evbus')?.get('cno.node', 'httpInternals') ?? {}) as IOpaque;

type Uint8Array = globalThis.Uint8Array<ArrayBuffer>;

export interface ServerSocketLike {
    setTimeout?(msecs: number, callback?: () => void): unknown;
    once(event: 'close', listener: () => void): unknown;
    off?(event: 'close', listener: () => void): unknown;
    removeListener?(event: 'close', listener: () => void): unknown;
}

function toBodyChunkBytes(chunk: unknown, encodeString: (value: string) => Uint8Array): Uint8Array {
    if (typeof chunk === 'string') return encodeString(chunk);
    if (chunk instanceof Uint8Array) return chunk as Uint8Array;
    if (ArrayBuffer.isView(chunk)) return viewToUint8Array(chunk);
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    throw new TypeError('The "chunk" argument must be of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer');
}

/**
 * When `owned` is set HTTP core owns all I/O and the Socket is address/destroy
 * metadata only (no dual-write on the TCP); otherwise destroy may close the handle.
 */
export function createAttachedSocket(
    tcp: CModuleStreams.TCP,
    owned?: HttpOwnedTransport,
): Socket {
    if (owned) return Socket.fromHttpOwned(tcp, owned);

    // Without `owned` (clientError display) the socket is metadata only; it must
    // not keep the TCP reachable for stream I/O, matching fromHttpOwned.
    return Socket.fromHttpOwned(tcp, { close: () => {
        closeQuietly(tcp);
    } });
}

export function createServerRequestObjects(
    socket: MessageSocket | null,
    keepAliveTimeout: number,
): { incoming: IncomingMessageImpl; response: ServerResponseImpl } {
    const incoming = new IncomingMessageImpl(socket);
    const response = new ServerResponseImpl();
    response.req = incoming;
    response._keepAliveTimeout = keepAliveTimeout;
    if (socket) response.assignSocket(socket);

    return { incoming, response };
}

type KeepAliveSettings = Pick<Server, 'keepAliveTimeout' | 'keepAliveTimeoutBuffer'>;

export function initKeepAlive(server: KeepAliveSettings, options: Partial<KeepAliveSettings>): void {
    const { keepAliveTimeout = 5000, keepAliveTimeoutBuffer = 1000 } = options;
    for (const [name, value] of Object.entries({ keepAliveTimeout, keepAliveTimeoutBuffer })) {
        validateNumber(value, name);
        if (!Number.isSafeInteger(value) || value < 0) {
            const range = Number.isInteger(value) ? `>= 0 && <= ${Number.MAX_SAFE_INTEGER}` : 'an integer';
            throw withCode(new RangeError(`The value of "${name}" is out of range. It must be ${range}. Received ${value}`), 'ERR_OUT_OF_RANGE');
        }
    }
    server.keepAliveTimeout = keepAliveTimeout;
    server.keepAliveTimeoutBuffer = keepAliveTimeoutBuffer;
}

export function setServerIdleTimeout(server: KeepAliveSettings & { timeout: number }, socket: MessageSocket): void {
    const { keepAliveTimeout, keepAliveTimeoutBuffer } = server;
    const buffer = Number.isFinite(keepAliveTimeoutBuffer) && keepAliveTimeoutBuffer >= 0 ? keepAliveTimeoutBuffer : 1000;
    socket.setTimeout(Number.isFinite(keepAliveTimeout) && keepAliveTimeout > 0 ? keepAliveTimeout + buffer : server.timeout);
}

export function dispatchServerTimeout(
    server: EventEmitter,
    socket: MessageSocket,
    request?: IncomingMessage | null,
    response?: ServerResponseImpl,
): void {
    const requestHandled = request && !request.complete && request.emit('timeout', socket);
    const responseHandled = response?.socket === socket && response.emit('timeout', socket);
    const serverHandled = server.emit('timeout', socket);
    if (!requestHandled && !responseHandled && !serverHandled) socket.destroy();
}

export function applyCoreServerRequest(incoming: IncomingMessageImpl, request: Pick<HttpRequest, 'method' | 'url' | 'httpVersion' | 'headers'>): void {
    incoming.method = request.method;
    incoming.url = request.url;
    incoming.httpVersion = request.httpVersion;
    const [major = 1, minor = 1] = request.httpVersion.split('.').map(Number);
    incoming.httpVersionMajor = major;
    incoming.httpVersionMinor = minor;
    for (const [key, value] of request.headers) appendIncomingHeader(incoming, key, value);
}

// Re-export from shared constants (single source of truth)
export { STATUS_CODES, METHODS } from './constants';

// Function constructors, not classes, so `http.IncomingMessage.call(this)` plus `util.inherits()` works.
export interface IncomingMessageImpl extends IncomingMessage {}

export interface IncomingMessageImplConstructor {
    new (socket: MessageSocket | null): IncomingMessageImpl;
    (socket: MessageSocket | null): IncomingMessageImpl;
    prototype: IncomingMessageImpl;
}

export const IncomingMessageImpl: IncomingMessageImplConstructor = function IncomingMessageImpl(this: IncomingMessageImpl | undefined, socket: MessageSocket | null) {
    const target: IncomingMessageImpl = this ?? Object.create(IncomingMessageImpl.prototype);
    Readable.call(target);
    target.socket = socket;
    target.httpVersion = '1.1';
    target.httpVersionMajor = 1;
    target.httpVersionMinor = 1;
    target.complete = false;
    target.headers = {};
    target.headersDistinct = {};
    target.rawHeaders = [];
    target.trailers = {};
    target.trailersDistinct = {};
    target.rawTrailers = [];
    target.aborted = false;
    return target;
} as IncomingMessageImplConstructor;

Object.setPrototypeOf(IncomingMessageImpl, Readable);
IncomingMessageImpl.prototype = Object.create(Readable.prototype);

IncomingMessageImpl.prototype.push = function push(this: IncomingMessageImpl, chunk: unknown, encoding?: BufferEncoding): boolean {
    if (chunk !== null && chunk !== undefined && typeof chunk !== 'string' && this.readableEncoding) {
        chunk = engine.decodeString(toUint8Array(chunk, engine.encodeString));
    }
    return Readable.prototype.push.call(this, chunk, encoding);
};

// Push-based stream: data arrives externally, no pull needed
IncomingMessageImpl.prototype._read = function _read(this: IncomingMessageImpl, _size: number): void {};

Object.defineProperty(IncomingMessageImpl.prototype, 'connection', {
    get(this: IncomingMessageImpl): MessageSocket | null {
        return this.socket;
    },
    configurable: true,
});

IncomingMessageImpl.prototype.setTimeout = function setTimeout(this: IncomingMessageImpl, msecs: number, callback?: () => void): IncomingMessageImpl {
    if (callback) this.on('timeout', callback);
    this.socket?.setTimeout(msecs);
    return this;
};

IncomingMessageImpl.prototype.destroy = function destroy(this: IncomingMessageImpl, error?: Error): IncomingMessageImpl {
    // 'aborted' only for an incomplete message, and never if already aborted: the client
    // truncation path calls destroy(err) after announcing it (docs/node-internals.md#http-aborted).
    if (!this.complete && !this.aborted) {
        this.aborted = true;
        this.emit('aborted');
    }
    Readable.prototype.destroy.call(this, error);
    return this;
};

Object.defineProperty(IncomingMessageImpl.prototype, 'constructor', {
    value: IncomingMessageImpl,
    writable: true,
    configurable: true,
});

flattenPrototype(IncomingMessageImpl.prototype);

export interface OutgoingMessageImpl extends OutgoingMessage {
    _headers: OutgoingHttpHeaders;
    _headerNames: Map<string, string>;
    _trailers: OutgoingHttpHeaders;
    getRawHeaderNames(): string[];
    _requireHeadersNotSent(): void;
    _formatHeaders(): string;
    _sendHeaders(): void;
    /** Legacy Node internals. Widely used by middleware; see the accessor below. */
    _header: string | null;
    _implicitHeader(): void;
}

export interface OutgoingMessageImplConstructor {
    new (): OutgoingMessageImpl;
    (): OutgoingMessageImpl;
    prototype: OutgoingMessageImpl;
}

export const OutgoingMessageImpl: OutgoingMessageImplConstructor = function OutgoingMessageImpl(this: OutgoingMessageImpl | undefined) {
    const target: OutgoingMessageImpl = this ?? Object.create(OutgoingMessageImpl.prototype);
    Writable.call(target);
    target.socket = null;
    target.headersSent = false;
    target.sendDate = true;
    target.finished = false;
    target.chunkedEncoding = false;
    // Node OutgoingMessage defaults shouldKeepAlive true (client flips off without keepAlive).
    target.shouldKeepAlive = true;
    target.useChunkedEncodingByDefault = true;

    target._headers = {};
    target._headerNames = new Map();
    target._trailers = {};
    return target;
} as OutgoingMessageImplConstructor;

Object.setPrototypeOf(OutgoingMessageImpl, Writable);
OutgoingMessageImpl.prototype = Object.create(Writable.prototype);

Object.defineProperty(OutgoingMessageImpl.prototype, 'connection', {
    get(this: OutgoingMessageImpl): MessageSocket | null {
        return this.socket;
    },
    configurable: true,
});

OutgoingMessageImpl.prototype.setTimeout = function setTimeout(this: OutgoingMessageImpl, msecs: number, callback?: () => void): OutgoingMessageImpl {
    if (callback) this.on('timeout', callback);
    if (this.socket) this.socket.setTimeout(msecs);
    else this.once('socket', (socket: MessageSocket) => socket.setTimeout(msecs));
    return this;
};

OutgoingMessageImpl.prototype._requireHeadersNotSent = function _requireHeadersNotSent(this: OutgoingMessageImpl): void {
    if (this.headersSent) throw createHeadersSentError('Cannot set headers after they are sent to the client');
};

OutgoingMessageImpl.prototype.setHeader = function setHeader(this: OutgoingMessageImpl, name: string, value: OutgoingHttpHeader): OutgoingMessageImpl {
    this._requireHeadersNotSent();
    validateHeaderName(name);
    validateHeaderValue(name, value);
    const key = name.toLowerCase();
    this._headerNames.set(key, name);
    this._headers[key] = value;
    return this;
};

OutgoingMessageImpl.prototype.setHeaders = function setHeaders(this: OutgoingMessageImpl, headers: Headers | Map<string, OutgoingHttpHeader>): OutgoingMessageImpl {
    this._requireHeadersNotSent();
    for (const [key, value] of headers) {
        this.setHeader(key, value);
    }
    return this;
};

OutgoingMessageImpl.prototype.appendHeader = function appendHeader(this: OutgoingMessageImpl, name: string, value: string | readonly string[]): OutgoingMessageImpl {
    this._requireHeadersNotSent();
    validateHeaderName(name);
    validateHeaderValue(name, value);
    const key = name.toLowerCase();
    const existing = this._headers[key];
    if (existing === undefined) {
        return this.setHeader(name, value);
    } else if (Array.isArray(existing)) {
        this._headers[key] = [...existing, ...(Array.isArray(value) ? value : [value])];
    } else {
        this._headers[key] = [existing, ...(Array.isArray(value) ? value : [value])];
    }
    return this;
};

OutgoingMessageImpl.prototype.getHeader = function getHeader(this: OutgoingMessageImpl, name: string): OutgoingHttpHeader | undefined {
    return this._headers[name.toLowerCase()];
};

OutgoingMessageImpl.prototype.getHeaders = function getHeaders(this: OutgoingMessageImpl): OutgoingHttpHeaders {
    return { ...this._headers };
};

OutgoingMessageImpl.prototype.getHeaderNames = function getHeaderNames(this: OutgoingMessageImpl): string[] {
    return Object.keys(this._headers);
};

OutgoingMessageImpl.prototype.getRawHeaderNames = function getRawHeaderNames(this: OutgoingMessageImpl): string[] {
    return [...this._headerNames.values()];
};

OutgoingMessageImpl.prototype.hasHeader = function hasHeader(this: OutgoingMessageImpl, name: string): boolean {
    return this._headers[name.toLowerCase()] !== undefined;
};

OutgoingMessageImpl.prototype.removeHeader = function removeHeader(this: OutgoingMessageImpl, name: string): void {
    this._requireHeadersNotSent();
    const key = name.toLowerCase();
    delete this._headers[key];
    this._headerNames.delete(key);
};

OutgoingMessageImpl.prototype.addTrailers = function addTrailers(this: OutgoingMessageImpl, headers: OutgoingHttpHeaders | ReadonlyArray<[string, string]>): void {
    if (Array.isArray(headers)) {
        for (const [key, value] of headers) {
            this._trailers[key.toLowerCase()] = value;
        }
    } else {
        for (const [key, value] of Object.entries(headers)) {
            if (value !== undefined) this._trailers[key.toLowerCase()] = value;
        }
    }
};

OutgoingMessageImpl.prototype.flushHeaders = function flushHeaders(this: OutgoingMessageImpl): void {
    if (!this.headersSent) this._sendHeaders();
};

// Legacy internals middleware calls directly (`if (!this._header) this._implicitHeader()`).
OutgoingMessageImpl.prototype._implicitHeader = function _implicitHeader(this: OutgoingMessageImpl): void {
    this.flushHeaders();
};

Object.defineProperty(OutgoingMessageImpl.prototype, '_header', {
    configurable: true,
    enumerable: false,
    get(this: OutgoingMessageImpl): string | null {
        // Node exposes the serialized head; callers only test truthiness, but
        // return the real bytes so anything that inspects it sees the head.
        if (!this.headersSent) return null;
        // statusCode/statusMessage belong to the ServerResponse subclass; a bare
        // OutgoingMessage has no status line, so fall back to headers only.
        const self = this as OutgoingMessageImpl & { statusCode?: number; statusMessage?: string };
        const status = typeof self.statusCode === 'number'
            ? `HTTP/1.1 ${self.statusCode} ${self.statusMessage || ''}\r\n`
            : '';
        return `${status}${this._formatHeaders()}\r\n`;
    },
    set(this: OutgoingMessageImpl, _value: string | null): void {
        // Accept and ignore `res._header = null`: the head is derived from live state, and
        // throwing would break third-party middleware.
    },
});

OutgoingMessageImpl.prototype._formatHeaders = function _formatHeaders(this: OutgoingMessageImpl): string {
    let result = '';
    for (const [key, value] of Object.entries(this._headers)) {
        const name = this._headerNames.get(key) || key;
        if (Array.isArray(value)) {
            for (const v of value) result += `${name}: ${v}\r\n`;
        } else {
            result += `${name}: ${value}\r\n`;
        }
    }
    return result;
};

OutgoingMessageImpl.prototype._sendHeaders = function _sendHeaders(this: OutgoingMessageImpl): void {
    this.headersSent = true;
};

Object.defineProperty(OutgoingMessageImpl.prototype, 'constructor', {
    value: OutgoingMessageImpl,
    writable: true,
    configurable: true,
});

flattenPrototype(OutgoingMessageImpl.prototype);

export interface ServerResponseImpl extends OutgoingMessageImpl, ServerResponse {
    req: IncomingMessage | null;
    _keepAliveTimeout?: number;
    _ended: boolean;
    _socketCloseListener: (() => void) | null;
    assignSocket(socket: ServerSocketLike): void;
    detachSocket(socket: ServerSocketLike): void;
}

export interface ServerResponseImplConstructor {
    new (): ServerResponseImpl;
    (): ServerResponseImpl;
    prototype: ServerResponseImpl;
}

function statusMessageFor(code: number, explicit?: string): string {
    if (explicit) return explicit;
    return STATUS_CODES[code] ?? 'unknown';
}

export const ServerResponseImpl: ServerResponseImplConstructor = function ServerResponseImpl(this: ServerResponseImpl | undefined) {
    const target: ServerResponseImpl = this ?? Object.create(ServerResponseImpl.prototype);
    OutgoingMessageImpl.call(target);
    target.statusCode = 200;
    // Node starts with undefined; empty means "fill from STATUS_CODES on send".
    target.statusMessage = '';
    target.strictContentLength = false;
    target.req = null;

    target._ended = false;
    target._socketCloseListener = null;
    return target;
} as ServerResponseImplConstructor;

Object.setPrototypeOf(ServerResponseImpl, OutgoingMessageImpl);
ServerResponseImpl.prototype = Object.create(OutgoingMessageImpl.prototype);

ServerResponseImpl.prototype.assignSocket = function assignSocket(this: ServerResponseImpl, socket: ServerSocketLike): void {
    if (this.socket) this.detachSocket(this.socket as ServerSocketLike);
    this.socket = socket as MessageSocket;
    const onClose = () => {
        if (this.socket === socket) this.socket = null;
        this._socketCloseListener = null;
    };
    this._socketCloseListener = onClose;
    socket.once('close', onClose);
};

ServerResponseImpl.prototype.detachSocket = function detachSocket(this: ServerResponseImpl, socket: ServerSocketLike): void {
    const listener = this._socketCloseListener;
    if (listener && socket) {
        try {
            if (typeof socket.off === 'function') socket.off('close', listener);
            else socket.removeListener?.('close', listener);
        } catch {
            // The socket may already be tearing down.
        }
    }
    if (this.socket === socket) this.socket = null;
    this._socketCloseListener = null;
};

ServerResponseImpl.prototype.writeHead = function writeHead(
    this: ServerResponseImpl,
    statusCode: number,
    statusMessageOrHeaders?: string | OutgoingHttpHeaders | readonly string[],
    headers?: OutgoingHttpHeaders | readonly string[]
): ServerResponseImpl {
    this._requireHeadersNotSent();

    this.statusCode = statusCode;
    if (typeof statusMessageOrHeaders === 'string') {
        if (/[\r\n]/.test(statusMessageOrHeaders)) throw new TypeError('statusMessage must not contain CR/LF');
        this.statusMessage = statusMessageOrHeaders || statusMessageFor(statusCode);
    } else {
        this.statusMessage = statusMessageFor(statusCode, this.statusMessage);
        if (statusMessageOrHeaders !== undefined) headers = statusMessageOrHeaders;
    }

    if (headers) {
        if (Array.isArray(headers)) {
            for (let i = 0; i < headers.length; i += 2) {
                this.setHeader(headers[i], headers[i + 1]);
            }
        } else {
            for (const [key, value] of Object.entries(headers)) {
                if (value === undefined) continue;
                if (typeof value === 'string' || typeof value === 'number') {
                    this.setHeader(key, value);
                } else {
                    this.setHeader(key, value.map(String));
                }
            }
        }
    }

    if (!this.hasHeader('date') && this.sendDate) {
        this.setHeader('Date', new Date().toUTCString());
    }

    this._sendHeaders();
    return this;
};

// No-ops: interim writes need the socket, and @cnojs/http has no interim-write API.
ServerResponseImpl.prototype.writeProcessingContinue = function writeProcessingContinue(this: ServerResponseImpl): void {};

ServerResponseImpl.prototype.writeEarlyHints = function writeEarlyHints(this: ServerResponseImpl, _hints: Record<string, string | string[]>, callback?: () => void): void {
    callback?.();
};

ServerResponseImpl.prototype.write = function write(
    this: ServerResponseImpl,
    chunk: unknown,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void
): boolean {
    if (this._ended) {
        const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
        const err = createWriteAfterEndError();
        callback?.(err);
        queueMicrotask(() => this.emit('error', err));
        return false;
    }

    if (!this.headersSent) {
        if (!this.hasHeader('content-length') && !this.hasHeader('transfer-encoding')) {
            this.chunkedEncoding = true;
            this.setHeader('Transfer-Encoding', 'chunked');
        }
        this._sendHeaders();
    }

    const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
    toBodyChunkBytes(chunk, encoderForEncoding(encoding));

    // State-only; NodeResponseAdapter rebinds this per request and must never touch the socket.
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    callback?.();
    return true;
};

ServerResponseImpl.prototype.end = function end(this: ServerResponseImpl, chunk?: unknown, encodingOrCb?: BufferEncoding | (() => void), cb?: () => void): ServerResponseImpl {
    const callback = typeof chunk === 'function'
        ? chunk as () => void
        : typeof encodingOrCb === 'function' ? encodingOrCb : typeof cb === 'function' ? cb : undefined;

    if (this._ended) {
        callback?.();
        return this;
    }

    // State-only; NodeResponseAdapter rebinds this per request and must never touch the socket.
    this._ended = true;
    this.writableEnded = true;
    this.finished = true;
    this.writableFinished = true;
    this.emit('finish');
    callback?.();
    return this;
};

Object.defineProperty(ServerResponseImpl.prototype, 'constructor', {
    value: ServerResponseImpl,
    writable: true,
    configurable: true,
});

flattenPrototype(ServerResponseImpl.prototype);

class NodeResponseAdapter extends ServerResponseAdapter<ServerResponseImpl> {
    constructor(
        response: ServerResponseImpl,
        coreResponse: HttpResponse,
        serveHook: ReturnType<typeof getNodeServeHook>,
        requestId: string,
        requestUrl: string,
        suppressBody: boolean,
    ) {
        super(response, {
            closeSource: response.socket,
            normalizeError: normalizeErrnoError,
            writeHead: (res, headers) => coreResponse.writeHead(res.statusCode, res.statusMessage, headers),
            writeInformational: (_res, status, statusText, headers) => coreResponse.writeHead(status, statusText, headers),
            writeBody: async (_res, data) => {
                await coreResponse.write(arrayBufferBackedBytes(toUint8Array(data, engine.encodeString)));
            },
            finish: async () => {
                await coreResponse.end();
                if (response.socket) {
                    response.detachSocket(response.socket as ServerSocketLike);
                }
            },
            abort: () => {
                closeQuietly(coreResponse);
            },
        }, serveHook as ResponseAdapterServeHook | null, requestId, requestUrl, suppressBody);
    }

    // Dispatch through the instance property so middleware wrappers (on-headers) run.
    // bindServerResponseAdapter points it back here, so inPublicWriteHead stops the recursion.
    private inPublicWriteHead = false;

    override writeHead(
        statusCode: number,
        statusMessageOrHeaders?: string | OutgoingHttpHeaders | readonly string[],
        headers?: OutgoingHttpHeaders | readonly string[],
    ): ServerResponseImpl {
        if (!this.inPublicWriteHead && typeof this.response.writeHead === 'function') {
            // Re-dispatch through the instance property so any wrapper runs. When
            // nothing is patched this is bindServerResponseAdapter's bound copy of
            // this same method, which re-enters once and falls through to super.
            this.inPublicWriteHead = true;
            try {
                return this.response.writeHead(statusCode, statusMessageOrHeaders as never, headers as never);
            } finally {
                this.inPublicWriteHead = false;
            }
        }
        return super.writeHead(statusCode, statusMessageOrHeaders, headers);
    }
}

export interface ServerOptions {
    IncomingMessage?: typeof IncomingMessageImpl;
    ServerResponse?: typeof ServerResponseImpl;
    requestTimeout?: number;
    headersTimeout?: number;
    keepAliveTimeout?: number;
    keepAliveTimeoutBuffer?: number;
    maxRequestsPerSocket?: number;
    connectionsCheckingInterval?: number;
    highWaterMark?: number;
    insecureHTTPParser?: boolean;
    maxHeaderSize?: number;
    noDelay?: boolean;
    requireHostHeader?: boolean;
    keepAlive?: boolean;
    keepAliveInitialDelay?: number;
    uniqueHeaders?: Array<string | string[]>;
    joinDuplicateHeaders?: boolean;
    rejectNonStandardBodyWrites?: boolean;
    optimizeEmptyRequests?: boolean;
}

interface NormalizedServerListenArgs {
    port?: number;
    host: string;
    listener?: () => void;
    signal?: AbortSignal;
}

function normalizeServerListenArgs(
    arg1?: number | ListenOptions | string,
    arg2?: string | number | (() => void),
    arg3?: number | (() => void),
    arg4?: () => void,
): NormalizedServerListenArgs {
    if (typeof arg1 === 'object') {
        return {
            port: arg1.port,
            host: arg1.host ?? '0.0.0.0',
            listener: typeof arg2 === 'function' ? arg2 : undefined,
            signal: arg1.signal,
        };
    }

    const port = typeof arg1 === 'number' ? arg1 : parseInt(arg1 ?? '0');
    const host = typeof arg2 === 'string' ? arg2 : '0.0.0.0';
    const listener = [arg4, arg3, arg2].find(
        (arg): arg is () => void => typeof arg === 'function',
    );
    return { port, host, listener };
}

interface HttpConnectionState {
    socket: Socket;
    connection: H1ServerConnection;
    response?: ServerResponseImpl;
}

export class ServerImpl extends NetServer implements Server {
    maxHeadersCount: number | null = null;
    maxRequestsPerSocket: number | null = null;
    timeout: number = 0;
    headersTimeout: number = 60000;
    keepAliveTimeout!: number;
    keepAliveTimeoutBuffer!: number;
    requestTimeout: number = 300000;
    listening: boolean = false;

    private _httpServer: HttpServer | null = null;
    private _options: ServerOptions;
    private _requestListener: RequestListener;
    private _httpConnections = new Map<HttpRequest['connection']['transport'], HttpConnectionState>();
    private _httpDraining = new Set<HttpServer>();
    private _httpRefed = true;
    private _removeListenAbort?: () => void;

    constructor(options: ServerOptions | RequestListener, requestListener?: RequestListener) {
        super();
        if (typeof options === 'function') {
            this._requestListener = options;
            this._options = {};
        } else {
            this._options = options || {};
            this._requestListener = requestListener ?? (() => {});
        }
        if (this._options.requestTimeout !== undefined) this.requestTimeout = this._options.requestTimeout;
        if (this._options.headersTimeout !== undefined) this.headersTimeout = this._options.headersTimeout;
        initKeepAlive(this, this._options);
        if (this._options.maxRequestsPerSocket !== undefined) this.maxRequestsPerSocket = this._options.maxRequestsPerSocket;
    }

    setTimeout(msecs?: number, callback?: (socket: Socket) => void): this {
        if (msecs !== undefined) this.timeout = msecs;
        if (callback) this.on('timeout', callback);
        return this;
    }

    getTimeout(): number {
        return this.timeout;
    }

    closeAllConnections(): void {
        this._httpServer?.closeAllConnections();
        for (const core of this._httpDraining) core.closeAllConnections();
    }

    closeIdleConnections(): void {
        for (const { connection, socket } of this._httpConnections.values()) {
            if (connection.isIdle) socket.destroy();
        }
    }

    private attachHttpSocket(connection: H1ServerConnection, tcp: CModuleStreams.TCP): void {
        const owned: HttpOwnedTransport = { close: () => connection.close() };
        const socket = createAttachedSocket(tcp, owned);
        const state: HttpConnectionState = { socket, connection };
        let idle = false;
        const onTimeout = () => {
            const { response } = state;
            dispatchServerTimeout(this, socket, response?.req, response);
        };
        this._httpConnections.set(tcp, state);
        socket.on('timeout', onTimeout);
        connection.observer = {
            onActivity: () => {
                if (idle) {
                    idle = false;
                    socket.setTimeout(this.timeout);
                } else {
                    refreshSocketTimeout(socket);
                }
            },
            onIdle: () => {
                idle = true;
                state.response = undefined;
                setServerIdleTimeout(this, socket);
            },
            onUpgrade: () => {
                state.response = undefined;
                socket.removeListener('timeout', onTimeout);
                if (socket.timeout) socket.setTimeout(0);
            },
        };
        connection.onTerminalClose(() => {
            this._httpConnections.delete(tcp);
            state.response = undefined;
            socket.removeListener('timeout', onTimeout);
            if (socket._httpOwned !== owned) return;
            socket._httpOwned = null;
            socket.destroy();
        });
        if (this.timeout > 0) socket.setTimeout(this.timeout);
        this.emit('connection', socket);
        if (onNetServerSocket.hasSubscribers) {
            onNetServerSocket.publish({ socket });
        }
    }

    private async _handleNativeRequest(
        req: HttpRequest,
        res: HttpResponse,
        host: string,
        listenEntryCallFrames?: ReturnType<typeof captureNodeNetworkCallFrames>,
    ): Promise<void> {
        const serveHook = getNodeServeHook();
        const requestId = nextNodeRequestId('node-serve');
        const requestStartTime = nodeTs();
        const requestCallFrames = listenEntryCallFrames ?? captureNodeNetworkCallFrames();
        const requestHeaders = headerEntriesToRecord(req.headers);
        const requestUrl = buildNodeServerUrl('http:', req.url, requestHeaders, host);
        const state = this._httpConnections.get(req.connection.transport);
        const nodeSocket = state?.socket ?? null;
        const { incoming, response } = createServerRequestObjects(nodeSocket, this.keepAliveTimeout);
        if (state) state.response = response;
        applyCoreServerRequest(incoming, req);
        // After applyCoreServerRequest, or subscribers would see a blank request.
        if (onServerResponseCreated.hasSubscribers) {
            onServerResponseCreated.publish({ request: incoming, response });
        }
        if (incoming.method === 'CONNECT') {
            if (this.listenerCount('connect') <= 0) {
                res.close();
                return;
            }
            let connectSocket: Socket | null = null;
            try {
                connectSocket = Socket.fromUpgradeHandle(res.upgrade());
                this.emit('connect', incoming, connectSocket, new Uint8Array(0));
            } catch (err) {
                if (connectSocket && !connectSocket.destroyed) connectSocket.destroy();
                this.emit('error', err);
            }
            return;
        }
        if (emitNodeServerUpgrade(this, res, incoming).handled) return;

        pumpIncomingRequestBody(
            incoming,
            typeof req.body === 'function'
                ? async () => {
                    const chunk = await req.body!();
                    return chunk === null ? null : viewToUint8Array(chunk);
                }
                : null,
        );
        response.once('finish', () => {
            // Drain an untouched request so keep-alive can advance when the handler never reads its upload.
            if (!incoming.readableDidRead && !incoming.destroyed) {
                incoming.removeAllListeners('data');
                incoming.resume();
            }
        });

        const adapter = new NodeResponseAdapter(response, res, serveHook, requestId, requestUrl, incoming.method === 'HEAD');

        // Both diagnostic-channel payloads carry the same four keys.
        if (onServerRequestStart.hasSubscribers) {
            onServerRequestStart.publish({ request: incoming, response, socket: nodeSocket, server: this });
        }
        if (onServerResponseFinish.hasSubscribers) {
            response.once('finish', () => {
                onServerResponseFinish.publish({ request: incoming, response, socket: nodeSocket, server: this });
            });
        }

        await dispatchServerRequest({
            listener: this._requestListener,
            incoming,
            response,
            adapter,
            serveHook,
            requestId,
            timestamp: requestStartTime,
            url: requestUrl,
            method: req.method,
            headers: requestHeaders,
            postData: undefined,
            callFrames: requestCallFrames,
            onError: (err) => {
                if (!isTransportDisconnectError(err)) this.emit('error', err);
            },
        });
    }

    private _handleNativeRequestError(err: Error, tcpSock: { socket?: unknown } | undefined): void {
        if (isTransportDisconnectError(err)) return;
        // Parse faults carry this H1 prefix and surface as clientError (the Node-compatible
        // surface for bad request lines), not as a server 'error'.
        const message = String(err.message ?? err);
        if (message.startsWith('Parse error:')) {
            const transport = tcpSock?.socket;
            const tcp = transport !== null
                && typeof transport === 'object'
                && 'setNoDelay' in transport
                && 'setKeepAlive' in transport
                ? transport as CModuleStreams.TCP
                : undefined;
            let clientSocket: Socket | null = null;
            if (tcp) {
                try {
                    clientSocket = createAttachedSocket(tcp);
                } catch {}
            }
            this.emit('clientError', err, clientSocket);
            return;
        }
        this.emit('error', err);
    }

    private _createNativeServer(hostname: string, port: number | undefined, handler: (req: HttpRequest, res: HttpResponse) => Promise<void>): HttpServer {
        // These limits are enforced by the core only if forwarded here (docs/node-internals.md#http-core-limits).
        const configuredMaxConnections = (this as unknown as { maxConnections?: number }).maxConnections;
        return createHttpServer(handler, {
            port: port ?? 0,
            hostname,
            keepAliveTimeout: 0,
            maxRequestsPerConnection: (
                this.maxRequestsPerSocket != null && this.maxRequestsPerSocket > 0
                    ? this.maxRequestsPerSocket
                    : Number.MAX_SAFE_INTEGER
            ),
            requestTimeout: this.requestTimeout,
            ...(typeof this._options.maxHeaderSize === 'number' && this._options.maxHeaderSize > 0
                ? { maxHeaderSize: this._options.maxHeaderSize }
                : {}),
            // Forward only an explicitly set value: Node does not enforce maxHeadersCount itself.
            ...(typeof this.maxHeadersCount === 'number' && this.maxHeadersCount > 0
                ? { maxHeadersCount: this.maxHeadersCount }
                : {}),
            ...(typeof configuredMaxConnections === 'number' && configuredMaxConnections > 0
                ? { maxConnections: configuredMaxConnections }
                : {}),
        });
    }

    listen(arg1?: number | ListenOptions | string, arg2?: string | number | (() => void), arg3?: number | (() => void), arg4?: () => void): this {
        if (this._httpServer) {
            throw Object.assign(new Error('Listen method has been called more than once without closing'), {
                code: 'ERR_SERVER_ALREADY_LISTEN',
            });
        }
        // Capture call frames HERE — the user's code is on the stack.
        const listenEntryCallFrames = captureNodeNetworkCallFrames();
        const { port, host: rawHost, listener, signal } = normalizeServerListenArgs(arg1, arg2, arg3, arg4);
        validateAbortSignal(signal, 'options.signal');
        const preAborted = signal?.aborted;
        const host = normalizeTcpHost(rawHost);

        const handler = async (req: HttpRequest, res: HttpResponse) => {
            await this._handleNativeRequest(req, res, host, listenEntryCallFrames);
        };

        const core = this._createNativeServer(host, port, handler);
        core.onH1Connection = (connection, transport) => {
            if ('setNoDelay' in transport) this.attachHttpSocket(connection, transport);
        };
        core.onRequestError = (err: Error, tcpSock) => this._handleNativeRequestError(err, tcpSock);
        core.listen();
        if (!this._httpRefed) core.unref();
        this._httpServer = core;
        this._listening = true;
        this.listening = true;
        if (preAborted) {
            deferTick(() => {
                if (this._httpServer === core) this.close();
            });
            return this;
        }
        if (signal) {
            const onAbort = () => {
                if (this._httpServer === core) this.close();
            };
            this._removeListenAbort = () => signal.removeEventListener('abort', onAbort);
            try {
                signal.addEventListener('abort', onAbort, { once: true });
            } catch (error) {
                if (this._httpServer === core) {
                    this._httpServer = null;
                    this._listening = this.listening = false;
                    this._removeListenAbort = undefined;
                    void core.closeGracefully();
                    signal.removeEventListener('abort', onAbort);
                }
                throw error;
            }
            if (this._httpServer !== core) return this;
        }
        core.acceptLoop().catch((err: unknown) => {
            if (this._httpServer === core) this.emit('error', err);
        });
        queueMicrotask(() => {
            if (this._httpServer !== core) return;
            this.emit('listening');
            listener?.();
        });

        return this;
    }

    private emitCloseIfDrained(): void {
        if (!this._httpServer && this._httpDraining.size === 0) {
            queueMicrotask(() => this.emit('close'));
        }
    }

    private releaseDrainingServer(core: HttpServer): void {
        this._httpDraining.delete(core);
        this.emitCloseIfDrained();
    }

    close(callback?: (err?: Error) => void): this {
        const core = this._httpServer;
        if (callback) {
            if (core) this.once('close', callback);
            else {
                const error = Object.assign(new Error('Server is not running'), {
                    code: 'ERR_SERVER_NOT_RUNNING',
                });
                this.once('close', () => callback.call(this, error));
            }
        }
        if (!core) {
            this.emitCloseIfDrained();
            return this;
        }

        this._httpServer = null;
        this._listening = false;
        this.listening = false;
        const removeAbort = this._removeListenAbort;
        this._removeListenAbort = undefined;
        this._httpDraining.add(core);
        void core.closeGracefully();
        if (core.connectionCount === 0) {
            this.releaseDrainingServer(core);
        } else {
            void core.whenConnectionsClosed().then(() => this.releaseDrainingServer(core));
        }
        removeAbort?.();
        return this;
    }

    getConnections(callback: (err: Error | null, count: number) => void): void {
        let count = this._httpServer?.connectionCount ?? 0;
        for (const core of this._httpDraining) count += core.connectionCount;
        deferTick(() => callback(null, count));
    }

    ref(): this {
        this._httpRefed = true;
        this._httpServer?.ref();
        return this;
    }

    unref(): this {
        this._httpRefed = false;
        this._httpServer?.unref();
        return this;
    }

    address(): AddressInfo | string | null {
        const addr = this._httpServer?.address();
        if (!addr) return super.address();
        if ('path' in addr) return addr.path;
        return { address: addr.ip, family: addr.ip.includes(':') ? 'IPv6' : 'IPv4', port: addr.port };
    }
}

export function createServer(options: ServerOptions | RequestListener, requestListener?: RequestListener): Server {
    return new ServerImpl(options, requestListener);
}

/** Carries Node's error `code`s so `err.code === 'ERR_INVALID_CHAR'` branching works. */
function httpValidationError(code: string, message: string): TypeError & { code: string } {
    return Object.assign(new TypeError(message), { code });
}

/** RFC 7230 token. */
const HTTP_TOKEN_RE = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
/** Node's INVALID_PATH_REGEX: anything outside 0x21-0xff, so SP and CR/LF included. */
const INVALID_REQUEST_PATH_RE = /[^!-ÿ]/;

export function validateHeaderName(name: string): void {
    if (typeof name !== 'string' || !HTTP_TOKEN_RE.test(name)) {
        throw httpValidationError('ERR_INVALID_HTTP_TOKEN', `Header name must be a valid HTTP token ["${name}"]`);
    }
}

export function validateHeaderValue(name: string, value: unknown): void {
    if (value === undefined) {
        throw httpValidationError('ERR_HTTP_INVALID_HEADER_VALUE', `Invalid value "undefined" for header "${name}"`);
    }
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(`${value}`)) {
        throw httpValidationError('ERR_INVALID_CHAR', `Invalid character in header content ["${name}"]`);
    }
}

/** Synchronous, before serialisation: a malformed request line lets peers split the method differently. */
export function validateRequestMethod(method: string): void {
    if (typeof method !== 'string' || !HTTP_TOKEN_RE.test(method)) {
        throw httpValidationError('ERR_INVALID_HTTP_TOKEN', `Method must be a valid HTTP token ["${method}"]`);
    }
}

/** Synchronous, as an issue is reported by http.request(): an async 'error' escapes a try/catch. */
export function validateRequestPath(path: string): void {
    if (typeof path === 'string' && INVALID_REQUEST_PATH_RE.test(path)) {
        throw httpValidationError('ERR_UNESCAPED_CHARACTERS', 'Request path contains unescaped characters');
    }
}
