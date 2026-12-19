import { Duplex } from '../stream';
import { clearTimeout, setTimeout } from '../timers';
import { normalizeErrnoError } from '../_internal/errno';
import { matchesErrnoCode } from '../../utils/errno';
import { onNetClientSocket } from '../diagnostics_channel/builtins';
import {
    abortError,
    closeQuietly,
    deferTick,
    destroyWithReadError,
    emitErrorQuietly,
    flattenPrototype,
    getDefaultAutoSelectFamily,
    getDefaultAutoSelectFamilyAttemptTimeout,
    isIPv4,
    isIPv6,
    normalizeAutoSelectFamilyAttemptTimeout,
    normalizeFamily,
    orderConnectAddresses,
    resolveConnectAddresses,
    setTcpKeepAlive,
    stopPipeReadQuietly,
    validateAutoSelectFamily,
    validatePort,
} from './_shared';
import type { ResolvedConnectAddress } from './_shared';
import type {
    AddressInfo,
    ConnectRequest,
    HttpOwnedTransport,
    NetConnectOpts,
    Socket as SocketShape,
    SocketConstructor,
    SocketConstructorOpts,
    TcpNetConnectOpts,
    UpgradeHandle,
} from './types';

const streams = import.meta.use('streams');
const os = import.meta.use('os');
const engine = import.meta.use('engine');

/** Guards net.client.socket against the pipe branch's re-entrant connect(). */
const kNetClientSocketPublished = Symbol('kNetClientSocketPublished');

type NativeReadResult = Uint8Array<ArrayBufferLike> | null | undefined;
type NativeReadError = CModuleError.Error | undefined;

export interface Socket extends SocketShape {}

function watchSocketAbort(socket: Socket, signal: AbortSignal): boolean {
    const onAbort = () => socket.destroy(abortError());
    if (signal.aborted) {
        queueMicrotask(onAbort);
        return false;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    socket.once('close', () => signal.removeEventListener('abort', onAbort));
    return true;
}

function initSocket(self: Socket, options?: SocketConstructorOpts): void {
    Duplex.call(self, { allowHalfOpen: options?.allowHalfOpen ?? false });

    self._tcp = null;
    self._stream = null;
    self._upgradeHandle = null;
    self._httpOwned = null;
    self._connecting = false;
    self._destroyed = false;
    self._readable = true;
    self._writable = true;
    self._address = null;
    self._remoteAddress = null;
    self._timeout = null;
    self._timeoutId = null;
    self._connectRequest = null;
    self._keepAlive = false;
    self._keepAliveDelay = 0;
    self._noDelay = false;
    self._allowHalfOpen = options?.allowHalfOpen ?? false;
    self._peerEnded = false;
    self._tcpReadStarted = false;
    self._pipeReadStarted = false;
    self._upgradeReadStarted = false;
    self._refed = true;
    self._resetPending = false;

    self.bytesRead = 0;
    self.bytesWritten = 0;
    self.connecting = false;
    self.readyState = 'closed';

    const fd = options?.fd;
    if (fd !== undefined && os.guessHandle(fd) === 'pipe') {
        const pipe = new streams.Pipe();
        pipe.open(fd);
        self._stream = pipe;
        self.readyState = 'open';
    } else if (fd) {
        self._tcp = new streams.TCP();
        self.readyState = 'open';
    }

    if (options?.readable === false) self._readable = false;
    if (options?.writable === false) self._writable = false;

    if (options?.signal) watchSocketAbort(self, options.signal);
}

export const Socket: SocketConstructor = function Socket(this: Socket | undefined, options?: SocketConstructorOpts) {
    const target: Socket = this && (typeof this === 'object' || typeof this === 'function')
        ? this
        : Object.create(Socket.prototype);
    initSocket(target, options);
    return target;
} as SocketConstructor;

Object.setPrototypeOf(Socket, Duplex);
Socket.prototype = Object.create(Duplex.prototype);

Socket.fromUpgradeHandle = function fromUpgradeHandle(handle: UpgradeHandle): Socket {
    const socket = new Socket();
    socket._upgradeHandle = handle;
    socket.readyState = 'open';
    return socket;
};

Socket.fromHttpOwned = function fromHttpOwned(
    tcp: CModuleStreams.TCP,
    owned: HttpOwnedTransport,
): Socket {
    const socket = new Socket();
    const localInfo = tcp.sockname;
    const remoteInfo = tcp.peername;

    // Keep the handle for address()/ref only — never assign for stream I/O.
    socket._httpOwned = owned;
    socket.readyState = 'open';
    socket.localAddress = localInfo.ip;
    socket.localPort = localInfo.port;
    socket.localFamily = `IPv${localInfo.family}`;
    socket.remoteAddress = remoteInfo.ip;
    socket.remotePort = remoteInfo.port;
    socket.remoteFamily = `IPv${remoteInfo.family}`;
    socket._address = {
        address: localInfo.ip,
        family: `IPv${localInfo.family}`,
        port: localInfo.port,
    };
    socket._remoteAddress = {
        address: remoteInfo.ip,
        family: `IPv${remoteInfo.family}`,
        port: remoteInfo.port,
    };
    return socket;
};

/**
 * Shared body of every read pump (TCP, pipe, core upgrade handle): native read
 * failures are fatal, EOF ends the readable side, data flows into `push`.
 */
function handleSocketRead(socket: Socket, result: NativeReadResult, error: NativeReadError): void {
    if (error) {
        if ((socket._destroyed || socket.readyState === 'closed') && matchesErrnoCode(error, 'ECANCELED', 'EBADF')) return;
        destroyWithReadError(socket, error);
        return;
    }
    if (result === null || result === undefined) {
        handleSocketEof(socket);
        return;
    }
    socket.bytesRead += result.byteLength;
    refreshSocketTimeout(socket);
    socket.push(result);
}

function handleSocketEof(socket: Socket): void {
    if (socket._peerEnded || socket._destroyed) return;
    socket._peerEnded = true;
    socket._readableState.reading = false;
    socket._tcpReadStarted = false;
    socket._pipeReadStarted = false;
    socket._upgradeReadStarted = false;
    socket.push(null);
    // Keep public `readable` true until the buffered data drains and 'end' fires.
    socket._readable = false;
    if (socket._destroyed) return;
    if (!socket._readableState.flowing && socket._readableState.buffer.length === 0) {
        socket._emitReadableEndIfNeeded();
    }

    if (!socket._allowHalfOpen && !socket.writableEnded) {
        socket.readyState = 'readOnly';
        // HTTP core owns its shutdown sequence; other sockets allow 'end'
        // listeners to write before automatically ending the writable side.
        if (socket._httpOwned) {
            socket.end();
            return;
        }
        deferTick(() => {
            if (socket._destroyed || socket.writableEnded) return;
            socket.end();
        });
        return;
    }

    if (!socket.writableEnded) {
        socket.readyState = 'writeOnly';
        return;
    }

    socket.readyState = socket.writableFinished ? 'closed' : 'readOnly';
    if (socket.writableFinished) {
        socket.destroy();
    }
}

export function refreshSocketTimeout(socket: Socket): void {
    if (!socket._timeout || socket._destroyed) return;
    if (socket._timeoutId) {
        socket._timeoutId.refresh();
        return;
    }
    socket._timeoutId = setTimeout(() => {
        socket._timeoutId = null;
        socket.emit('timeout');
    }, socket._timeout);
    socket._timeoutId.unref();
}

function clearConnectAttemptTimer(request: ConnectRequest): void {
    const timer = request.timer;
    request.timer = null;
    if (timer) clearTimeout(timer);
}

function isConnectRequestActive(socket: Socket, request: ConnectRequest): boolean {
    return socket._connectRequest === request && !socket._destroyed;
}

function cancelConnectRequest(request: ConnectRequest): void {
    if (request.cancelAttempt) request.cancelAttempt();
    else clearConnectAttemptTimer(request);
}

function connectAddressError(raw: unknown, address: string, port: number): Error & { code?: string } {
    const error = normalizeErrnoError(raw, 'connect');
    Reflect.set(error, 'address', address);
    Reflect.set(error, 'port', port);
    return error;
}

function connectTcpAddress(
    socket: Socket,
    request: ConnectRequest,
    destination: ResolvedConnectAddress,
    options: TcpNetConnectOpts,
    timeout?: number,
): Promise<CModuleStreams.TCP | undefined> {
    const { address, family } = destination;
    const { port } = options;
    return new Promise((resolve, reject) => {
        if (!isConnectRequestActive(socket, request)) {
            resolve(undefined);
            return;
        }
        let tcp: CModuleStreams.TCP | null = null;
        const cancel = () => {
            request.cancelAttempt = null;
            const handle = tcp;
            tcp = null;
            if (socket._tcp === handle) socket._tcp = null;
            try {
                clearConnectAttemptTimer(request);
            } finally {
                if (handle) closeQuietly(handle);
                resolve(undefined);
            }
        };
        const active = () => isConnectRequestActive(socket, request) && request.cancelAttempt === cancel;
        const finish = (raw?: unknown, event?: 'connectionAttemptFailed' | 'connectionAttemptTimeout') => {
            if (!active()) return;
            const error = raw === undefined ? undefined : connectAddressError(raw, address, port);
            if (!active()) return;
            const handle = tcp;
            if (error) {
                request.cancelAttempt = null;
                tcp = null;
                if (socket._tcp === handle) socket._tcp = null;
            }
            try {
                clearConnectAttemptTimer(request);
            } finally {
                if (error) {
                    if (handle) closeQuietly(handle);
                    reject(error);
                    if (event && isConnectRequestActive(socket, request)) {
                        if (event === 'connectionAttemptTimeout') socket.emit(event, address, port, family);
                        else socket.emit(event, address, port, family, error);
                    }
                } else {
                    resolve(isConnectRequestActive(socket, request) && socket._tcp === handle ? handle ?? undefined : undefined);
                }
            }
        };
        request.cancelAttempt = cancel;
        try {
            tcp = new streams.TCP(family === 6 ? os.AF_INET6 : os.AF_INET);
            if (!active()) {
                closeQuietly(tcp);
                tcp = null;
                return;
            }
            socket._tcp = tcp;
            if (!socket._refed) tcp.unref();
            const localAddress = options.localAddress || undefined;
            const localPort = options.localPort || undefined;
            if (localAddress !== undefined) {
                const localFamily = isIPv4(localAddress) ? 4 : isIPv6(localAddress) ? 6 : 0;
                if (!localFamily) throw Object.assign(new Error(`bind EINVAL ${localAddress}`), { code: 'EINVAL' });
                if (localFamily !== family) throw Object.assign(new Error('bind EAFNOSUPPORT'), { code: 'EAFNOSUPPORT' });
            }
            if (localPort !== undefined) validatePort(localPort, 'localPort');
            if (localAddress !== undefined || localPort !== undefined) {
                tcp.bind({
                    ip: localAddress ?? (family === 6 ? '::' : '0.0.0.0'),
                    port: localPort ?? 0,
                });
            }
            if (!active()) return;
            if (socket._noDelay) tcp.setNoDelay(true);
            if (!active()) return;
            socket.emit('connectionAttempt', address, port, family);
            if (!active()) return;
            socket.autoSelectFamilyAttemptedAddresses?.push(`${address}:${port}`);
            try {
                tcp.connect({ ip: address, port }).then(() => finish(), (raw) => finish(raw, 'connectionAttemptFailed'));
                if (!active()) return;
                if (timeout !== undefined) {
                    const timer = setTimeout(() => {
                        finish(Object.assign(new Error(`connect ETIMEDOUT ${address}:${port}`), {
                            code: 'ETIMEDOUT',
                            syscall: 'connect',
                        }), 'connectionAttemptTimeout');
                    }, timeout);
                    if (!active()) {
                        clearTimeout(timer);
                        return;
                    }
                    request.timer = timer;
                    if (!socket._refed) timer.unref();
                }
            } catch (error) {
                finish(error, 'connectionAttemptFailed');
            }
        } catch (error) {
            finish(error);
        }
    });
}

Socket.prototype.connect = function connect(
    this: Socket,
    portOrPath: number | string | NetConnectOpts,
    hostOrCb?: string | (() => void),
    cb?: () => void
): Socket {
    // Node publishes net.client.socket at the top of connect(), before any
    // resolution, with just `{ socket }`. The `{ path }` branch re-enters
    // connect(), so the flag keeps this once per user-initiated call.
    if (onNetClientSocket.hasSubscribers && !Reflect.get(this, kNetClientSocketPublished)) {
        Reflect.set(this, kNetClientSocketPublished, true);
        onNetClientSocket.publish({ socket: this });
    }
    let port: number | undefined;
    let host: string = 'localhost';
    let connectListener: (() => void) | undefined;
    let options: TcpNetConnectOpts | undefined;

    if (typeof portOrPath === 'object' && portOrPath !== null) {
        if (portOrPath.signal && !watchSocketAbort(this, portOrPath.signal)) return this;
        // Node selects the pipe branch on `!!options.path`, so a present-but-null
        // key stays TCP. undici builds `{...options, port, host}`, carrying
        // `path: undefined`.
        const pipePath = (portOrPath as { path?: unknown }).path;
        if (pipePath !== undefined && pipePath !== null && pipePath !== '') {
            return this.connect(pipePath as string, typeof hostOrCb === 'function' ? hostOrCb : undefined);
        }
        options = portOrPath as TcpNetConnectOpts;
        port = options.port;
        host = options.host ?? 'localhost';
        connectListener = typeof hostOrCb === 'function' ? hostOrCb : undefined;
        if (options.noDelay !== undefined) this._noDelay = options.noDelay;
        if (options.keepAlive !== undefined) this._keepAlive = options.keepAlive;
        if (options.keepAliveInitialDelay !== undefined) this._keepAliveDelay = options.keepAliveInitialDelay;
        if (options.timeout !== undefined) this.setTimeout(options.timeout);
    } else if (typeof portOrPath === 'number') {
        port = portOrPath;
        options = { port };
        if (typeof hostOrCb === 'string') {
            host = hostOrCb;
        } else if (typeof hostOrCb === 'function') {
            connectListener = hostOrCb;
        }
        if (typeof cb === 'function') {
            connectListener = cb;
        }
    } else {
        // Unix socket path
        const previousRequest = this._connectRequest;
        this._connectRequest = null;
        if (previousRequest) cancelConnectRequest(previousRequest);
        if (this._destroyed) return this;
        this.connecting = true;
        this._connecting = true;
        this.readyState = 'opening';
        connectListener = typeof hostOrCb === 'function' ? hostOrCb : undefined;
        if (connectListener) this.once('connect', connectListener);

        const pipe = new streams.Pipe();
        this._stream = pipe;
        pipe.connect(portOrPath).then(() => {
            this.connecting = false;
            this._connecting = false;
            this.readyState = 'open';
            refreshSocketTimeout(this);
            this.emit('connect');
            this.emit('ready');
            if (!this._destroyed) this._startPipeRead();
        }).catch((err) => {
            this.connecting = false;
            this._connecting = false;
            // Node pipe connect errors report the socket path as `address`.
            const error = normalizeErrnoError(err, 'connect');
            Reflect.set(error, 'address', portOrPath);
            if (!this._destroyed) this.destroy(error);
        });
        if (!this._refed) pipe.unref();

        return this;
    }

    if (port === undefined) throw new TypeError('Port is required');
    port = validatePort(port);
    options = { ...options, port };
    host = host || 'localhost';
    const autoSelectFamily = options.autoSelectFamily == null
        ? getDefaultAutoSelectFamily()
        : validateAutoSelectFamily(options.autoSelectFamily, 'options.autoSelectFamily');
    const attemptTimeout = options.autoSelectFamilyAttemptTimeout == null
        ? getDefaultAutoSelectFamilyAttemptTimeout()
        : normalizeAutoSelectFamilyAttemptTimeout(options.autoSelectFamilyAttemptTimeout, 'options.autoSelectFamilyAttemptTimeout');
    const allAddresses = autoSelectFamily && normalizeFamily(options.family) === 0 && !options.localAddress;
    if (connectListener) this.once('connect', connectListener);

    const request: ConnectRequest = { timer: null, cancelAttempt: null };
    const previousRequest = this._connectRequest;
    this._connectRequest = request;
    if (previousRequest) cancelConnectRequest(previousRequest);
    if (!isConnectRequestActive(this, request)) return this;
    this.connecting = true;
    this._connecting = true;
    this.readyState = 'opening';

    let lookupSucceeded = false;
    resolveConnectAddresses(host, options, allAddresses).then(async (addresses) => {
        if (!isConnectRequestActive(this, request)) return;
        lookupSucceeded = true;
        if (!isIPv4(host) && !isIPv6(host)) {
            for (const { address, family } of addresses) {
                this.emit('lookup', null, address, family, host);
                if (!isConnectRequestActive(this, request)) return;
            }
        }
        const destinations = orderConnectAddresses(addresses);
        if (destinations.length === 0) {
            throw Object.assign(new Error('Invalid address returned by lookup'), { code: 'EAI_FAIL' });
        }
        if (destinations.length > 1) this.autoSelectFamilyAttemptedAddresses = [];
        const errors: Array<Error & { code?: string }> = [];
        for (let index = 0; index < destinations.length; index++) {
            if (!isConnectRequestActive(this, request)) return;
            try {
                return await connectTcpAddress(this, request, destinations[index], options, index < destinations.length - 1 ? attemptTimeout : undefined);
            } catch (error) {
                if (!isConnectRequestActive(this, request)) return;
                if (destinations.length === 1) throw error;
                errors.push(normalizeErrnoError(error, 'connect'));
            }
        }
        throw Object.assign(new AggregateError(errors), { code: errors[0].code });
    }).then((tcp) => {
        if (!tcp || !isConnectRequestActive(this, request) || this._tcp !== tcp) return;
        request.cancelAttempt = null;
        this.connecting = false;
        this._connecting = false;
        this.readyState = 'open';
        refreshSocketTimeout(this);
        if (!isConnectRequestActive(this, request)) return;

        const localInfo = tcp.sockname;
        this.localAddress = localInfo.ip;
        this.localPort = localInfo.port;
        this.localFamily = `IPv${localInfo.family}`;

        const remoteInfo = tcp.peername;
        this.remoteAddress = remoteInfo.ip;
        this.remotePort = remoteInfo.port;
        this.remoteFamily = `IPv${remoteInfo.family}`;

        if (this._keepAlive) {
            setTcpKeepAlive(tcp, true, this._keepAliveDelay);
        }

        if (!isConnectRequestActive(this, request)) return;
        this.emit('connect');
        if (!isConnectRequestActive(this, request)) return;
        this.emit('ready');
        if (!isConnectRequestActive(this, request)) return;
        // A listener may have handed the TCP to http/http2.
        if (!this._destroyed && !this._httpOwned) this._startTcpRead();
        if (isConnectRequestActive(this, request)) {
            request.cancelAttempt = null;
            this._connectRequest = null;
        }
    }).catch((err) => {
        if (!isConnectRequestActive(this, request)) return;
        if (!lookupSucceeded && !isIPv4(host) && !isIPv6(host) && !this._destroyed) {
            this.emit('lookup', normalizeErrnoError(err, 'getaddrinfo'), undefined, undefined, host);
        }
        if (!isConnectRequestActive(this, request)) return;
        this.connecting = false;
        this._connecting = false;
        const error = normalizeErrnoError(err, 'connect');
        if (isConnectRequestActive(this, request)) this.destroy(error);
    });

    return this;
};

Socket.prototype._startPipeRead = function _startPipeRead(this: Socket): void {
    if (!this._stream || this._destroyed || this._pipeReadStarted) return;
    if (this._connecting) return;
    this._pipeReadStarted = true;
    this._stream.onread = (result: NativeReadResult, error: NativeReadError) => {
        handleSocketRead(this, result, error);
    };
    this._stream.startRead();
};

Socket.prototype.setEncoding = function setEncoding(this: Socket, encoding?: BufferEncoding): Socket {
    // Delegate so the StringDecoder is installed and split multi-byte sequences
    // are rejoined; setting only the public field breaks both.
    if (encoding) Duplex.prototype.setEncoding.call(this, encoding);
    return this;
};

Socket.prototype.pause = function pause(this: Socket): Socket {
    const state = this._readableState;
    if (state.flowing !== false) {
        state.flowing = false;
        this.emit('pause');
    }
    // After the write side has finished, keep the native read pump alive so a
    // paused half-closed socket can still observe the peer FIN and close.
    if (this.writableEnded || this.writableFinished) return this;
    if (this._tcp) {
        this._tcp.stopRead();
        this._tcpReadStarted = false;
    }
    if (this._stream && this._pipeReadStarted) {
        stopPipeReadQuietly(this._stream);
        this._pipeReadStarted = false;
    }
    if (this._upgradeHandle) {
        this._upgradeHandle.stopReading();
        this._upgradeReadStarted = false;
    }
    return this;
};

Socket.prototype.resume = function resume(this: Socket): Socket {
    const state = this._readableState;
    if (state.readableListening && this.listenerCount('data') === 0) {
        this.emit('resume');
        this._read(state.highWaterMark);
        if (!this._httpOwned) {
            if (this._tcp) this._startTcpRead();
            if (this._upgradeHandle) this._startUpgradeRead();
            if (this._stream) this._startPipeRead();
        }
        return this;
    }
    if (!state.flowing) {
        state.flowing = true;
        this.emit('resume');
    }
    if (!this._httpOwned) {
        if (this._tcp) this._startTcpRead();
        if (this._upgradeHandle) this._startUpgradeRead();
        if (this._stream) this._startPipeRead();
    }
    queueMicrotask(() => this._duplexReadAndResolve());
    return this;
};

Socket.prototype.setTimeout = function setTimeout(this: Socket, timeout: number, callback?: () => void): Socket {
    if (!Number.isFinite(timeout) || timeout < 0) throw new RangeError('The value of "timeout" is out of range');
    const duration = Math.trunc(timeout);
    if (this._timeoutId && this._timeout !== duration) {
        clearTimeout(this._timeoutId);
        this._timeoutId = null;
    }
    this._timeout = this.timeout = duration;
    if (callback) {
        if (duration === 0) this.removeListener('timeout', callback);
        else this.once('timeout', callback);
    }
    refreshSocketTimeout(this);
    return this;
};

Socket.prototype.setNoDelay = function setNoDelay(this: Socket, noDelay?: boolean): Socket {
    this._noDelay = noDelay ?? true;
    if (this._tcp) {
        this._tcp.setNoDelay(this._noDelay);
    }
    return this;
};

Socket.prototype.setKeepAlive = function setKeepAlive(this: Socket, enable?: boolean, initialDelay?: number): Socket {
    this._keepAlive = enable ?? true;
    this._keepAliveDelay = initialDelay ?? 0;
    if (this._tcp) {
        setTcpKeepAlive(this._tcp, this._keepAlive, this._keepAliveDelay);
    }
    return this;
};

Socket.prototype.address = function address(this: Socket): AddressInfo | {} {
    if (this._tcp) {
        const info = this._tcp.sockname;
        return {
            address: info.ip,
            family: `IPv${info.family}`,
            port: info.port,
        };
    }
    return this._address || {};
};

// Node exposes `pending` as a prototype getter: true until the socket has a
// handle and has finished connecting.
Object.defineProperty(Socket.prototype, 'pending', {
    configurable: true,
    enumerable: false,
    get(this: Socket): boolean {
        return !(this._tcp || this._stream || this._httpOwned) || this.connecting;
    },
});

Socket.prototype.unref = function unref(this: Socket): Socket {
    this._refed = false;
    if (this._tcp) this._tcp.unref();
    if (this._stream) this._stream.unref();
    if (this._connectRequest?.timer) this._connectRequest.timer.unref();
    return this;
};

Socket.prototype.ref = function ref(this: Socket): Socket {
    this._refed = true;
    if (this._tcp) this._tcp.ref();
    if (this._stream) this._stream.ref();
    if (this._connectRequest?.timer) this._connectRequest.timer.ref();
    return this;
};

/** Sustained TCP read loop driven by Duplex _read */
Socket.prototype._startTcpRead = function _startTcpRead(this: Socket): void {
    if (!this._tcp || this._destroyed) return;
    // http/http2 steal the handle via _httpOwned; connect() still runs after the
    // 'connect' listener, so the read must not be reinstalled here.
    if (this._httpOwned) return;
    // _read can be pulled before connect() resolves; startRead() on an
    // unconnected handle throws ENOTCONN.
    if (this._connecting) return;
    // The loop persists via onread/startRead; a later resume() must not restart
    // it (EALREADY).
    if (this._tcpReadStarted) return;
    this._tcpReadStarted = true;

    this._tcp.onread = (result: NativeReadResult, error: NativeReadError) => {
        handleSocketRead(this, result, error);
    };

    this._tcp.startRead();
};

/** Sustained read loop driven by the core upgrade handle. The handle replays
 *  any bytes the HTTP parser already buffered (upgradeLeftover) on the first
 *  onReadable call, so post-handshake WebSocket frames are never dropped. */
Socket.prototype._startUpgradeRead = function _startUpgradeRead(this: Socket): void {
    if (!this._upgradeHandle || this._destroyed) return;
    // Same idempotency requirement as _startTcpRead — see comment there.
    if (this._upgradeReadStarted) return;
    this._upgradeReadStarted = true;
    this._upgradeHandle.onReadable((data) => {
        handleSocketRead(this, data, undefined);
    }, (err) => {
        destroyWithReadError(this, err);
    });
};

/** Duplex _read — called when consumer wants data */
Socket.prototype._read = function _read(this: Socket, size: number): void {
    if (this._destroyed) return;
    // HTTP-owned sockets never pump the raw TCP — core owns the read loop.
    if (this._httpOwned) return;
    if (this._upgradeHandle) {
        this._startUpgradeRead();
    } else if (this._tcp) {
        this._startTcpRead();
    } else if (this._stream) {
        this._startPipeRead();
    }
};

/** Duplex _write — called by _writeBuffered with one chunk at a time */
Socket.prototype._write = function _write(this: Socket, chunk: string | Uint8Array, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    // Only a DESTROYED socket refuses writes. Receiving the peer's FIN closes
    // the read half only — the write half stays open until we shut it down, so
    // Node happily writes after 'end' regardless of allowHalfOpen. Rejecting
    // with EPIPE on `_peerEnded` was the second half of the data-loss bug
    // documented in handleSocketEof.
    if (this._destroyed) {
        callback(Object.assign(new Error('Socket is destroyed'), {
            code: 'ERR_SOCKET_CLOSED',
            syscall: 'write',
        }));
        return;
    }

    if (this._connecting) {
        let settled = false;
        const cleanup = () => {
            this.off('connect', onConnect);
            this.off('error', onError);
            this.off('close', onClose);
        };
        const settle = (err?: Error | null) => {
            if (settled) return;
            settled = true;
            cleanup();
            callback(err);
        };
        const onConnect = () => {
            cleanup();
            this._write(chunk, encoding, callback);
        };
        const onError = (err: Error) => settle(normalizeErrnoError(err, 'write'));
        const onClose = () => settle(Object.assign(new Error('Socket is closed'), {
            code: 'ERR_SOCKET_CLOSED',
            syscall: 'write',
        }));
        this.once('connect', onConnect);
        this.once('error', onError);
        this.once('close', onClose);
        return;
    }

    const buffer = typeof chunk === 'string' ? engine.encodeString(chunk) : chunk;

    // Core owns the wire; an app write must not dual-write the same TCP as H1.
    if (this._httpOwned) {
        callback(Object.assign(new Error('Socket is owned by the HTTP server'), {
            code: 'ERR_SOCKET_HTTP_SERVER',
            syscall: 'write',
        }));
        return;
    }

    if (this._upgradeHandle) {
        this._upgradeHandle.write(buffer).then(() => {
            this.bytesWritten += buffer.byteLength;
            refreshSocketTimeout(this);
            callback();
        }).catch((err: Error) => {
            callback(normalizeErrnoError(err, 'write'));
        });
    } else if (this._tcp) {
        this._tcp.write(buffer).then((written: number) => {
            this.bytesWritten += written;
            refreshSocketTimeout(this);
            callback();
        }).catch((err: Error) => {
            callback(normalizeErrnoError(err, 'write'));
        });
    } else if (this._stream) {
        this._stream.write(buffer).then(() => {
            this.bytesWritten += buffer.byteLength;
            refreshSocketTimeout(this);
            callback();
        }).catch((err: Error) => {
            callback(normalizeErrnoError(err, 'write'));
        });
    } else {
        callback(new Error('Socket not connected'));
    }
};

Socket.prototype._final = function _final(this: Socket, callback: (error?: Error | null) => void): void {
    if (this._destroyed) {
        callback();
        return;
    }

    // HTTP core owns half-close / end; facade does not shutdown the handle.
    if (this._httpOwned) {
        callback();
        return;
    }

    if (this._connecting) {
        let settled = false;
        const cleanup = () => {
            this.off('connect', onConnect);
            this.off('error', onError);
            this.off('close', onClose);
        };
        const settle = (err?: Error | null) => {
            if (settled) return;
            settled = true;
            cleanup();
            callback(err);
        };
        const onConnect = () => {
            cleanup();
            Socket.prototype._final!.call(this, callback);
        };
        const onError = (err: Error) => settle(normalizeErrnoError(err, 'shutdown'));
        const onClose = () => settle();
        this.once('connect', onConnect);
        this.once('error', onError);
        this.once('close', onClose);
        return;
    }

    this.writable = false;
    this._writable = false;

    const closingUpgradeHandle = !!this._upgradeHandle;
    let shutdownResult: Promise<void> | void;
    try {
        if (this._upgradeHandle) {
            this._upgradeHandle.close();
            shutdownResult = undefined;
        } else if (this._stream) {
            shutdownResult = this._stream.shutdown();
        } else if (this._tcp) {
            shutdownResult = this._tcp.shutdown();
        } else {
            shutdownResult = undefined;
        }
    } catch (err) {
        callback(normalizeErrnoError(err, 'shutdown'));
        return;
    }

    this.readyState = this._peerEnded ? 'closed' : 'readOnly';
    Promise.resolve(shutdownResult).then(() => {
        callback();
        queueMicrotask(() => {
            if (closingUpgradeHandle && !this._destroyed) {
                this.destroy();
                return;
            }
            if (this._peerEnded && this.writableFinished && !this._destroyed) {
                this.destroy();
            }
        });
    }, (err) => {
        if (
            (this._destroyed || this._peerEnded || this.readyState === 'closed') &&
            matchesErrnoCode(err, 'ECANCELED', 'EBADF', 'EPIPE')
        ) {
            callback();
            return;
        }
        callback(normalizeErrnoError(err, 'shutdown'));
    });
};

Socket.prototype.destroy = function destroy(this: Socket, error?: Error): Socket {
    if (this._destroyed) return this;
    if (this._peerEnded && !error && !this.readableEnded && this._readableState.buffer.length === 0) {
        this._readableState.ended = true;
        this._emitReadableEndIfNeeded();
    }
    this._destroyed = true;
    this._peerEnded = true;
    this._connecting = false;
    this.connecting = false;
    this.readyState = 'closed';
    this.readable = false;
    this.writable = false;
    const connectRequest = this._connectRequest;
    this._connectRequest = null;
    if (connectRequest) cancelConnectRequest(connectRequest);

    if (this._timeoutId) {
        clearTimeout(this._timeoutId);
        this._timeoutId = null;
    }

    if (this._httpOwned) {
        // Ask core to drop the connection; do not closeTcp on a borrowed handle.
        closeQuietly(this._httpOwned);
        this._httpOwned = null;
    } else if (this._tcp) {
        // resetAndDestroy(): RST instead of the graceful shutdown-and-drain, so
        // the peer observes ECONNRESET even with in-flight unread bytes.
        if (this._resetPending) (this._tcp as CModuleStreams.TCP & { reset(): void }).reset();
        else closeQuietly(this._tcp);
        this._tcp = null;
    }

    if (this._stream) {
        stopPipeReadQuietly(this._stream);
        closeQuietly(this._stream);
        this._stream = null;
    }

    if (this._upgradeHandle) {
        closeQuietly(this._upgradeHandle);
        this._upgradeHandle = null;
    }

    // Sync parent Duplex destroyed state
    this.destroyed = true;

    // Defer both events so callers can attach listeners after destroy().
    deferTick(() => {
        if (error) emitErrorQuietly(this, normalizeErrnoError(error));
        this.emit('close', !!error);
    });

    return this;
};

/** Node 18+ resetAndDestroy: tear down with a TCP RST instead of the graceful
 *  shutdown-and-drain, so the peer observes ECONNRESET immediately even with
 *  unread bytes in flight. Pending writes are discarded, matching Node, and
 *  the resetting side reports ECONNRESET through the regular destroy(error)
 *  event flow. */
Socket.prototype.resetAndDestroy = function resetAndDestroy(this: Socket): Socket {
    if (this._destroyed) return this;
    this._resetPending = true;
    const err = Object.assign(new Error('Socket is reset'), {
        code: 'ECONNRESET',
    }) as NodeJS.ErrnoException;
    return this.destroy(err);
};

/**
 * An app write to an HTTP-owned socket facade is refused, without making it a
 * stream fault (that would ECONNRESET the live connection). See node-internals.md
 * "HTTP-owned socket write".
 */
const duplexWrite = Duplex.prototype.write;
Socket.prototype.write = function write(
    this: Socket,
    chunk: unknown,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
): boolean {
    if (this._httpOwned && !this._destroyed) {
        const cb = typeof encoding === 'function' ? encoding : callback;
        const err = Object.assign(new Error('Socket is owned by the HTTP server'), {
            code: 'ERR_SOCKET_HTTP_SERVER',
            syscall: 'write',
        });
        // Callback first, then 'error' — the order of the previous path.
        queueMicrotask(() => {
            if (cb) cb(err);
            this.emit('error', err);
        });
        return false;
    }
    return duplexWrite.call(this, chunk, encoding, callback);
};

Object.defineProperty(Socket.prototype, 'constructor', {
    value: Socket,
    writable: true,
    configurable: true,
});

flattenPrototype(Socket.prototype);
