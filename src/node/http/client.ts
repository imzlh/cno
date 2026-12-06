/**
 * Node.js http module - client implementation
 */

import {
    initializeClientRequest,
    type ClientHooks,
    type ClientRequestOptions,
    type ClientRequestState,
    abortRequest,
    cleanupRequest,
    connectPlainTransport,
    connectRequest,
    connectRequestWithAgent,
    destroyRequest,
    emitRequestClose,
    endRequest,
    expectsContinue,
    initClientRequestState,
    normalizeClientRequestArgs,
    releaseRequestTransport,
    setRequestTimeout,
    startContinueHandshake,
    writeRequest,
    formatClientRequestHeader,
} from '../_internal/http-client';
import {
    onClientRequestStart,
} from '../diagnostics_channel/builtins';
import { EventEmitter } from '../events';
import { Socket } from '../net';
import { flattenPrototype } from '../_internal/prototype';
import { IncomingMessageImpl, OutgoingMessageImpl, validateRequestMethod, validateRequestPath } from './server';

const timers = import.meta.use('timers');

export { METHODS } from './constants';

export interface ClientRequestArgs extends ClientRequestOptions {
    _defaultAgent?: Agent;
    agent?: Agent | boolean;
    createConnection?: (options: ClientRequestArgs, oncreate: (err: Error | null, socket: Socket) => void) => Socket | null;
    defaultPort?: number | string;
    insecureHTTPParser?: boolean;
    maxHeaderSize?: number;
    uniqueHeaders?: Array<string | string[]>;
    joinDuplicateHeaders?: boolean;
}

export interface ClientRequest extends OutgoingMessageImpl {
    agent: Agent | boolean;
    aborted: boolean;
    host: string;
    protocol: string;
    reusedSocket: boolean;
    maxHeadersCount: number | null;
    method: string;
    path: string;
    abort(): void;
    onSocket(socket: Socket): void;
    setTimeout(timeout: number, callback?: () => void): this;
    setNoDelay(noDelay?: boolean): void;
    setSocketKeepAlive(enable?: boolean, initialDelay?: number): void;
    getRawHeaderNames(): string[];
    destroy(error?: Error): this;
}

export interface ClientRequestImpl extends ClientRequest, ClientRequestState<Socket> {
    // Narrows both bases: OutgoingMessage allows any MessageSocket, the shared
    // client state is transport-generic; a node:http request is always plain TCP.
    socket: Socket | null;
    _options: ClientRequestArgs;
    _callback: ((res: IncomingMessageImpl) => void) | null;
    _response: IncomingMessageImpl | null;
    _transport: Socket | null;
    _connect(): Promise<void>;
}

export interface ClientRequestImplConstructor {
    new (url: string | URL | ClientRequestArgs, cb?: (res: IncomingMessageImpl) => void): ClientRequestImpl;
    (url: string | URL | ClientRequestArgs, cb?: (res: IncomingMessageImpl) => void): ClientRequestImpl;
    prototype: ClientRequestImpl;
}

const HTTP_CLIENT_HOOKS: ClientHooks<ClientRequestImpl> = {
    defaultPort: 80,
    requestIdPrefix: 'http-fetch',
    createIncomingMessage: (socket) => new IncomingMessageImpl(socket),
    connect: (request) => connectPlainTransport(request, 80),
};

function initClientRequest(self: ClientRequestImpl, url: string | URL | ClientRequestArgs, cb?: (res: IncomingMessageImpl) => void): void {
    OutgoingMessageImpl.call(self);
    initClientRequestState(self, cb);

    self.reusedSocket = false;
    // Node ClientRequest.maxHeadersCount defaults to null (unlimited until set).
    self.maxHeadersCount = null;
    self._response = null;

    initializeClientRequest(
        self,
        url,
        options => options.protocol || 'http:',
        options => options.agent ?? options._defaultAgent ?? globalAgent,
        agent => !!(agent && typeof agent === 'object' && agent.options.keepAlive),
        validateRequestMethod,
        validateRequestPath,
    );

    // Expect: 100-continue only works if the head reaches the server before the
    // body exists, so node flushes it here rather than at end().
    if (expectsContinue(self)) startContinueHandshake(self, HTTP_CLIENT_HOOKS);
}

export const ClientRequestImpl: ClientRequestImplConstructor = function ClientRequestImpl(this: ClientRequestImpl | undefined, url: string | URL | ClientRequestArgs, cb?: (res: IncomingMessageImpl) => void) {
    const target: ClientRequestImpl = this ?? Object.create(ClientRequestImpl.prototype);
    initClientRequest(target, url, cb);
    return target;
} as ClientRequestImplConstructor;

Object.setPrototypeOf(ClientRequestImpl, OutgoingMessageImpl);
ClientRequestImpl.prototype = Object.create(OutgoingMessageImpl.prototype);

ClientRequestImpl.prototype._connect = function _connect(this: ClientRequestImpl): Promise<void> {
    if (this.protocol === 'https:') {
        throw new Error('Protocol "https:" not supported by node:http client. Use node:https instead.');
    }
    if (this.agent && typeof this.agent === 'object' && typeof this.agent.addRequest === 'function') {
        return connectRequestWithAgent(this, HTTP_CLIENT_HOOKS, this.agent);
    }
    return connectRequest(this, HTTP_CLIENT_HOOKS);
};

ClientRequestImpl.prototype.write = function write(this: ClientRequestImpl, chunk: unknown, encodingOrCb?: BufferEncoding | ((err?: Error) => void), cb?: (err?: Error) => void): boolean {
    return writeRequest(this, chunk, encodingOrCb, cb, HTTP_CLIENT_HOOKS);
};

ClientRequestImpl.prototype.end = function end(this: ClientRequestImpl, chunk?: unknown, encodingOrCb?: BufferEncoding | (() => void), cb?: () => void): ClientRequestImpl {
    // Node publishes http.client.request.start from ClientRequest._finish(),
    // which OutgoingMessage.end() reaches exactly once — a second end() returns
    // early. `writableEnded` is cno's equivalent guard (see endRequest).
    if (!this.writableEnded && onClientRequestStart.hasSubscribers) {
        onClientRequestStart.publish({ request: this });
    }
    return endRequest(this, chunk, encodingOrCb, cb, HTTP_CLIENT_HOOKS);
};

ClientRequestImpl.prototype.abort = function abort(this: ClientRequestImpl): void {
    abortRequest(this);
};

ClientRequestImpl.prototype.destroy = function destroy(this: ClientRequestImpl, error?: Error): ClientRequestImpl {
    return destroyRequest(this, error);
};

ClientRequestImpl.prototype._cleanup = function _cleanup(this: ClientRequestImpl): void {
    const transport = this._transport;
    const agent = this.agent;
    const canKeepAlive = !!transport
        && !this._aborted
        && this._response?.complete
        && agent
        && typeof agent === 'object'
        && agent.options.keepAlive
        && String(this._response.headers.connection ?? '').toLowerCase() !== 'close'
        && String(this.getHeader('connection') ?? '').toLowerCase() !== 'close';

    if (canKeepAlive) {
        releaseRequestTransport(this);
        agent.freeSocket(transport, { ...this._options, host: this.host });
        // The keep-alive branch deliberately skips cleanupRequest (the socket is
        // being returned to the pool, not destroyed), so it has to emit the
        // request's terminal 'close' itself or a pooled request never closes.
        queueMicrotask(() => emitRequestClose(this));
        return;
    }

    cleanupRequest(this);
};

ClientRequestImpl.prototype.onSocket = function onSocket(this: ClientRequestImpl, socket: Socket): void {
    this.socket = socket;
    this._transport = socket;
    this.emit('socket', socket);
};

ClientRequestImpl.prototype._implicitHeader = function _implicitHeader(this: ClientRequestImpl): void {
    this._header = formatClientRequestHeader(this);
};

ClientRequestImpl.prototype.flushHeaders = function flushHeaders(this: ClientRequestImpl): void {
    // OutgoingMessage.flushHeaders() only set `headersSent`; on a client it has
    // to actually connect and put the head on the wire.
    startContinueHandshake(this, HTTP_CLIENT_HOOKS);
};

ClientRequestImpl.prototype.setNoDelay = function setNoDelay(this: ClientRequestImpl, noDelay?: boolean): void {
    this.socket?.setNoDelay(noDelay ?? true);
};

ClientRequestImpl.prototype.setSocketKeepAlive = function setSocketKeepAlive(this: ClientRequestImpl, enable?: boolean, initialDelay?: number): void {
    this.socket?.setKeepAlive(enable ?? true, initialDelay ?? 0);
};

ClientRequestImpl.prototype.setTimeout = function setTimeout(this: ClientRequestImpl, timeout: number, callback?: () => void): ClientRequestImpl {
    return setRequestTimeout(this, timeout, callback);
};

ClientRequestImpl.prototype.getRawHeaderNames = function getRawHeaderNames(this: ClientRequestImpl): string[] {
    return [...this._headerNames.values()];
};

Object.defineProperty(ClientRequestImpl.prototype, 'constructor', {
    value: ClientRequestImpl,
    writable: true,
    configurable: true,
});

flattenPrototype(ClientRequestImpl.prototype);

export interface AgentOptions {
    keepAlive?: boolean;
    keepAliveMsecs?: number;
    /** Free-socket idle timeout (ms). Node globalAgent defaults to 5000. */
    timeout?: number;
    /** freeSockets reuse order: lifo (Node default) or fifo. */
    scheduling?: 'lifo' | 'fifo';
    noDelay?: boolean;
    path?: string | null;
    maxSockets?: number;
    maxTotalSockets?: number;
    maxFreeSockets?: number;
}

type AgentSocketTable = Record<string, Socket[]>;
type AgentRequestTable = Record<string, ClientRequestImpl[]>;

function deleteEmptyList<T>(table: Record<string, T[]>, name: string): void {
    if (table[name]?.length === 0) delete table[name];
}

function isReusableSocket(socket: Socket): boolean {
    return !socket._destroyed && socket.readyState === 'open'
        && socket.readableLength === 0 && !socket._tcp?.hasPendingRead();
}

/**
 * The options a request was queued under, stashed on the request so
 * `agent.requests` keeps Node's `name -> ClientRequest[]` shape while the pump
 * redispatches with the original key.
 */
const QUEUED_AGENT_OPTIONS = Symbol('cno.agent.queuedOptions');

export class Agent extends EventEmitter {
    static defaultMaxSockets = Infinity;
    defaultPort: number = 80;
    protocol: string = 'http:';

    options: AgentOptions;
    maxFreeSockets: number = 256;
    maxTotalSockets: number = Infinity;
    maxSockets: number = Infinity;
    sockets: AgentSocketTable = Object.create(null);
    freeSockets: AgentSocketTable = Object.create(null);
    requests: AgentRequestTable = Object.create(null);
    /**
     * Sockets counted across every origin, for maxTotalSockets.
     */
    totalSocketCount: number = 0;
    private _freeTimers = new WeakMap<Socket, number>();
    /** Slots reserved while a connection factory has not produced a socket. */
    private _pendingByName: Record<string, number> = Object.create(null);
    /** Sockets already counted in totalSocketCount, so release cannot double-count. */
    private _counted = new WeakSet<Socket>();

    constructor(options?: AgentOptions) {
        super();
        // Node Agent merges options onto a null-prototype object; keepAlive stays off
        // unless the caller (or globalAgent) sets it.
        this.options = Object.assign(Object.create(null), options || {}) as AgentOptions;
        if (options?.maxSockets !== undefined) this.maxSockets = options.maxSockets;
        if (options?.maxFreeSockets !== undefined) this.maxFreeSockets = options.maxFreeSockets;
        if (options?.maxTotalSockets !== undefined) this.maxTotalSockets = options.maxTotalSockets;
    }

    createConnection(options: ClientRequestArgs, callback: (err: Error | null, socket: Socket | null) => void): Socket | null {
        const socket = new Socket();
        const port = typeof options.port === 'string' ? parseInt(options.port) : options.port || this.defaultPort;
        const host = options.hostname || options.host || 'localhost';

        socket.connect({
            port,
            host,
            path: options.socketPath,
            lookup: options.lookup,
            family: options.family,
            hints: options.hints,
            localAddress: options.localAddress,
            localPort: options.localPort,
            autoSelectFamily: options.autoSelectFamily,
            autoSelectFamilyAttemptTimeout: options.autoSelectFamilyAttemptTimeout,
        }, () => callback(null, socket)).on('error', (err) => callback(err instanceof Error ? err : new Error(String(err)), socket));
        return socket;
    }

    createSocket(req: ClientRequestImpl, options: ClientRequestArgs, callback: (err: Error | null, socket?: Socket) => void): void {
        let done = false;
        const oncreate = (err: Error | null, socket?: Socket | null) => {
            if (done) return;
            done = true;
            callback(err, socket ?? undefined);
        };
        const socket = this.createConnection(options, oncreate);
        if (socket) oncreate(null, socket);
    }

    getName(options: ClientRequestArgs): string {
        // Node's key is `host:port:localAddress:family`: trailing segments are
        // appended only when set, `family` is part of the key, and a missing
        // port leaves the segment empty rather than substituting defaultPort.
        let name = options.host || 'localhost';
        name += ':';
        if (options.port) name += options.port;
        name += ':';
        if (options.localAddress) name += options.localAddress;
        if (options.family === 4 || options.family === 6) name += `:${options.family}`;
        if (options.socketPath) name += `:${options.socketPath}`;
        return name;
    }

    addRequest(req: ClientRequestImpl, options: ClientRequestArgs): void {
        const name = this.getName(options);
        const freeSockets = this.freeSockets[name] ??= [];
        const lifo = (this.options.scheduling ?? 'lifo') === 'lifo';

        while (freeSockets.length > 0) {
            const socket = lifo ? freeSockets.pop()! : freeSockets.shift()!;
            this._clearFreeTimer(socket);
            if (!isReusableSocket(socket)) {
                socket.destroy();
                continue;
            }
            (this.sockets[name] ??= []).push(socket);
            req.reusedSocket = true;
            this.reuseSocket(socket, req);
            req.onSocket(socket);
            deleteEmptyList(this.freeSockets, name);
            return;
        }
        deleteEmptyList(this.freeSockets, name);

        const pending = this._pendingByName[name] ?? 0;
        const activeForName = (this.sockets[name]?.length ?? 0) + pending;
        const totalActive = this.totalSocketCount + this._totalPending();
        if (activeForName < this.maxSockets && totalActive < this.maxTotalSockets) {
            this._pendingByName[name] = pending + 1;
            let released = false;
            const releasePending = () => {
                if (released) return;
                released = true;
                const remaining = (this._pendingByName[name] ?? 1) - 1;
                if (remaining > 0) this._pendingByName[name] = remaining;
                else delete this._pendingByName[name];
            };
            try {
                this.createSocket(req, options, (err, assignedSocket) => {
                    releasePending();
                    if (err) {
                        this._pumpQueue(name, options);
                        req.destroy(err);
                    } else if (assignedSocket) {
                        if (!this._registerSocket(assignedSocket, name, options)) {
                            req.destroy(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
                            return;
                        }
                        if (req.destroyed || req._aborted) {
                            assignedSocket.destroy();
                            return;
                        }
                        req.reusedSocket = false;
                        if (!assignedSocket.connecting) {
                            req.onSocket(assignedSocket);
                            return;
                        }
                        const cleanup = () => {
                            assignedSocket.off('connect', onConnect);
                            assignedSocket.off('error', onError);
                            assignedSocket.off('close', onClose);
                            req.off('close', onRequestClose);
                        };
                        const onConnect = () => {
                            cleanup();
                            req.onSocket(assignedSocket);
                        };
                        const onError = (error: Error) => {
                            cleanup();
                            assignedSocket.destroy();
                            req.destroy(error);
                        };
                        const onClose = () => onError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
                        const onRequestClose = () => {
                            cleanup();
                            assignedSocket.destroy();
                        };
                        assignedSocket.once('connect', onConnect);
                        assignedSocket.once('error', onError);
                        assignedSocket.once('close', onClose);
                        req.once('close', onRequestClose);
                        if (assignedSocket.destroyed) onClose();
                    } else {
                        this._pumpQueue(name, options);
                    }
                });
            } catch (error) {
                releasePending();
                this._pumpQueue(name, options);
                throw error;
            }
        } else {
            // Remember the exact options this request was queued under: the
            // caller's object is derived, so recomputing getName() at pump time
            // could land on a different key.
            Reflect.set(req, QUEUED_AGENT_OPTIONS, options);
            (this.requests[name] ??= []).push(req);
        }
    }

    /** Pending factory reservations across all origins. */
    private _totalPending(): number {
        let n = 0;
        for (const key of Object.keys(this._pendingByName)) n += this._pendingByName[key] ?? 0;
        return n;
    }

    private _registerSocket(socket: Socket, name: string, options: ClientRequestArgs): boolean {
        if (this._counted.has(socket)) return !socket.destroyed;
        this._counted.add(socket);
        (this.sockets[name] ??= []).push(socket);
        this.totalSocketCount++;
        const onClose = () => this.removeSocket(socket, options);
        socket.once('close', onClose);
        if (!socket.destroyed) return true;
        socket.off('close', onClose);
        if (this._counted.has(socket)) this.removeSocket(socket, options);
        return false;
    }

    private _uncountSocket(socket: Socket): void {
        if (!this._counted.has(socket)) return;
        this._counted.delete(socket);
        if (this.totalSocketCount > 0) this.totalSocketCount--;
    }

    /**
     * Hand a freed slot to the next queued request for `name`, then — when a
     * finite maxTotalSockets is in play — to any other origin waiting on the
     * global budget, or a request queued only because the *total* cap was full
     * never wakes when that cap frees.
     */
    private _pumpQueue(name: string, options: ClientRequestArgs): void {
        const queued = this.requests[name];
        if (queued?.length) {
            const next = queued.shift();
            deleteEmptyList(this.requests, name);
            if (next) {
                this.addRequest(next, (Reflect.get(next, QUEUED_AGENT_OPTIONS) as ClientRequestArgs | undefined) ?? options);
            }
        }
        if (this.maxTotalSockets === Infinity) return;
        for (const otherName of Object.keys(this.requests)) {
            if (otherName === name) continue;
            if (this.totalSocketCount + this._totalPending() >= this.maxTotalSockets) return;
            const list = this.requests[otherName];
            if (!list?.length) continue;
            const next = list.shift();
            deleteEmptyList(this.requests, otherName);
            const queuedOptions = next ? Reflect.get(next, QUEUED_AGENT_OPTIONS) as ClientRequestArgs | undefined : undefined;
            if (next && queuedOptions) this.addRequest(next, queuedOptions);
        }
    }

    keepSocketAlive(socket: Socket): void {
        socket.setKeepAlive(true, this.options.keepAliveMsecs ?? 1000);
    }

    reuseSocket(socket: Socket, request: ClientRequest): void {
        socket.ref();
    }

    freeSocket(socket: Socket, options: ClientRequestArgs): void {
        const name = this.getName(options);
        const sockets = this.sockets[name];
        if (sockets) {
            const index = sockets.indexOf(socket);
            if (index !== -1) sockets.splice(index, 1);
            deleteEmptyList(this.sockets, name);
        }

        const queued = this.requests[name];
        if (!isReusableSocket(socket)) {
            socket.destroy();
            return;
        }
        const next = queued?.shift();
        deleteEmptyList(this.requests, name);
        if (next) {
            const active = this.sockets[name] ??= [];
            active.push(socket);
            next.reusedSocket = true;
            this.reuseSocket(socket, next);
            next.onSocket(socket);
            return;
        }

        if (!this.options.keepAlive) {
            socket.destroy();
            return;
        }

        // A finite total budget must not be held by an idle keep-alive socket
        // while another origin queues for it: that origin's own queue is empty,
        // so only retiring this socket's 'close' can wake it.
        if (this.maxTotalSockets !== Infinity && this._hasQueuedOtherThan(name)) {
            socket.destroy();
            return;
        }

        const freeSockets = this.freeSockets[name] ??= [];
        if (freeSockets.length >= this.maxFreeSockets) {
            socket.destroy();
            deleteEmptyList(this.freeSockets, name);
            return;
        }

        this.keepSocketAlive(socket);
        socket.unref();
        freeSockets.push(socket);
        this._armFreeTimer(socket, options);
        // Node emits 'free' when a socket returns to the pool.
        this.emit('free', socket, options);
    }

    /** True when some origin other than `name` has requests waiting. */
    private _hasQueuedOtherThan(name: string): boolean {
        for (const other of Object.keys(this.requests)) {
            if (other === name) continue;
            if ((this.requests[other]?.length ?? 0) > 0) return true;
        }
        return false;
    }

    private _clearFreeTimer(socket: Socket): void {
        const t = this._freeTimers.get(socket);
        if (t !== undefined) {
            timers.clearTimeout(t);
            this._freeTimers.delete(socket);
        }
    }

    private _armFreeTimer(socket: Socket, options: ClientRequestArgs): void {
        this._clearFreeTimer(socket);
        const idle = this.options.timeout;
        if (idle === undefined || idle <= 0) return;
        const timer = timers.setTimeout(() => {
            this._freeTimers.delete(socket);
            // Drop idle free socket (Node Agent free-socket timeout).
            const name = this.getName(options);
            const free = this.freeSockets[name];
            if (free) {
                const i = free.indexOf(socket);
                if (i !== -1) free.splice(i, 1);
                deleteEmptyList(this.freeSockets, name);
            }
            if (isReusableSocket(socket) || !socket._destroyed) socket.destroy();
        }, idle);
        // Idle free-socket timer must not keep the event loop alive.
        timers.unrefTimer(timer);
        this._freeTimers.set(socket, timer);
    }

    removeSocket(socket: Socket, options: ClientRequestArgs): void {
        this._clearFreeTimer(socket);
        this._uncountSocket(socket);
        const name = this.getName(options);
        const sockets = this.sockets[name];
        if (sockets) {
            const index = sockets.indexOf(socket);
            if (index !== -1) sockets.splice(index, 1);
            deleteEmptyList(this.sockets, name);
        }
        const freeSockets = this.freeSockets[name];
        if (freeSockets) {
            const index = freeSockets.indexOf(socket);
            if (index !== -1) freeSockets.splice(index, 1);
            deleteEmptyList(this.freeSockets, name);
        }
        this._pumpQueue(name, options);
    }

    destroy(): void {
        const sockets = [...Object.values(this.sockets), ...Object.values(this.freeSockets)].flat();
        for (const socket of sockets) socket.destroy();
    }
}

// Node 19+: globalAgent keepAlive defaults on; free sockets idle out after 5s.
export const globalAgent = new Agent({
    keepAlive: true,
    scheduling: 'lifo',
    timeout: 5000,
});

export function request(url: string | URL, options: ClientRequestArgs, callback?: (res: IncomingMessageImpl) => void): ClientRequestImpl;
export function request(options: ClientRequestArgs | string | URL, callback?: (res: IncomingMessageImpl) => void): ClientRequestImpl;
export function request(
    urlOrOptions: ClientRequestArgs | string | URL,
    optionsOrCallback?: ClientRequestArgs | ((res: IncomingMessageImpl) => void),
    callback?: (res: IncomingMessageImpl) => void,
): ClientRequestImpl {
    const args = normalizeClientRequestArgs<ClientRequestArgs, IncomingMessageImpl>(
        urlOrOptions,
        optionsOrCallback,
        callback,
    );
    return new ClientRequestImpl(...args);
}

export function get(url: string | URL, options: ClientRequestArgs, callback?: (res: IncomingMessageImpl) => void): ClientRequestImpl;
export function get(options: ClientRequestArgs | string | URL, callback?: (res: IncomingMessageImpl) => void): ClientRequestImpl;
export function get(
    urlOrOptions: ClientRequestArgs | string | URL,
    optionsOrCallback?: ClientRequestArgs | ((res: IncomingMessageImpl) => void),
    callback?: (res: IncomingMessageImpl) => void,
): ClientRequestImpl {
    const req = (typeof urlOrOptions === 'string' || urlOrOptions instanceof URL) && optionsOrCallback && typeof optionsOrCallback === 'object'
        ? request(urlOrOptions, optionsOrCallback, callback)
        : request(urlOrOptions, optionsOrCallback as ((res: IncomingMessageImpl) => void) | undefined);
    req.end();
    return req;
}
