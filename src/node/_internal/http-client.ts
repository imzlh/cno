import { encodeChunkedFrame, formatRequestHead } from '@cnojs/http/h1-frame';
import type { IncomingMessageTarget } from './server-request-stream';
import type { OutgoingHttpHeader, OutgoingHttpHeaders } from '../http/types';
import { Socket, type TcpNetConnectOpts } from '../net';
import { type TLSSocket, type TlsOptions, connect as tlsConnect } from '../tls';
import { arrayBufferBackedBytes, viewToUint8Array } from './buffer';
import { createAbortError } from './errors';
import { normalizeErrnoError } from './errno';
import {
    buildNodeUrl,
    captureNodeNetworkCallFrames,
    getNodeFetchHook,
    nextNodeRequestId,
    nodeTs,
    normalizeHeaderRecord,
    setupResponseParser,
} from './network-debug';
import {
    anyClientChannelActive,
    instrumentClientRequest,
    onClientRequestCreated,
    onClientRequestStart,
} from '../diagnostics_channel/builtins';

const dns = import.meta.use('dns');
const engine = import.meta.use('engine');
const algorithm = import.meta.use('algorithm');
const os = import.meta.use('os');
const timers = import.meta.use('timers');

type Uint8Array = globalThis.Uint8Array<ArrayBuffer>;

export interface ClientRequestOptions extends Pick<TcpNetConnectOpts,
    'lookup' | 'family' | 'hints' | 'localAddress' | 'localPort'
    | 'autoSelectFamily' | 'autoSelectFamilyAttemptTimeout'> {
    auth?: string | null;
    defaultPort?: number | string;
    headers?: OutgoingHttpHeaders | readonly string[];
    host?: string | null;
    hostname?: string | null;
    method?: string;
    path?: string | null;
    port?: number | string | null;
    protocol?: string | null;
    setDefaultHeaders?: boolean;
    setHost?: boolean;
    signal?: AbortSignal;
    socketPath?: string;
    timeout?: number;
    ca?: TlsOptions['ca'];
    cert?: TlsOptions['cert'];
    key?: TlsOptions['key'];
    rejectUnauthorized?: boolean;
    servername?: string;
    ciphers?: string;
}

function applyClientHeaders(request: ClientRequestState, defaultPort: number | string): void {
    const { headers, auth, path, port, setHost, setDefaultHeaders } = request._options;
    if (Array.isArray(headers)) {
        for (let index = 0; index < headers.length; index += 2) {
            request.setHeader(headers[index], headers[index + 1]);
        }
        return;
    }
    if (headers) {
        for (const [key, value] of Object.entries(headers)) {
            if (value !== undefined) request.setHeader(key, value);
        }
    }
    const includeHost = setHost === undefined ? setDefaultHeaders !== false : setHost;
    if (includeHost && !request.hasHeader('host')) {
        let host = request.host;
        if (request.method === 'CONNECT' && path) {
            host = request.path;
        } else {
            if (!host.startsWith('[') && isIPv6Literal(host)) host = `[${host}]`;
            if (port && Number(port) !== defaultPort) host += `:${port}`;
        }
        request.setHeader('Host', host);
    }
    if (auth && !request.hasHeader('authorization')) {
        request.setHeader('Authorization', `Basic ${Buffer.from(auth).toString('base64')}`);
    }
}

type ClientTransport = Socket | TLSSocket;
type ClientEventListener = { bivarianceHack(...args: unknown[]): unknown }['bivarianceHack'];
// Bivariance lets each client retain its concrete IncomingMessage callback type.
type ClientResponseCallback = { bivarianceHack(res: IncomingMessageTarget): void }['bivarianceHack'];

export interface ClientRequestState<TTransport extends ClientTransport = ClientTransport> {
    aborted: boolean;
    destroyed: boolean;
    host: string;
    protocol: string;
    method: string;
    path: string;
    socket: TTransport | null;
    /** Node exposes the IncomingMessage as `req.res` once the response arrives. */
    res?: IncomingMessageTarget | null;
    writableEnded: boolean;
    writableFinished: boolean;
    finished: boolean;
    headersSent: boolean;
    _options: ClientRequestOptions;
    _callback: ClientResponseCallback | null;
    _aborted: boolean;
    _closeEmitted?: boolean;
    _timeoutId: number | null;
    _requestBody: Uint8Array[];
    _bodySent: boolean;
    _requestId: string;
    _requestCallFrames: ReturnType<typeof captureNodeNetworkCallFrames>;
    _abortHandler: (() => void) | null;
    _streamedBeforeEnd: boolean;
    _sendChain: Promise<void>;
    _chunkedEncoding: boolean;
    _headerFlushStarted: boolean;
    _responseReaderStarted?: boolean;
    _header: string | null;
    outputData: Array<{ data: string }>;
    _connectPromise: Promise<void> | null;
    _streamErrored: boolean;
    _transport: TTransport | null;
    _transportCleanup: (() => void) | null;
    abort(): void;
    setTimeout(timeout: number, callback?: () => void): this;
    _cleanup(): void;
    setHeader(name: string, value: OutgoingHttpHeader): this;
    hasHeader(name: string): boolean;
    getHeader(name: string): OutgoingHttpHeader | undefined;
    getHeaders(): OutgoingHttpHeaders;
    _formatHeaders(): string;
    _implicitHeader(): void;
    emit<E extends string | symbol>(event: E, ...args: unknown[]): boolean;
    once<E extends string | symbol>(event: E, listener: ClientEventListener): this;
    on<E extends string | symbol>(event: E, listener: ClientEventListener): this;
    off<E extends string | symbol>(event: E, listener: ClientEventListener): this;
}

export function initializeClientRequest<
    TOptions extends ClientRequestOptions,
    TAgent extends boolean | { defaultPort?: number },
    TRequest extends ClientRequestState & {
        _options: TOptions;
        agent: TAgent;
        shouldKeepAlive: boolean;
    },
>(
    request: TRequest,
    url: string | URL | TOptions,
    protocol: (options: TOptions) => string,
    resolveAgent: (options: TOptions) => TAgent,
    agentKeepsAlive: (agent: TAgent) => boolean,
    validateMethod: (method: string) => void,
    validatePath: (path: string) => void,
): void {
    const options = request._options = typeof url === 'string' || url instanceof URL
        ? mergeUrlOptions<TOptions>(url)
        : normalizeRequestOptions(url);

    if (options.method !== undefined) validateMethod(options.method);
    request.method = options.method?.toUpperCase() || 'GET';
    request.path = options.path || '/';
    validatePath(request.path);
    request.host = options.hostname || options.host || 'localhost';
    request.protocol = protocol(options);
    request.agent = resolveAgent(options);

    const defaultPort = options.defaultPort || (typeof request.agent === 'object' && request.agent.defaultPort);
    applyClientHeaders(request, defaultPort || (request.protocol === 'https:' ? 443 : 80));
    applyRequestCommonOptions(request);
    request.shouldKeepAlive = agentKeepsAlive(request.agent);

    if (anyClientChannelActive()) {
        instrumentClientRequest(request);
        if (onClientRequestCreated.hasSubscribers) {
            onClientRequestCreated.publish({ request });
        }
    }
}

export interface ClientHooks<TRequest extends ClientRequestState = ClientRequestState> {
    requestIdPrefix: string;
    waitForSecureConnect?: boolean;
    createIncomingMessage(socket: TRequest['socket']): IncomingMessageTarget;
    connect(request: TRequest): Promise<RequestTransport<TRequest>>;
}

interface ClientRequestMethods<TRequest extends ClientRequestState> {
    write(this: TRequest, chunk: unknown, encodingOrCb?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void): boolean;
    end(this: TRequest, chunk?: unknown, encodingOrCb?: BufferEncoding | (() => void), cb?: () => void): TRequest;
    abort(this: TRequest): void;
    destroy(this: TRequest, error?: Error): TRequest;
    setTimeout(this: TRequest, timeout: number, callback?: () => void): TRequest;
    _implicitHeader(this: TRequest): void;
}

export function installClientRequestMethods<TRequest extends ClientRequestState>(
    prototype: ClientRequestMethods<TRequest>,
    hooks: ClientHooks<TRequest>,
): void {
    prototype.write = function write(this: TRequest, chunk, encodingOrCb, cb) {
        return writeRequest(this, chunk, encodingOrCb, cb, hooks);
    };
    prototype.end = function end(this: TRequest, chunk, encodingOrCb, cb) {
        if (!this.writableEnded && onClientRequestStart.hasSubscribers) {
            onClientRequestStart.publish({ request: this });
        }
        return endRequest(this, chunk, encodingOrCb, cb, hooks);
    };
    prototype.abort = function abort(this: TRequest) {
        abortRequest(this);
    };
    prototype.destroy = function destroy(this: TRequest, error) {
        return destroyRequest(this, error);
    };
    prototype.setTimeout = function setTimeout(this: TRequest, timeout, callback) {
        return setRequestTimeout(this, timeout, callback);
    };
    prototype._implicitHeader = function _implicitHeader(this: TRequest) {
        this._header = formatClientRequestHeader(this);
    };
}

type RequestTransport<TRequest extends ClientRequestState> = NonNullable<TRequest['_transport']>;
export type AgentLike<TRequest extends ClientRequestState> = {
    addRequest(req: TRequest, options: TRequest['_options']): void;
};
type MaybeSecureTransport = ClientTransport & {
    encrypted?: boolean;
    _handshakeComplete?: boolean;
};

const CHUNKED_TRAILER = engine.encodeString('0\r\n\r\n');
function destroyTransportQuietly(transport: { destroy(): unknown }): void {
    try {
        transport.destroy();
    } catch {
        // Best-effort cleanup for aborted or unhandled HTTP sockets.
    }
}

function destroyIncompleteResponse(res: IncomingMessageTarget, error: Error): void {
    if (res.complete || res.destroyed) return;
    if (res.errored == null) res.errored = error;
    if (!res.aborted) {
        res.aborted = true;
        try {
            res.emit?.('aborted');
        } catch {
            // Keep error propagation on the normalized request error path.
        }
    }
    res.destroy(res.listenerCount?.('error') ? error : undefined);
}

export function initClientRequestState(self: ClientRequestState, cb?: ClientResponseCallback): void {
    self.aborted = false;
    self.destroyed = false;
    self.host = 'localhost';
    self.protocol = 'http:';
    self.method = 'GET';
    self.path = '/';

    self.socket = null;
    self.res = null;
    self._callback = cb || null;
    self._aborted = false;
    self._closeEmitted = false;
    self._timeoutId = null;
    self._requestBody = [];
    self._bodySent = false;
    self._requestId = '';
    self._requestCallFrames = captureNodeNetworkCallFrames();
    self._abortHandler = null;
    self._streamedBeforeEnd = false;
    self._sendChain = Promise.resolve();
    self._chunkedEncoding = false;
    self._headerFlushStarted = false;
    self._responseReaderStarted = false;
    self._header = null;
    self.outputData = [];
    self._connectPromise = null;
    self._streamErrored = false;
    self._transport = null;
    self._transportCleanup = null;
}

export function emitRequestClose<TRequest extends ClientRequestState>(request: TRequest): void {
    if (request._closeEmitted) return;
    request._closeEmitted = true;
    request.emit('close');
}

export function releaseKeepAliveRequest<
    TRequest extends ClientRequestState & { _response: IncomingMessageTarget | null },
    TAgent extends { options: { keepAlive?: boolean } },
>(
    request: TRequest & { agent: TAgent | boolean },
    freeSocket: (agent: TAgent, transport: NonNullable<TRequest['_transport']>) => void,
): boolean {
    const transport = request._transport;
    const agent = request.agent;
    if (transport
        && !request._aborted
        && request._response?.complete
        && agent
        && typeof agent === 'object'
        && agent.options.keepAlive
        && String(request._response.headers.connection ?? '').toLowerCase() !== 'close'
        && String(request.getHeader('connection') ?? '').toLowerCase() !== 'close') {
        releaseRequestTransport(request);
        if (transport.timeout) transport.setTimeout(0);
        freeSocket(agent, transport);
        queueMicrotask(() => emitRequestClose(request));
        return true;
    }
    return false;
}

export function applyRequestCommonOptions(self: ClientRequestState): void {
    if (self._options.timeout) self.setTimeout(self._options.timeout);
    const signal = self._options.signal;
    if (!signal) return;
    // Defer a pre-aborted signal so callers can attach error/close listeners.
    if (signal.aborted) {
        queueMicrotask(() => abortRequestWithSignal(self));
        return;
    }
    self._abortHandler = () => abortRequestWithSignal(self);
    signal.addEventListener('abort', self._abortHandler, { once: true });
}

function abortRequestWithSignal(request: ClientRequestState): void {
    if (request._aborted || request.destroyed) return;
    // Only legacy abort() sets public `aborted`; signals report AbortError.
    request._aborted = true;
    request.destroyed = true;
    const transport = request._transport;
    const response = request.res;
    cleanupRequest(request, false);
    request.emit('error', createAbortError());
    if (transport && response) destroyIncompleteResponse(response, socketResetError());
    emitRequestClose(request);
}

export function splitHostPort(host: string | null | undefined): { hostname?: string; port?: string } {
    if (!host) return {};
    if (host.startsWith('[')) {
        const end = host.indexOf(']');
        if (end !== -1) {
            const hostname = host.slice(1, end);
            const rest = host.slice(end + 1);
            return rest.startsWith(':') ? { hostname, port: rest.slice(1) } : { hostname };
        }
    }
    const firstColon = host.indexOf(':');
    if (firstColon !== -1 && firstColon === host.lastIndexOf(':')) {
        return { hostname: host.slice(0, firstColon), port: host.slice(firstColon + 1) };
    }
    return { hostname: host };
}

export function normalizeRequestOptions<T extends ClientRequestOptions>(options: T): T {
    if (options.hostname || !options.host) return options;
    const parsed = splitHostPort(options.host);
    return {
        ...options,
        hostname: parsed.hostname ?? options.host,
        port: options.port ?? parsed.port,
    };
}

export function mergeUrlOptions<T extends ClientRequestOptions>(url: string | URL, options?: T): T {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    const merged = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        auth: parsed.username || parsed.password ? `${parsed.username}:${parsed.password}` : undefined,
        ...options,
    } as T;
    if (parsed.protocol === 'http:' && typeof merged.method === 'string' && merged.method.toUpperCase() === 'CONNECT'
        && options && !Object.hasOwn(options, 'path') && merged.path?.startsWith('/')) {
        merged.path = merged.path.slice(1) || '/';
    }
    return normalizeRequestOptions(merged);
}

export function normalizeClientRequestArgs<T extends ClientRequestOptions, TResponse>(
    urlOrOptions: T | string | URL,
    optionsOrCallback?: T | ((response: TResponse) => void),
    callback?: (response: TResponse) => void,
): [T | string | URL, ((response: TResponse) => void) | undefined] {
    if ((typeof urlOrOptions === 'string' || urlOrOptions instanceof URL)
        && optionsOrCallback
        && typeof optionsOrCallback === 'object') {
        return [mergeUrlOptions(urlOrOptions, optionsOrCallback), callback];
    }
    return [urlOrOptions, optionsOrCallback as ((response: TResponse) => void) | undefined];
}

export function encodeRequestChunk(chunk: unknown, encoding?: BufferEncoding): Uint8Array {
    if (typeof chunk === 'string') return Buffer.from(chunk, encoding || 'utf8') as Uint8Array;
    if (typeof chunk === 'number' && Number.isInteger(chunk) && chunk >= 0 && chunk <= 255) {
        return Uint8Array.of(chunk);
    }
    if (chunk instanceof Uint8Array) return chunk as Uint8Array;
    if (ArrayBuffer.isView(chunk)) {
        return viewToUint8Array(chunk) as Uint8Array;
    }
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    return Buffer.from(String(chunk ?? ''), encoding || 'utf8') as Uint8Array;
}

function resolvePort(port: number | string | null | undefined, fallback: number): number {
    return port ? Number(port) : fallback;
}

function isIPv6Literal(host: string): boolean {
    return (host.startsWith('[') && host.endsWith(']')) || (host.match(/:/g)?.length ?? 0) > 1;
}

function hostForLookup(host: string): string {
    return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

export async function lookupRequestHost(options: ClientRequestOptions, hostname: string, isIPv6: boolean): Promise<{ ip: string; family?: number }> {
    const lookup = options.lookup;
    if (lookup) {
        return await new Promise((resolve, reject) => {
            lookup(hostname, { family: isIPv6 ? 6 : 4 }, (err, address, family) => {
                if (err) {
                    reject(err);
                    return;
                }
                if (typeof address !== 'string') {
                    reject(Object.assign(new Error('Invalid address returned by lookup'), { code: 'EAI_FAIL' }));
                    return;
                }
                resolve({ ip: address, family });
            });
        });
    }

    const addrs = await dns.resolve(hostname, { family: isIPv6 ? os.AF_INET6 : os.AF_INET });
    if (!addrs?.length) throw new Error(`DNS resolution failed for ${hostname}`);
    return addrs.find((item: CModuleDNS.ResolvedAddress) => item.family === (isIPv6 ? 6 : 4)) || addrs[0];
}

async function connectSocket(host: string, port: number, request: ClientRequestState): Promise<Socket> {
    const socket = new Socket();
    await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            socket.off('connect', onConnect);
            socket.off('error', onError);
            socket.off('close', onClose);
            request.off('close', onClose);
        };
        const onConnect = () => {
            cleanup();
            resolve();
        };
        const onError = (err: Error) => {
            cleanup();
            destroyTransportQuietly(socket);
            reject(err);
        };
        const onClose = () => onError(socketResetError());
        socket.once('connect', onConnect);
        socket.once('error', onError);
        socket.once('close', onClose);
        request.once('close', onClose);
        try {
            socket.connect(port, host);
        } catch (error) {
            onError(normalizeErrnoError(error));
        }
    });
    socket.setNoDelay(true);
    return socket;
}

export async function connectPlainTransport<TRequest extends ClientRequestState>(request: TRequest, fallbackPort = 80): Promise<Socket> {
    const port = resolvePort(request._options.port, fallbackPort);
    const lookupHost = hostForLookup(request.host);
    const addr = await lookupRequestHost(request._options, lookupHost, isIPv6Literal(request.host));
    if (request._aborted || request.destroyed) throw socketResetError();
    return await connectSocket(addr.ip, port, request);
}

export async function connectSecureTransport<TRequest extends ClientRequestState>(request: TRequest, fallbackPort = 443): Promise<TLSSocket> {
    const port = resolvePort(request._options.port, fallbackPort);
    const lookupHost = hostForLookup(request.host);
    const rejectUnauthorized = request._options.rejectUnauthorized ?? true;
    // tls's SecureContext falls back to the platform trust store when `ca` is
    // absent, so leave it undefined and let that path run.
    const ca = request._options.ca;

    const tlsSocket = tlsConnect(port, lookupHost, {
        lookup: request._options.lookup,
        servername: request._options.servername ?? lookupHost,
        rejectUnauthorized,
        ca,
        cert: request._options.cert,
        key: request._options.key,
        ciphers: request._options.ciphers,
        noDelay: true,
    });

    await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            timers.clearTimeout(timeout);
            tlsSocket.off('secureConnect', onConnect);
            tlsSocket.off('error', onError);
            tlsSocket.off('close', onClose);
            request.off('close', onClose);
        };
        const fail = (error: Error) => {
            cleanup();
            destroyTransportQuietly(tlsSocket);
            reject(error);
        };
        const timeout = timers.setTimeout(() => {
            fail(new Error('TLS handshake timeout'));
        }, 10000);
        const onConnect = () => {
            if (rejectUnauthorized && !tlsSocket.authorized) {
                fail(tlsSocket.authorizationError ?? new Error('Certificate verification failed'));
                return;
            }
            cleanup();
            resolve();
        };
        const onError = (err: Error) => fail(err);
        const onClose = () => fail(socketResetError());
        tlsSocket.once('secureConnect', onConnect);
        tlsSocket.once('error', onError);
        tlsSocket.once('close', onClose);
        request.once('close', onClose);
    });

    return tlsSocket;
}

export function releaseRequestTransport<TRequest extends ClientRequestState>(request: TRequest): void {
    if (request._timeoutId) {
        timers.clearTimeout(request._timeoutId);
        request._timeoutId = null;
    }
    if (request._abortHandler && request._options.signal) {
        request._options.signal.removeEventListener('abort', request._abortHandler);
        request._abortHandler = null;
    }
    request._transportCleanup?.();
    request._transport = null;
    request._connectPromise = null;
    request._requestBody.length = 0;
}

function findHeaderEnd(data: Uint8Array): number {
    for (let i = 3; i < data.byteLength; i++) {
        if (data[i - 3] === 13 && data[i - 2] === 10 && data[i - 1] === 13 && data[i] === 10) {
            return i + 1;
        }
    }
    return -1;
}

function writeToTransport(transport: ClientTransport, data: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
        transport.write(data, (err?: Error | null) => {
            if (err) reject(err);
            else resolve();
        });
    });
}

function assignRequestTransport<TRequest extends ClientRequestState>(request: TRequest, transport: RequestTransport<TRequest>): void {
    request._transport = transport;
    request.socket = transport;
}

function waitForSecureConnectIfNeeded(transport: ClientTransport, hooks: ClientHooks): Promise<void> {
    if (!hooks.waitForSecureConnect) return Promise.resolve();
    const secure = transport as MaybeSecureTransport;
    if (secure.destroyed) return Promise.reject(socketResetError());
    if (secure.encrypted !== true || secure._handshakeComplete === true) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            secure.off('secureConnect', onSecure);
            secure.off('error', onError);
            secure.off('close', onClose);
        };
        const onSecure = () => {
            cleanup();
            resolve();
        };
        const onError = (error: unknown) => {
            cleanup();
            reject(error instanceof Error ? error : new Error(String(error)));
        };
        const onClose = () => onError(socketResetError());
        secure.once('secureConnect', onSecure);
        secure.once('error', onError);
        secure.once('close', onClose);
    });
}

export function connectRequest<TRequest extends ClientRequestState>(request: TRequest, hooks: ClientHooks<TRequest>): Promise<void> {
    if (request._connectPromise) return request._connectPromise;
    request._connectPromise = (async () => {
        request._requestId = request._requestId || nextNodeRequestId(hooks.requestIdPrefix);

        const transport = await hooks.connect(request);
        if (request._aborted || request.destroyed) {
            destroyTransportQuietly(transport);
            throw new Error('Request aborted');
        }

        assignRequestTransport(request, transport);
        request.emit('socket', request.socket);
    })();
    return request._connectPromise;
}

export function connectRequestWithAgent<TRequest extends ClientRequestState>(request: TRequest, hooks: ClientHooks<TRequest>, agent: AgentLike<TRequest>): Promise<void> {
    if (request._connectPromise) return request._connectPromise;
    request._connectPromise = (async () => {
        request._requestId = request._requestId || nextNodeRequestId(hooks.requestIdPrefix);
        const agentOptions = {
            ...request._options,
            // Use the effective host for the Agent pool identity. URL requests
            // commonly provide `hostname` without an explicit `host`.
            host: request.host,
            hostname: request._options.hostname ?? request.host,
        };
        const transport = await new Promise<RequestTransport<TRequest>>((resolve, reject) => {
            const cleanup = () => {
                request.off('socket', onSocket);
                request.off('error', onError);
                request.off('close', onClose);
            };
            const onSocket = (socket: RequestTransport<TRequest>) => {
                cleanup();
                if (!request._transport) assignRequestTransport(request, socket);
                resolve(request._transport || socket);
            };
            const onError = (error: Error) => {
                cleanup();
                reject(error);
            };
            const onClose = () => onError(socketResetError());
            request.once('socket', onSocket);
            request.once('error', onError);
            request.once('close', onClose);
            try {
                agent.addRequest(request, agentOptions);
            } catch (error) {
                cleanup();
                reject(error);
            }
        });
        if (request._aborted || request.destroyed) {
            destroyTransportQuietly(transport);
            throw new Error('Request aborted');
        }
        await waitForSecureConnectIfNeeded(transport, hooks);
    })();
    return request._connectPromise;
}

export function ensureRequestConnected<TRequest extends ClientRequestState>(request: TRequest, hooks: ClientHooks<TRequest>): Promise<void> {
    if (request._aborted || request.destroyed) return Promise.reject(socketResetError());
    const agent = (request as TRequest & { agent?: unknown }).agent;
    if (agent && typeof agent === 'object' && typeof (agent as AgentLike<TRequest>).addRequest === 'function') {
        return connectRequestWithAgent(request, hooks, agent as AgentLike<TRequest>);
    }
    return connectRequest(request, hooks);
}

export async function sendRequestLine<TRequest extends ClientRequestState>(request: TRequest): Promise<void> {
    const transport = request._transport;
    if (!transport) return;
    const fetchHook = getNodeFetchHook();

    try {
        fetchHook?.onRequest?.({
            requestId: request._requestId,
            timestamp: nodeTs(),
            url: buildNodeUrl(request.protocol, request.host, request.path),
            method: request.method,
            headers: normalizeHeaderRecord(request.getHeaders()),
            postData: undefined,
            callFrames: request._requestCallFrames,
            resourceType: 'Fetch',
        });
    } catch {}

    // Same pure head framing as HttpRequestBuilder / HTTPS implicit header.
    await writeToTransport(
        transport,
        engine.encodeString(formatClientRequestHeader(request)),
    );
    request.headersSent = true;
}

/** Node `_header` string: request-line + formatted headers + blank line. */
export function formatClientRequestHeader<TRequest extends ClientRequestState>(request: TRequest): string {
    // Node injects Connection on the wire without exposing it via getHeader().
    let extra = '';
    if (request._options.setDefaultHeaders !== false && !request.hasHeader('connection')) {
        const agent = (request as TRequest & { agent?: unknown; shouldKeepAlive?: boolean }).agent;
        const keepAlive = !!(
            agent &&
            typeof agent === 'object' &&
            (agent as { options?: { keepAlive?: boolean } }).options?.keepAlive
        );
        const flag = (request as TRequest & { shouldKeepAlive?: boolean }).shouldKeepAlive;
        const useKeepAlive = flag !== undefined ? flag : keepAlive;
        extra = `Connection: ${useKeepAlive ? 'keep-alive' : 'close'}\r\n`;
    }
    return formatRequestHead(request.method, request.path, '1.1', request._formatHeaders() + extra);
}

export function markRequestFinished<TRequest extends ClientRequestState>(request: TRequest): void {
    if (request.writableFinished || request.destroyed) return;
    request.writableEnded = true;
    request.writableFinished = true;
    request.finished = true;
    request._requestBody.length = 0;
    request.emit('finish');
}

export async function doBufferedRequest<TRequest extends ClientRequestState>(request: TRequest, hooks: ClientHooks<TRequest>): Promise<void> {
    const fetchHook = getNodeFetchHook();
    try {
        await ensureRequestConnected(request, hooks);
        if (!request._transport) return;

        const bodyLength = request._requestBody.reduce((sum, chunk) => sum + chunk.length, 0);

        if (request.hasHeader('transfer-encoding') && String(request.getHeader('transfer-encoding')).toLowerCase().includes('chunked')) {
            await sendRequestLine(request);
            if (bodyLength > 0) {
                const requestBody = Buffer.concat(request._requestBody);
                await writeToTransport(request._transport, encodeChunkedFrame(requestBody as Uint8Array));
            }
            await writeToTransport(request._transport, CHUNKED_TRAILER);
            request._bodySent = true;
            markRequestFinished(request);
            readResponse(request, hooks);
            return;
        }

        if (
            !request.hasHeader('content-length') &&
            !request.hasHeader('transfer-encoding') &&
            (bodyLength > 0 || request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH')
        ) {
            request.setHeader('Content-Length', bodyLength);
        }

        await sendRequestLine(request);
        for (const chunk of request._requestBody) {
            await writeToTransport(request._transport, chunk);
        }
        request._bodySent = true;
        markRequestFinished(request);
        readResponse(request, hooks);
    } catch (err) {
        const normalized = normalizeErrnoError(err);
        try {
            fetchHook?.onFinished?.({
                requestId: request._requestId,
                timestamp: nodeTs(),
                success: false,
                errorText: String(normalized.message ?? normalized),
            });
        } catch {}
        failRequest(request, normalized);
    }
}

export async function streamChunk<TRequest extends ClientRequestState>(request: TRequest, data: Uint8Array, hooks: ClientHooks<TRequest>): Promise<void> {
    if (request._streamErrored) return;
    await startRequestHeaders(request, hooks);

    if (!request._transport) return;
    if (request._chunkedEncoding) {
        await writeToTransport(request._transport, encodeChunkedFrame(data));
        return;
    }
    await writeToTransport(request._transport, data);
}

export async function finishStreaming<TRequest extends ClientRequestState>(request: TRequest, hooks: ClientHooks<TRequest>): Promise<void> {
    await startRequestHeaders(request, hooks);
    if (request._transport && request._chunkedEncoding) {
        await writeToTransport(request._transport, CHUNKED_TRAILER);
    }
    request._bodySent = true;
    markRequestFinished(request);
    readResponse(request, hooks);
}

async function startRequestHeaders<TRequest extends ClientRequestState>(request: TRequest, hooks: ClientHooks<TRequest>): Promise<void> {
    if (request._headerFlushStarted) return;
    request._headerFlushStarted = true;
    request._chunkedEncoding = !request.hasHeader('content-length') && !request.hasHeader('transfer-encoding');
    if (request._chunkedEncoding) request.setHeader('Transfer-Encoding', 'chunked');
    await ensureRequestConnected(request, hooks);
    if (!request._transport) return;
    await sendRequestLine(request);
}

export async function flushRequestHeaders<TRequest extends ClientRequestState>(request: TRequest, hooks: ClientHooks<TRequest>): Promise<void> {
    await startRequestHeaders(request, hooks);
    // Expect: 100-continue needs a reader before the request body is sent.
    readResponse(request, hooks);
}

/** True when the caller asked for the 100-continue handshake. */
export function expectsContinue(request: ClientRequestState): boolean {
    return String(request.getHeader('expect') ?? '').toLowerCase().includes('100-continue');
}

/**
 * Kick off the early head flush for Expect: 100-continue, reporting a failure
 * the same way the normal send path does. Called from the ClientRequest
 * constructor, so it must never throw synchronously into user code.
 */
export function startContinueHandshake<TRequest extends ClientRequestState>(request: TRequest, hooks: ClientHooks<TRequest>): void {
    request._sendChain = request._sendChain
        .then(() => flushRequestHeaders(request, hooks))
        .catch((err) => failRequest(request, err));
}

export function readResponse<TRequest extends ClientRequestState>(request: TRequest, hooks: ClientHooks<TRequest>): void {
    if (!request._transport) return;
    // Header flushing and body completion share one response parser.
    if (request._responseReaderStarted) return;
    request._responseReaderStarted = true;
    const res = hooks.createIncomingMessage(request.socket);
    const isConnect = request.method === 'CONNECT';
    let connectResponse: IncomingMessageTarget | null = null;
    let upgradeResponse: IncomingMessageTarget | null = null;
    const { parser, finish } = setupResponseParser<IncomingMessageTarget>({
        requestId: request._requestId,
        protocol: request.protocol,
        host: request.host,
        path: request.path,
        res,
        getHeaders: () => request.getHeaders(),
        onResponse: (response) => {
            (request as TRequest & { _response?: IncomingMessageTarget | null })._response = response;
            request.res = response;
            request.emit('response', response);
            if (request._callback) request._callback(response);
        },
        onInformation: (info) => {
            if (info.statusCode === 100) request.emit('continue');
            request.emit('information', info);
        },
        onConnect: (response) => {
            connectResponse = response;
        },
        onUpgrade: (response) => {
            upgradeResponse = response;
        },
        onComplete: () => request._cleanup(),
        connectMode: isConnect,
        skipBody: request.method === 'HEAD',
    });

    let pending: Uint8Array | null = null;
    let failed = false;
    const transport = request._transport;
    const formatParseError = (
        result: Pick<CModuleHTTP.ParserExecuteResult, 'name' | 'reason'> | undefined,
        fallback: string,
    ): string => {
        const detail = result?.reason ?? result?.name;
        return detail ? `${fallback}: ${detail}` : fallback;
    };
    const failResponse = (message: string, error?: Error) => {
        if (failed) return;
        failed = true;
        const normalized = normalizeErrnoError(error ?? Object.assign(new Error(message), { code: 'ECONNRESET' }), 'read');
        const reportError = !request._aborted && !request.destroyed;
        request.destroyed = true;
        destroyIncompleteResponse(res, normalized);
        if (reportError) request.emit('error', normalized);
        finish(false, String(normalized.message ?? normalized));
        request._cleanup();
    };
    const emitConnect = (head: Uint8Array) => {
        if (failed) return;
        failed = true;
        releaseRequestTransport(request);
        finish(true);
        const socket = transport;
        const handled = request.emit('connect', connectResponse ?? res, socket, Buffer.from(head));
        if (!handled) {
            destroyTransportQuietly(socket);
        }
    };
    const emitUpgrade = (head: Uint8Array) => {
        if (failed) return;
        failed = true;
        releaseRequestTransport(request);
        finish(true);
        const socket = transport;
        const headBuffer = Buffer.from(head);
        queueMicrotask(() => {
            const handled = request.emit('upgrade', upgradeResponse ?? res, socket, headBuffer);
            if (!handled) {
                destroyTransportQuietly(socket);
            }
        });
    };

    const onData = (chunk: Uint8Array) => {
        let toParse = chunk;
        if (pending) {
            const combined = arrayBufferBackedBytes(algorithm.bytesConcat([pending, chunk]));
            pending = null;
            toParse = combined;
        }
        if (isConnect) {
            const headerEnd = findHeaderEnd(toParse);
            if (headerEnd === -1) {
                pending = new Uint8Array(toParse);
                return;
            }
            const head = new Uint8Array(toParse.subarray(headerEnd));
            const headerBytes = toParse.subarray(0, headerEnd);
            const result = parser.execute(new Uint8Array(headerBytes).buffer);
            if (result.errno !== 0) {
                failResponse(formatParseError(result, 'HTTP parse error'));
                return;
            }
            emitConnect(head);
            return;
        }
        const result = parser.execute(new Uint8Array(toParse).buffer);
        const consumed = result.bytesConsumed;
        if (result.name === 'HPE_PAUSED_UPGRADE') {
            const head = consumed !== undefined && consumed < toParse.byteLength
                ? new Uint8Array(toParse.subarray(consumed))
                : new Uint8Array(0);
            emitUpgrade(head);
            return;
        }
        if (result.errno !== 0) {
            failResponse(formatParseError(result, 'HTTP parse error'));
            return;
        }
        if (consumed !== undefined && consumed < toParse.byteLength) {
            pending = new Uint8Array(toParse.subarray(consumed));
        }
    };
    const finishAtEof = () => {
        if (!res.complete) {
            const result = parser.finish();
            if (result.errno !== 0) {
                failResponse(formatParseError(result, 'HTTP parse error'));
                return;
            }
        }
        if (!res.complete) {
            failResponse('socket hang up');
            return;
        }
        request._cleanup();
    };
    const onError = (err: Error) => {
        failResponse(err.message, err);
    };
    const onTimeout = () => {
        if (request.res === res && !res.complete) res.emit?.('timeout');
    };
    const onResponseClose = () => {
        if (failed || res.complete || request._transport !== transport) return;
        failed = true;
        request.destroyed = true;
        finish(false, 'response aborted');
        cleanupRequest(request);
    };

    request._transportCleanup = () => {
        transport.off('data', onData);
        transport.off('end', finishAtEof);
        transport.off('close', finishAtEof);
        transport.off('error', onError);
        transport.off('timeout', onTimeout);
        res.off('close', onResponseClose);
        request._transportCleanup = null;
    };

    res.once('close', onResponseClose);
    transport.on('data', onData);
    transport.on('end', finishAtEof);
    transport.on('close', finishAtEof);
    transport.on('error', onError);
    transport.on('timeout', onTimeout);
}

export function writeRequest<TRequest extends ClientRequestState>(request: TRequest, chunk: unknown, encodingOrCb?: BufferEncoding | ((err?: Error) => void), cb?: (err?: Error) => void, hooks?: ClientHooks<TRequest>): boolean {
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
    if (!hooks) throw new Error('Client hooks are required to write request data');
    if (request.writableEnded || request._bodySent) {
        const err = Object.assign(new Error(request.writableEnded ? 'write after end' : 'Request body already sent'), {
            code: request.writableEnded ? 'ERR_STREAM_WRITE_AFTER_END' : 'ERR_HTTP_REQUEST_BODY_SENT',
        });
        callback?.(err);
        queueMicrotask(() => request.emit('error', err));
        return false;
    }

    const data = encodeRequestChunk(chunk, encoding);
    request._streamedBeforeEnd = true;
    request._sendChain = request._sendChain
        .then(() => streamChunk(request, data, hooks))
        .then(() => callback?.(), (err) => {
            failRequest(request, err);
            callback?.(normalizeErrnoError(err));
        });

    return true;
}

export function endRequest<TRequest extends ClientRequestState>(request: TRequest, chunk: unknown, encodingOrCb: BufferEncoding | (() => void) | undefined, cb: (() => void) | undefined, hooks: ClientHooks<TRequest>): TRequest {
    let callback: (() => void) | undefined;
    let finalChunk = chunk;
    if (typeof finalChunk === 'function') {
        callback = finalChunk as () => void;
        finalChunk = undefined;
    } else if (typeof encodingOrCb === 'function') {
        callback = encodingOrCb;
    } else if (typeof cb === 'function') {
        callback = cb;
    }

    if (request.writableEnded) {
        callback?.();
        return request;
    }

    // A flushed head has already committed the framing.
    if (request._streamedBeforeEnd || request._headerFlushStarted) {
        if (finalChunk !== undefined) {
            const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
            const data = encodeRequestChunk(finalChunk, encoding);
            request._sendChain = request._sendChain.then(() => streamChunk(request, data, hooks));
        }
        request.writableEnded = true;
        request._sendChain = request._sendChain.then(() => finishStreaming(request, hooks)).then(() => callback?.(), (err) => {
            failRequest(request, err);
            callback?.();
        });
        return request;
    }

    if (finalChunk !== undefined) {
        const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
        request._requestBody.push(encodeRequestChunk(finalChunk, encoding));
    }

    request.writableEnded = true;
    doBufferedRequest(request, hooks).then(() => callback?.()).catch((err) => {
        if (!request._aborted) request.emit('error', normalizeErrnoError(err));
        callback?.();
    });
    return request;
}

export function abortRequest<TRequest extends ClientRequestState>(request: TRequest): void {
    if (request._aborted || request.destroyed) return;
    request._aborted = true;
    request.aborted = true;
    request.destroyed = true;
    request.emit('abort');
    const inFlight = request.headersSent && !request.res;
    const transport = request._transport;
    const response = request.res;
    cleanupRequest(request, false);
    if (inFlight) request.emit('error', socketResetError());
    if (transport && response) destroyIncompleteResponse(response, socketResetError());
    emitRequestClose(request);
}

export function destroyRequest<TRequest extends ClientRequestState>(request: TRequest, error?: Error): TRequest {
    if (request.destroyed) return request;
    const inFlight = request.headersSent && !request.res;
    request.destroyed = true;
    const transport = request._transport;
    const response = request.res;
    cleanupRequest(request, false);
    if (error) request.emit('error', normalizeErrnoError(error));
    else if (inFlight && !request._aborted) request.emit('error', socketResetError());
    if (transport && response) destroyIncompleteResponse(response, socketResetError());
    emitRequestClose(request);
    return request;
}

function socketResetError(): Error {
    return normalizeErrnoError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 'read');
}

function failRequest(request: ClientRequestState, error: unknown): void {
    if (request._streamErrored || request._aborted || request.destroyed) return;
    request._streamErrored = true;
    request.destroyed = true;
    cleanupRequest(request);
    request.emit('error', normalizeErrnoError(error));
}

export function cleanupRequest<TRequest extends ClientRequestState>(request: TRequest, terminateResponse = true): void {
    const transport = request._transport;
    releaseRequestTransport(request);
    if (transport) destroyTransportQuietly(transport);
    if (terminateResponse && transport && request.res) destroyIncompleteResponse(request.res, socketResetError());
    // Let the caller's error/end handlers run before the terminal close event.
    queueMicrotask(() => emitRequestClose(request));
}

export function setRequestTimeout<TRequest extends ClientRequestState>(request: TRequest, timeout: number, callback?: () => void): TRequest {
    if (request._timeoutId) timers.clearTimeout(request._timeoutId);
    request._timeoutId = timers.setTimeout(() => {
        request._timeoutId = null;
        request.emit('timeout');
    }, timeout);
    if (callback) request.once('timeout', callback);
    return request;
}
