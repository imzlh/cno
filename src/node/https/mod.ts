/**
 * Node.js https module
 * Reuses http server/client architecture with TLS (TLSSocket) wrapping
 */

import { EventEmitter } from '../events';
import { flattenPrototype } from '../_internal/prototype';
import {
    TLSSocket,
    Server as TlsServer,
    SecureContext,
    connect as connectSecureSocket,
    createSecureContext,
    getCiphers,
} from '../tls';
import type { TlsConnectOptions, TlsServerOptions, PeerCertificate } from '../tls';
import {
    initializeClientRequest,
    type AgentLike,
    type ClientHooks,
    type ClientRequestState,
    cleanupRequest,
    connectRequest,
    connectRequestWithAgent,
    connectSecureTransport,
    installClientRequestMethods,
    initClientRequestState,
    normalizeClientRequestArgs,
    releaseKeepAliveRequest,
} from '../_internal/http-client';
import {
    createServerRequestObjects,
    dispatchServerTimeout,
    IncomingMessageImpl,
    initKeepAlive,
    OutgoingMessageImpl,
    setServerIdleTimeout,
    ServerResponseImpl,
    METHODS as HTTP_METHODS,
    STATUS_CODES,
    validateRequestMethod,
    validateRequestPath,
} from '../http/server';
import { Agent as HttpAgent } from '../http/client';
import type { AgentOptions, ClientRequestArgs } from '../http/client';
import type { Socket } from '../net';
import type { ListenOptions as NetListenOptions } from '../net';
import {
    getNodeServeHook,
    nodeTs,
} from '../_internal/network-debug';
import { ServerResponseAdapter } from '../_internal/server-response-adapter';
import { normalizeErrnoError } from '../_internal/errno';
import { arrayBufferBackedBytes } from '../_internal/buffer';
import { dispatchServerRequest } from '../_internal/server-request-runtime';
import { createServerRequestParser, type ParsedServerRequest } from '../_internal/server-request-parser';
import { abortIncompleteRequest } from '../_internal/server-request-stream';
import {
    onServerRequestStart,
    onServerResponseCreated,
    onServerResponseFinish,
} from '../diagnostics_channel/builtins';
import {
    encodeResponseHead,
    encodeChunkedFrame,
    encodeChunkedTrailer,
    shouldCloseAfterResponse,
} from '@cnojs/http/h1-frame';

function writeTlsChunk(socket: TLSSocket, data: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
        socket.write(data, (err?: Error | null) => {
            if (err) reject(err);
            else resolve();
        });
    });
}

function endTlsSocket(socket: TLSSocket): Promise<void> {
    return new Promise((resolve, reject) => {
        socket.end((err?: Error | null) => {
            if (err) reject(err);
            else resolve();
        });
    });
}

// HTTPS Server

export interface HttpsServerOptions extends TlsServerOptions {
    allowHalfOpen?: boolean;
    requestCert?: boolean;
    rejectUnauthorized?: boolean;
    keepAliveTimeout?: number;
    keepAliveTimeoutBuffer?: number;
}

type HttpsRequestListener = (req: IncomingMessageImpl, res: ServerResponseImpl) => void;
type ServerListenArgs =
    | [port?: number, hostname?: string, backlog?: number, listeningListener?: () => void]
    | [port?: number, hostname?: string, listeningListener?: () => void]
    | [port?: number, backlog?: number, listeningListener?: () => void]
    | [path: string, backlog?: number, listeningListener?: () => void]
    | [options: NetListenOptions, listeningListener?: () => void]
    | [handle: unknown, backlog?: number, listeningListener?: () => void];

export interface Server extends EventEmitter {
    _tlsServer: TlsServer;
    _requestListener: HttpsRequestListener | null;
    timeout: number;
    keepAliveTimeout: number;
    keepAliveTimeoutBuffer: number;
    _httpsConnections: Map<TLSSocket, HttpsConnectionState>;

    listen(port?: number, hostname?: string, backlog?: number, listeningListener?: () => void): this;
    listen(port?: number, hostname?: string, listeningListener?: () => void): this;
    listen(port?: number, backlog?: number, listeningListener?: () => void): this;
    listen(path: string, backlog?: number, listeningListener?: () => void): this;
    listen(options: NetListenOptions, listeningListener?: () => void): this;
    listen(handle: unknown, backlog?: number, listeningListener?: () => void): this;

    close(callback?: (err?: Error) => void): this;
    closeAllConnections(): void;
    closeIdleConnections(): void;
    address(): { address: string; family: string; port: number } | string | null;
    readonly listening: boolean;
    ref(): this;
    unref(): this;
    setTimeout(msecs: number, callback?: (socket: TLSSocket) => void): this;
}

interface HttpsConnectionState {
    socket: TLSSocket;
    draining: boolean;
    responses: Set<ServerResponseImpl>;
    incoming?: IncomingMessageImpl;
    pendingResponse?: ServerResponseImpl;
}

export interface ServerConstructor {
    new (optionsOrListener?: HttpsServerOptions | HttpsRequestListener, requestListener?: HttpsRequestListener): Server;
    (optionsOrListener?: HttpsServerOptions | HttpsRequestListener, requestListener?: HttpsRequestListener): Server;
    prototype: Server;
}

function dispatchHttpsServerRequest(
    self: Server,
    tlsSocket: TLSSocket,
    incoming: IncomingMessageImpl,
    response: ServerResponseImpl,
    serveHook: ReturnType<typeof getNodeServeHook>,
    meta: ParsedServerRequest,
    responseTurn: Promise<void>,
    releaseResponseTurn: () => void,
): Promise<void> {
    const listener = self._requestListener;
    if (!listener) return Promise.resolve();

    const requestId = meta.requestId;
    const requestUrl = meta.requestUrl;
    const suppressBody = incoming.method === 'HEAD';
    const closeAfterResponse = shouldCloseAfterResponse(
        `${incoming.httpVersionMajor}.${incoming.httpVersionMinor}`,
        String(incoming.headers.connection ?? ''),
    );
    const adapter = new ServerResponseAdapter(
        response,
        {
            closeSource: tlsSocket,
            writeHead: async (res, headers) => {
                await responseTurn;
                const ver = `${res.req?.httpVersionMajor ?? 1}.${res.req?.httpVersionMinor ?? 1}`;
                await writeTlsChunk(tlsSocket, encodeResponseHead(
                    ver,
                    res.statusCode,
                    res.statusMessage || 'OK',
                    headers,
                ));
            },
            writeInformational: async (res, status, statusText, headers) => {
                await responseTurn;
                const ver = `${res.req?.httpVersionMajor ?? 1}.${res.req?.httpVersionMinor ?? 1}`;
                await writeTlsChunk(tlsSocket, encodeResponseHead(ver, status, statusText, headers));
            },
            writeBody: async (res, data) => {
                await responseTurn;
                const bytes = arrayBufferBackedBytes(data);
                await writeTlsChunk(tlsSocket, res.chunkedEncoding ? encodeChunkedFrame(bytes) : bytes);
            },
            finish: async (res) => {
                await responseTurn;
                try {
                    if (res.chunkedEncoding) {
                        await writeTlsChunk(tlsSocket, encodeChunkedTrailer());
                    }
                    if (!res.shouldKeepAlive) {
                        await endTlsSocket(tlsSocket);
                    }
                } finally {
                    if (res.socket) {
                        res.detachSocket(res.socket);
                    }
                    releaseResponseTurn();
                }
            },
            abort: () => {
                releaseResponseTurn();
                try { tlsSocket.destroy(); } catch { /* already closed */ }
            },
            normalizeError: normalizeErrnoError,
        },
        serveHook,
        requestId,
        requestUrl,
        suppressBody,
    );
    if (!response.hasHeader('connection')) {
        response.setHeader('Connection', closeAfterResponse ? 'close' : 'keep-alive');
    }
    // dispatchServerRequest never rejects disconnects; only surface real faults.
    if (onServerRequestStart.hasSubscribers) {
        onServerRequestStart.publish({ request: incoming, response, socket: tlsSocket, server: self });
    }
    if (onServerResponseFinish.hasSubscribers) {
        response.once('finish', () => {
            onServerResponseFinish.publish({ request: incoming, response, socket: tlsSocket, server: self });
        });
    }
    return dispatchServerRequest({
        listener,
        incoming,
        response,
        adapter,
        serveHook,
        requestId: meta.requestId,
        timestamp: nodeTs(),
        url: meta.requestUrl,
        method: incoming.method || 'GET',
        headers: meta.requestHeaders,
        postData: meta.postData,
        callFrames: meta.requestCallFrames,
        onError: (err) => {
            self.emit('error', err);
        },
    });
}

function maybeCloseHttpsConnection(state: HttpsConnectionState): void {
    if (state.responses.size || (state.incoming && !state.pendingResponse)) return;
    state.socket.destroy();
}

function handleHttpsServerConnection(self: Server, tlsSocket: TLSSocket): void {
    if (!self._requestListener) return;

    const state: HttpsConnectionState = { socket: tlsSocket, draining: false, responses: new Set() };
    self._httpsConnections.set(tlsSocket, state);
    let idle = false;
    const finishExchange = () => {
        if (state.draining) return maybeCloseHttpsConnection(state);
        if (state.incoming || state.responses.size || tlsSocket.destroyed) return;
        idle = true;
        setServerIdleTimeout(self, tlsSocket);
    };
    const onTimeout = () => {
        dispatchServerTimeout(self, tlsSocket, state.incoming, state.responses.values().next().value);
    };
    function onFinish(this: ServerResponseImpl) {
        state.responses.delete(this);
        finishExchange();
    }
    tlsSocket.on('timeout', onTimeout);
    if (self.timeout) tlsSocket.setTimeout(self.timeout);

    const serveHook = getNodeServeHook();
    let responseTurn = Promise.resolve();

    const parser = createServerRequestParser({
        createIncoming: () => {
            const { incoming, response } = createServerRequestObjects(tlsSocket, self.keepAliveTimeout);
            state.incoming = incoming;
            state.pendingResponse = response;
            return incoming;
        },
        protocol: 'https:',
        requestIdPrefix: 'https-serve',
        onRequest: (incoming, meta) => {
            const response = state.pendingResponse;
            if (!response) return;
            state.pendingResponse = undefined;
            state.responses.add(response);

            const { promise: responseTurnDone, resolve: releaseResponseTurn } = Promise.withResolvers<void>();
            const currentResponseTurn = responseTurn;
            responseTurn = responseTurn.then(() => responseTurnDone);

            // Published here rather than in createIncoming(): the parser only
            // fills in method/url by the time onRequest fires, and Node's
            // payload carries a populated IncomingMessage.
            if (onServerResponseCreated.hasSubscribers) {
                onServerResponseCreated.publish({ request: incoming, response });
            }

            response.once('finish', onFinish);
            void dispatchHttpsServerRequest(
                self, tlsSocket, incoming, response, serveHook, meta,
                currentResponseTurn, releaseResponseTurn,
            );
        },
        onParseError: (err) => {
            self.emit('clientError', err, tlsSocket);
            tlsSocket.destroy(err);
        },
    });

    const onData = (chunk: Uint8Array) => {
        if (idle) {
            idle = false;
            tlsSocket.setTimeout(self.timeout);
        }
        parser.feed(arrayBufferBackedBytes(chunk));
        if (state.incoming?.complete) {
            state.incoming = undefined;
            finishExchange();
        }
    };
    tlsSocket.on('data', onData);
    tlsSocket.once('close', () => {
        tlsSocket.removeListener('timeout', onTimeout);
        tlsSocket.removeListener('data', onData);
        self._httpsConnections.delete(tlsSocket);
        for (const response of state.responses) response.removeListener('finish', onFinish);
        state.responses.clear();
        if (state.incoming) abortIncompleteRequest(state.incoming);
        state.incoming = undefined;
        state.pendingResponse = undefined;
    });
}

function initServer(
    self: Server,
    optionsOrListener?: HttpsServerOptions | HttpsRequestListener,
    requestListener?: HttpsRequestListener,
): void {
    EventEmitter.call(self);

    const options = typeof optionsOrListener === 'function' ? {} : optionsOrListener || {};
    self._requestListener = typeof optionsOrListener === 'function' ? optionsOrListener : requestListener || null;
    self.timeout = 0;
    initKeepAlive(self, options);
    self._httpsConnections = new Map();

    self._tlsServer = new TlsServer(options, (tlsSocket: TLSSocket) => {
        handleHttpsServerConnection(self, tlsSocket);
    });

    self._tlsServer.on('listening', () => self.emit('listening'));
    self._tlsServer.on('close', () => self.emit('close'));
    self._tlsServer.on('error', (err: Error) => self.emit('error', err));
    self._tlsServer.on('tlsClientError', (err: Error, socket: TLSSocket) => self.emit('tlsClientError', err, socket));
}

export const Server: ServerConstructor = function Server(
    this: Server | undefined,
    optionsOrListener?: HttpsServerOptions | HttpsRequestListener,
    requestListener?: HttpsRequestListener,
) {
    const target: Server = this ?? Object.create(Server.prototype);
    initServer(target, optionsOrListener, requestListener);
    return target;
} as ServerConstructor;

Object.setPrototypeOf(Server, EventEmitter);
Server.prototype = Object.create(EventEmitter.prototype);

Server.prototype.listen = function listen(this: Server, ...args: ServerListenArgs): Server {
    // Narrow the union tuple before forwarding so TypeScript can select a
    // concrete TLS server overload while preserving every supported form.
    const [first, ...rest] = args as [unknown, ...Array<string | number | (() => void)>];
    if (typeof first === 'number') this._tlsServer.listen(first, ...rest as []);
    else if (typeof first === 'string') this._tlsServer.listen(first, ...rest as []);
    else this._tlsServer.listen(first as NetListenOptions, ...rest as []);
    return this;
};

Server.prototype.close = function close(this: Server, callback?: (err?: Error) => void): Server {
    for (const state of this._httpsConnections.values()) {
        state.draining = true;
        maybeCloseHttpsConnection(state);
    }
    // A TLS handshake that has not emitted `secureConnection` has no HTTP
    // state to drain; close it so server.close cannot wait indefinitely.
    for (const socket of this._tlsServer._connections) {
        if (!this._httpsConnections.has(socket)) {
            try { socket.destroy(); } catch { /* already closed */ }
        }
    }
    this._tlsServer.closeGracefully(callback);
    return this;
};

Server.prototype.closeAllConnections = function closeAllConnections(this: Server): void {
    for (const socket of this._tlsServer._connections) socket.destroy();
};

Server.prototype.closeIdleConnections = function closeIdleConnections(this: Server): void {
    for (const state of this._httpsConnections.values()) {
        if (!state.incoming && state.responses.size === 0) {
            try { state.socket.destroy(); } catch { /* already closed */ }
        }
    }
};

Server.prototype.address = function address(this: Server): { address: string; family: string; port: number } | string | null {
    return this._tlsServer.address();
};

Object.defineProperty(Server.prototype, 'listening', {
    get(this: Server): boolean {
        return this._tlsServer.listening;
    },
    configurable: true,
});

Server.prototype.ref = function ref(this: Server): Server {
    this._tlsServer.ref();
    return this;
};

Server.prototype.unref = function unref(this: Server): Server {
    this._tlsServer.unref();
    return this;
};

Server.prototype.setTimeout = function setTimeout(this: Server, msecs: number, callback?: (socket: TLSSocket) => void): Server {
    this.timeout = msecs;
    if (callback) this.on('timeout', callback);
    return this;
};

Object.defineProperty(Server.prototype, 'constructor', {
    value: Server,
    writable: true,
    configurable: true,
});

flattenPrototype(Server.prototype);

export function createServer(options?: HttpsServerOptions, requestListener?: HttpsRequestListener): Server;
export function createServer(requestListener?: HttpsRequestListener): Server;
export function createServer(optionsOrListener?: HttpsServerOptions | HttpsRequestListener, requestListener?: HttpsRequestListener): Server {
    return new Server(optionsOrListener, requestListener);
}

// HTTPS Agent

export interface RequestOptions extends ClientRequestArgs, AgentOptions, Omit<TlsConnectOptions, 'host' | 'port' | 'path' | 'socket'> {}

type TlsPolicyState = {
    ids: WeakMap<object, number>;
    nextId: number;
};

// agent-base calls the core HTTPS getName method with its own Agent as `this`.
// Keep a receiver-independent fallback for that call while retaining
// per-Agent identity numbering for normal CNO agents.
const foreignTlsPolicyState: TlsPolicyState = { ids: new WeakMap(), nextId: 0 };

function tlsOptionKey(value: unknown, material: boolean, state: TlsPolicyState): string {
    if (value === undefined) return '';
    if (value === null) return 'null';
    if (Array.isArray(value)) {
        let result = `array:${value.length}`;
        for (const item of value) {
            const key = tlsOptionKey(item, material, state);
            result += `:${key.length}:${key}`;
        }
        return result;
    }
    if (ArrayBuffer.isView(value)) {
        return `bytes:${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')}`;
    }
    if (typeof value === 'object' || typeof value === 'function') {
        if (material && ('pem' in value || 'key' in value || 'cert' in value || 'buf' in value)) {
            return `material:${tlsOptionKey([
                Reflect.get(value, 'pem'), Reflect.get(value, 'key'), Reflect.get(value, 'cert'),
                Reflect.get(value, 'buf'), Reflect.get(value, 'passphrase'),
            ], false, state)}`;
        }
        let identity = state.ids.get(value);
        if (identity === undefined) {
            identity = ++state.nextId;
            state.ids.set(value, identity);
        }
        return `object:${identity}`;
    }
    const text = String(value);
    return `${typeof value}:${text.length}:${text}`;
}

export class Agent extends HttpAgent {
    defaultPort: number = 443;
    protocol: string = 'https:';
    declare options: RequestOptions;
    private tlsPolicyIds = new WeakMap<object, number>();
    private nextTlsPolicyId = 0;

    constructor(options?: RequestOptions) {
        super(options);
        // HttpAgent's public pool implementation is reused, but its declared
        // connection factory is specialized to a plain Socket. Install the TLS
        // factory at the runtime extension point instead of narrowing an
        // inherited method, which is unsound under strict function variance.
        this.createConnection = this.createTlsConnection as HttpAgent['createConnection'];
    }

    protected prepareOptions(options: RequestOptions): RequestOptions {
        const prepared = super.prepareOptions(options) as RequestOptions;
        for (const key of [
            'ca', 'cert', 'key', 'pfx', 'crl', 'ALPNProtocols', 'session',
        ]) {
            const value = Reflect.get(prepared, key);
            if (value !== undefined) Reflect.set(prepared, key, this.snapshotTlsValue(value, key === 'ca' || key === 'cert' || key === 'key' || key === 'pfx' || key === 'crl' || key === 'session'));
        }
        return prepared;
    }

    getName(options: RequestOptions = {}): string {
        let name = super.getName(options);
        const state: TlsPolicyState = this instanceof Agent
            ? { ids: this.tlsPolicyIds, nextId: this.nextTlsPolicyId }
            : foreignTlsPolicyState;
        for (const key of [
            'ca', 'cert', 'clientCertEngine', 'ciphers', 'key', 'pfx', 'passphrase', 'rejectUnauthorized',
            'servername', 'minVersion', 'maxVersion', 'secureProtocol', 'crl',
            'honorCipherOrder', 'ecdhCurve', 'dhparam', 'secureOptions', 'sessionIdContext',
            'sessionTimeout', 'ALPNProtocols', 'secureContext', 'checkServerIdentity',
            'sigalgs', 'privateKeyIdentifier', 'privateKeyEngine', 'allowPartialTrustChain',
            'certificateCompression', 'minDHSize', 'pskCallback', 'requestOCSP', 'session',
        ]) {
            const material = key === 'ca' || key === 'cert' || key === 'key' || key === 'pfx';
            name += `:${tlsOptionKey(Reflect.get(options, key), material, state)}`;
        }
        if (this instanceof Agent) this.nextTlsPolicyId = state.nextId;
        return name;
    }

    private snapshotTlsValue(value: unknown, material = false): unknown {
        if (Array.isArray(value)) return value.map(item => this.snapshotTlsValue(item, material));
        if (ArrayBuffer.isView(value)) {
            return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
        }
        if (value && typeof value === 'object' && material && ('pem' in value || 'key' in value || 'cert' in value || 'buf' in value)) {
            const copy: Record<string, unknown> = {};
            for (const key of ['pem', 'key', 'cert', 'buf', 'passphrase']) {
                const item = Reflect.get(value, key);
                if (item !== undefined) copy[key] = this.snapshotTlsValue(item, key !== 'passphrase');
            }
            return copy;
        }
        return value;
    }

    private createTlsConnection(options: RequestOptions, callback: (err: Error | null, socket: TLSSocket | null) => void): TLSSocket | null {
        const port = typeof options.port === 'string' ? parseInt(options.port) : options.port || 443;
        const host = options.hostname || options.host || 'localhost';
        const rejectUnauthorized = options.rejectUnauthorized ?? true;
        const servername = options.servername ?? host;
        let done = false;

        const finish = (err: Error | null, socket: TLSSocket | null = null) => {
            if (done) return;
            done = true;
            callback(err, socket);
        };

        try {
            const tlsSocket = connectSecureSocket({
                ...options,
                // ClientRequestArgs permits null for Node HTTP option parity,
                // while the TLS connector accepts only a string or undefined.
                path: options.path ?? undefined,
                port,
                host,
                servername,
                rejectUnauthorized,
                noDelay: true,
            });
            tlsSocket.once('secureConnect', () => finish(null, tlsSocket));
            tlsSocket.once('error', (err: Error) => finish(err));
            return tlsSocket;
        } catch (error) {
            queueMicrotask(() => finish(error instanceof Error ? error : new Error(String(error))));
            return null;
        }
    }
}

// Match node:http globalAgent (keepAlive on, 5s free-socket idle).
export const globalAgent = new Agent({
    keepAlive: true,
    scheduling: 'lifo',
    timeout: 5000,
});

// HTTPS Client Request

export interface HttpsClientRequest extends OutgoingMessageImpl, ClientRequestState<TLSSocket> {
    agent: HttpAgent | boolean;
    // Narrows both bases: OutgoingMessage allows any MessageSocket, the shared
    // client state is transport-generic; an https request is always TLS.
    socket: TLSSocket | null;
    onSocket(socket: TLSSocket): void;

    _options: RequestOptions;
    _callback: ((res: IncomingMessageImpl) => void) | null;
    _response: IncomingMessageImpl | null;
    _connect(): Promise<void>;
}

interface HttpsClientRequestConstructor {
    new (url: string | URL | RequestOptions, cb?: (res: IncomingMessageImpl) => void): HttpsClientRequest;
    (url: string | URL | RequestOptions, cb?: (res: IncomingMessageImpl) => void): HttpsClientRequest;
    prototype: HttpsClientRequest;
}

const HTTPS_CLIENT_HOOKS: ClientHooks<HttpsClientRequest> = {
    requestIdPrefix: 'https-fetch',
    waitForSecureConnect: true,
    createIncomingMessage: (socket) => new IncomingMessageImpl(socket),
    connect: (request) => connectSecureTransport(request, 443),
};

function initHttpsClientRequest(self: HttpsClientRequest, url: string | URL | RequestOptions, cb?: (res: IncomingMessageImpl) => void): void {
    OutgoingMessageImpl.call(self);
    initClientRequestState(self, cb);

    initializeClientRequest(
        self,
        url,
        () => 'https:',
        options => options.agent ?? globalAgent,
        agent => !!(agent && typeof agent === 'object' && agent.options?.keepAlive),
        validateRequestMethod,
        validateRequestPath,
    );
}

const HttpsClientRequest: HttpsClientRequestConstructor = function HttpsClientRequest(
    this: HttpsClientRequest | undefined,
    url: string | URL | RequestOptions,
    cb?: (res: IncomingMessageImpl) => void
) {
    const target: HttpsClientRequest = this ?? Object.create(HttpsClientRequest.prototype);
    initHttpsClientRequest(target, url, cb);
    return target;
} as HttpsClientRequestConstructor;

Object.setPrototypeOf(HttpsClientRequest, OutgoingMessageImpl);
HttpsClientRequest.prototype = Object.create(OutgoingMessageImpl.prototype);

installClientRequestMethods(HttpsClientRequest.prototype, HTTPS_CLIENT_HOOKS);

HttpsClientRequest.prototype._connect = function _connect(this: HttpsClientRequest): Promise<void> {
    if (this.agent && typeof this.agent === 'object' && typeof this.agent.addRequest === 'function') {
        return connectRequestWithAgent(this, HTTPS_CLIENT_HOOKS, this.agent as unknown as AgentLike<HttpsClientRequest>);
    }
    return connectRequest(this, HTTPS_CLIENT_HOOKS);
};

HttpsClientRequest.prototype.onSocket = function onSocket(this: HttpsClientRequest, socket: TLSSocket): void {
    this.socket = socket;
    this._transport = socket;
    this.emit('socket', socket);
};

HttpsClientRequest.prototype._cleanup = function _cleanup(this: HttpsClientRequest): void {
    if (releaseKeepAliveRequest(this, (agent, transport) => {
        agent.freeSocket(transport as unknown as Socket, { ...this._options, host: this.host });
    })) return;
    cleanupRequest(this);
};

Object.defineProperty(HttpsClientRequest.prototype, 'constructor', {
    value: HttpsClientRequest,
    writable: true,
    configurable: true,
});

flattenPrototype(HttpsClientRequest.prototype);

export function request(url: string | URL, options: RequestOptions, callback?: (res: IncomingMessageImpl) => void): HttpsClientRequest;
export function request(options: RequestOptions | string | URL, callback?: (res: IncomingMessageImpl) => void): HttpsClientRequest;
export function request(
    urlOrOptions: RequestOptions | string | URL,
    optionsOrCallback?: RequestOptions | ((res: IncomingMessageImpl) => void),
    callback?: (res: IncomingMessageImpl) => void,
): HttpsClientRequest {
    const args = normalizeClientRequestArgs<RequestOptions, IncomingMessageImpl>(
        urlOrOptions,
        optionsOrCallback,
        callback,
    );
    return new HttpsClientRequest(...args);
}

export function get(url: string | URL, options: RequestOptions, callback?: (res: IncomingMessageImpl) => void): HttpsClientRequest;
export function get(options: RequestOptions | string | URL, callback?: (res: IncomingMessageImpl) => void): HttpsClientRequest;
export function get(
    urlOrOptions: RequestOptions | string | URL,
    optionsOrCallback?: RequestOptions | ((res: IncomingMessageImpl) => void),
    callback?: (res: IncomingMessageImpl) => void,
): HttpsClientRequest {
    const req = (typeof urlOrOptions === 'string' || urlOrOptions instanceof URL) && optionsOrCallback && typeof optionsOrCallback === 'object'
        ? request(urlOrOptions, optionsOrCallback, callback)
        : request(urlOrOptions, optionsOrCallback as ((res: IncomingMessageImpl) => void) | undefined);
    req.end();
    return req;
}

// Re-exports from tls

export {
    TLSSocket,
    SecureContext,
    createSecureContext,
    getCiphers,
};
export type { PeerCertificate, TlsServerOptions };
export const METHODS = HTTP_METHODS;
export { STATUS_CODES };

// Default export

export default {
    Agent,
    globalAgent,
    METHODS,
    STATUS_CODES,
    Server,
    createServer,
    request,
    get,
    getAgent: () => globalAgent,
    TLSSocket,
    SecureContext,
    createSecureContext,
    getCiphers,
};
