/**
 * WebSocket client and server (RFC 6455).
 * Includes frame parsing/building, masking/unmasking, ping/pong heartbeats, close handoff,
 * fragmented messages, and a WebSocketStream wrapper.
 */

import { HttpResponseParser } from "@cnojs/http/h1";
import { type ISocket } from "@cnojs/http/socket";
import { Headers } from "./headers";
import { clientConnector, HttpClient } from './fetch/http-client';
import { assert } from "../utils/assert";
import { buildRequest, connectHttp, readHeaders } from "../utils/http";
import { arrayBufferBackedBytes, bytesToArrayBuffer, concatChunks, toOwnedBytes, sanitizeSurrogates } from "../utils/bytes";
import { getTierLimits } from '../utils/memory-tier';
import { captureUserNetworkCallFrames, getWebSocketHook, invokeNetworkHookQuietly, type NetworkCallFrame, type NetworkSource, type WSFrameInfo } from '../utils/network-hooks';
import { configureServerWebSocketBackpressure, sendServerWebSocketMessage } from '../utils/websocket-backpressure';
import { CloseEvent, DOMException, ErrorEvent, Event, EventTarget, MessageEvent } from "./events";

const engine = import.meta.use('engine');
const algo = import.meta.use('algorithm');
const crypto = import.meta.use('crypto');
const timers = import.meta.use('timers');
const textMod = import.meta.use('text');
const failWebSocket = Symbol('cno.failWebSocket');
export const closeServerWebSocket = Symbol('cno.server.closeWebSocket');
export { configureServerWebSocketBackpressure, sendServerWebSocketMessage } from '../utils/websocket-backpressure';

/** RFC 6455 requires invalid UTF-8 to fail the connection with status 1007.
 *  Kept separate from non-fatal decoders: different options must not share. */
const utf8FatalDecoder = new textMod.Decoder('utf-8', { fatal: true });
const decodeTextFrame = (payload: Uint8Array): string => utf8FatalDecoder.decode(payload);

type Uint8Array = globalThis.Uint8Array<ArrayBuffer>;
type IWSSocket = Pick<ISocket, 'onReadable' | 'stopReading' | 'write' | 'close'>;

let _wsIdCounter = 0;
const wsTs = () => Date.now() / 1000;

function toError(error: unknown, fallback?: string): Error {
    if (engine.isError(error)) return error as Error;
    return new Error(fallback ?? String(error));
}

/** Closing a handle a racing teardown already closed is expected, not an error. */
function closeQuietly(handle: { close(): unknown }): void {
    try {
        handle.close();
    } catch {
        // Already closed.
    }
}

function errorReadableControllerQuietly(controller: { error(error?: unknown): void }, error: Error): void {
    try {
        controller.error(error);
    } catch {
        // Preserve the original WebSocket error path.
    }
}

/**
 * Encode a Uint8Array slice to base64 for hook reporting.
 * Caps at HOOK_PAYLOAD_CAP bytes to avoid huge string allocations for large binary frames.
 */
function hookBase64(payload: Uint8Array): string {
    const src = payload.byteLength <= hookPayloadCap ? payload : payload.subarray(0, hookPayloadCap);
    return crypto.base64Encode(src);
}

function toWebSocketUrl(url: string): string {
    if (url.startsWith('http://')) return `ws://${url.slice('http://'.length)}`;
    if (url.startsWith('https://')) return `wss://${url.slice('https://'.length)}`;
    return url;
}

function normalizeClientWebSocketUrl(input: string | URL): string {
    const raw = String(input);
    const url = new URL(raw);
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
        throw new DOMException(`The URL's scheme must be either 'ws' or 'wss'. '${url.protocol.slice(0, -1)}' is not allowed.`, 'SyntaxError');
    }
    if (raw.includes('#')) {
        throw new DOMException('WebSocket URL must not contain a fragment', 'SyntaxError');
    }
    return url.href;
}

function validateProtocols(protocols?: unknown): string[] {
    if (protocols === undefined || protocols === null) return [];
    let raw: unknown[];
    if (typeof protocols === 'string') {
        raw = [protocols];
    } else if (typeof protocols === 'object' || typeof protocols === 'function') {
        const iterator = Reflect.get(protocols, Symbol.iterator);
        if (typeof iterator !== 'function') return [];
        raw = Array.from(protocols as Iterable<unknown>);
    } else {
        return [];
    }
    // WebIDL types `protocols` as `USVString or sequence<USVString>`, so a failed
    // conversion to USVString is a TypeError, whereas a malformed or duplicated
    // token below is a SyntaxError DOMException. `String(sym)` is the one ToString
    // path that does NOT throw for a symbol -- it yields "Symbol(x)", which would
    // then fall through to the token regex and surface as the wrong error type.
    // Node v24 and Deno 2.9 both throw a plain TypeError here (OBSERVED).
    const list = raw.map((protocol) => {
        if (typeof protocol === 'symbol') {
            throw new TypeError('Cannot convert a Symbol value to a string');
        }
        return String(protocol);
    });
    const seen = new Set<string>();
    for (const protocol of list) {
        if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(protocol)) {
            throw new DOMException('Invalid Sec-WebSocket-Protocol value', 'SyntaxError');
        }
        if (seen.has(protocol)) {
            throw new DOMException(`The subprotocol '${protocol}' is duplicated`, 'SyntaxError');
        }
        seen.add(protocol);
    }
    return list;
}

function normalizeCloseCode(value: unknown): number {
    const code = Math.trunc(Number(value));
    if (code === WebSocketCloseCode.NORMAL || (code >= 3000 && code <= 4999)) return code;
    throw new DOMException('The close code must be 1000 or in the range 3000 to 4999', 'InvalidAccessError');
}

function isValidReceivedCloseCode(code: number): boolean {
    return code === 1000
        || code === 1001
        || code === 1002
        || code === 1003
        || (code >= 1007 && code <= 1014)
        || (code >= 3000 && code <= 4999);
}

function encodeCloseReason(reason: string): Uint8Array {
    const reasonBytes = reason ? engine.encodeString(sanitizeSurrogates(reason)) : new Uint8Array(0);
    if (reasonBytes.byteLength > 123) {
        throw new DOMException('The close reason must not be longer than 123 bytes', 'SyntaxError');
    }
    return reasonBytes;
}

function responseHeaderValues(headers: Array<[string, string]>, name: string): string[] {
    return headers.filter(([headerName]) => headerName === name).map(([, value]) => value.trim());
}

function responseHeaderHasToken(values: string[], token: string): boolean {
    const expected = token.toLowerCase();
    return values.some((value) => value.split(',').some((part) => part.trim().toLowerCase() === expected));
}

export enum OpCode {
    CONTINUATION = 0x0, TEXT = 0x1, BINARY = 0x2,
    CLOSE = 0x8, PING = 0x9, PONG = 0xA
}

export enum WebSocketReadyState {
    CONNECTING = 0, OPEN = 1, CLOSING = 2, CLOSED = 3
}

export enum ServerWebSocketCloseMode { Abort, Handshake, AfterWrite }

export enum WebSocketCloseCode {
    NORMAL = 1000, GOING_AWAY = 1001, PROTOCOL_ERROR = 1002, UNSUPPORTED_DATA = 1003,
    NO_STATUS = 1005, ABNORMAL = 1006, INVALID_PAYLOAD = 1007, POLICY_VIOLATION = 1008,
    MESSAGE_TOO_BIG = 1009, EXTENSION_REQUIRED = 1010, INTERNAL_ERROR = 1011,
    SERVICE_RESTART = 1012, TRY_AGAIN_LATER = 1013, BAD_GATEWAY = 1014,
    TLS_HANDSHAKE_FAIL = 1015
}

export interface ServerWebSocketMeta {
    source: NetworkSource;
    requestId: string;
    url: string;
    requestHeaders?: Array<[string, string]>;
    responseStatus?: number;
    responseHeaders?: Array<[string, string]>;
    callFrames?: NetworkCallFrame[];
}

export interface ServerWebSocketConnection {
    socket: IWSSocket;
    metadata?: ServerWebSocketMeta;
}

interface WebSocketOptions {
    protocols?: string | string[];
    headers?: HeadersInit;
    client?: HttpClient;
}

interface WebSocketFrame { fin: boolean; opcode: OpCode; payload: Uint8Array; }
interface WebSocketEventMap { open: Event; message: MessageEvent; error: ErrorEvent; close: globalThis.CloseEvent; }

const MAX_BUFFERED_AMOUNT = 8 * 1024 * 1024;
// A masked client frame needs 14 bytes of header, leaving no room for a
// successful fragmented message within the 8 MiB wire-byte cap.
const SEND_FRAGMENT_SIZE = MAX_BUFFERED_AMOUNT - 14;

const { streamHighWaterMark: HIGH_WATER_MARK, hookPayloadCap } = getTierLimits();

class SendQueue {
    private queue: Array<{ data: Uint8Array; bufferedBytes: number; resolve: () => void; reject: (e: Error) => void }> = [];
    private pending = false;
    private _bufferedAmount = 0;
    private queuedWireBytes = 0;
    private onBufferedAmountChange?: (amount: number) => void;
    get bufferedAmount() { return this._bufferedAmount; }

    constructor(private connection: IWSSocket | null, private readonly isClient: boolean, private readonly onClose: () => void) {}

    setBufferedAmountChangeHandler(handler: (amount: number) => void): void {
        this.onBufferedAmountChange = handler;
    }

    reserveData(bytes: number): boolean {
        if (this._bufferedAmount + bytes > MAX_BUFFERED_AMOUNT) return false;
        this._bufferedAmount += bytes;
        if (bytes > 0) this.onBufferedAmountChange?.(this._bufferedAmount);
        return true;
    }

    releaseData(bytes: number, notify = true): void {
        this._bufferedAmount = Math.max(0, this._bufferedAmount - bytes);
        if (notify && bytes > 0) this.onBufferedAmountChange?.(this._bufferedAmount);
    }

    private enqueue(data: Uint8Array, bufferedBytes = 0, precounted = false): Promise<void> {
        if ((!precounted && this._bufferedAmount + bufferedBytes > MAX_BUFFERED_AMOUNT)
            || this.queuedWireBytes + data.length > MAX_BUFFERED_AMOUNT) {
            if (precounted) this.releaseData(bufferedBytes, false);
            return Promise.reject(new Error('WebSocket buffer is full'));
        }
        if (!precounted) this._bufferedAmount += bufferedBytes;
        this.queuedWireBytes += data.length;
        return new Promise((resolve, reject) => {
            this.queue.push({ data, bufferedBytes, resolve, reject });
            if (this.connection) this.drain();
        });
    }

    setConnection(conn: IWSSocket): void { this.connection = conn; if (this.queue.length > 0) this.drain(); }

    private async drain(): Promise<void> {
        if (this.pending || !this.connection || this.queue.length === 0) return;
        this.pending = true;
        while (this.queue.length > 0 && this.connection) {
            const item = this.queue.shift()!;
            try {
                await this.connection.write(item.data);
                this.releaseData(item.bufferedBytes); item.resolve();
                this.queuedWireBytes -= item.data.length;
            } catch (e) {
                this.releaseData(item.bufferedBytes, false); item.reject(toError(e));
                this.queuedWireBytes -= item.data.length;
                this.connection = null; this.onClose(); this.flushQueue(new Error('Connection closed')); return;
            }
        }
        this.pending = false;
    }

    private buildFrame(opcode: OpCode, payload: Uint8Array, fin: boolean): Uint8Array {
        const payloadLength = payload.length;
        const lengthBytes = payloadLength <= 125 ? 0 : payloadLength <= 65535 ? 2 : 8;
        const headerLength = 2 + lengthBytes + (this.isClient ? 4 : 0);
        const frame = new Uint8Array(headerLength + payloadLength);
        frame[0] = (fin ? 0x80 : 0) | opcode;
        frame[1] = (this.isClient ? 0x80 : 0) | (lengthBytes === 0 ? payloadLength : lengthBytes === 2 ? 126 : 127);
        if (lengthBytes > 0) {
            const header = new DataView(frame.buffer);
            if (lengthBytes === 2) header.setUint16(2, payloadLength);
            else header.setUint32(6, payloadLength);
        }

        if (this.isClient) {
            const maskKey = frame.subarray(headerLength - 4, headerLength);
            crypto.randomFill(maskKey);
            algo.wsMaskInto(payload, maskKey, frame, headerLength);
        } else { frame.set(payload, headerLength); }
        return frame;
    }

    private flushQueue(error: Error): void {
        while (this.queue.length > 0) {
            const item = this.queue.shift()!;
            this.releaseData(item.bufferedBytes, false);
            this.queuedWireBytes -= item.data.length;
            item.reject(error);
        }
    }

    enqueueFrame(opcode: OpCode, payload: Uint8Array, precounted = false): Promise<void> {
        const isData = opcode === OpCode.TEXT || opcode === OpCode.BINARY;
        if (!isData || this.isClient || payload.length <= SEND_FRAGMENT_SIZE)
            return this.enqueue(this.buildFrame(opcode, payload, true), isData ? payload.length : 0, precounted);

        if (!precounted && this._bufferedAmount + payload.length > MAX_BUFFERED_AMOUNT)
            return Promise.reject(new Error('WebSocket buffer is full'));

        // Push all frames synchronously — drain() runs asynchronously later, so
        // the entire set is in the queue before any frame is written.
        const promises: Promise<void>[] = [];
        let offset = 0;
        let firstFrame = true;
        const frames: Array<{ frame: Uint8Array; payloadLength: number }> = [];
        let wireBytes = 0;
        while (offset < payload.length) {
            const end = Math.min(offset + SEND_FRAGMENT_SIZE, payload.length);
            const chunk = payload.subarray(offset, end);
            const fin = end === payload.length;
            const frameOpcode = firstFrame ? opcode : OpCode.CONTINUATION;
            const frame = this.buildFrame(frameOpcode, chunk, fin);
            frames.push({ frame, payloadLength: chunk.length });
            wireBytes += frame.length;
            offset = end;
            firstFrame = false;
        }
        if (this.queuedWireBytes + wireBytes > MAX_BUFFERED_AMOUNT) {
            if (precounted) this.releaseData(payload.length, false);
            return Promise.reject(new Error('WebSocket buffer is full'));
        }
        if (!precounted) this._bufferedAmount += payload.length;
        for (const { frame, payloadLength } of frames) {
            this.queuedWireBytes += frame.length;
            promises.push(new Promise((resolve, reject) => {
                this.queue.push({ data: frame, bufferedBytes: payloadLength, resolve, reject });
            }));
        }
        if (this.connection) this.drain();
        // Observe every fragment promise. Returning only the final one leaves
        // earlier write failures as unhandled rejections when the queue aborts.
        return Promise.all(promises).then(() => undefined);
    }

    close(): void { this.connection = null; this.flushQueue(new Error('WebSocket closed')); }
}

export class WebSocket extends EventTarget implements globalThis.WebSocket {
    static readonly CONNECTING = WebSocketReadyState.CONNECTING;
    static readonly OPEN = WebSocketReadyState.OPEN;
    static readonly CLOSING = WebSocketReadyState.CLOSING;
    static readonly CLOSED = WebSocketReadyState.CLOSED;
    readonly CONNECTING = WebSocketReadyState.CONNECTING;
    readonly OPEN = WebSocketReadyState.OPEN;
    readonly CLOSING = WebSocketReadyState.CLOSING;
    readonly CLOSED = WebSocketReadyState.CLOSED;

    public url: string;
    public protocol: string = '';
    public extensions: string = '';
    private _binaryType: 'blob' | 'arraybuffer' = 'blob';

    public get binaryType(): 'blob' | 'arraybuffer' { return this._binaryType; }
    public set binaryType(value: 'blob' | 'arraybuffer') {
        if (value === 'blob' || value === 'arraybuffer') this._binaryType = value;
    }

    private _readyState: WebSocketReadyState = WebSocketReadyState.CONNECTING;
    private connection: IWSSocket | null = null;
    private readonly isClient: boolean;
    // Receive-side buffer: chunks are appended and merged lazily.
    // The buffer is merged lazily — only when a complete frame cannot be parsed from
    // the existing chunks. After merging, the remainder is kept as a single subarray
    // (zero-copy view) to avoid repeated allocations.
    private _rxChunks: Uint8Array[] = [];
    private _rxTotal = 0;    // total unconsumed bytes across all chunks
    private fragments: Uint8Array[] = [];
    private fragmentOpcode: OpCode | null = null;
    private _fragmentBytes = 0;
    private pingInterval: number | null = null;
    private pongTimeout: number | null = null;
    private _wsKey: string = '';
    private _initiatorCallFrames?: NetworkCallFrame[];
    private _closeTimer: number | null = null;
    private _failed = false;
    private _failureError: Error | null = null;
    private _closeReceived = false;
    private _closeFrame?: { code: number; reason: string; sent: Promise<void> };
    private _openEventPending = false;
    private _deferredReadFailure: Error | null = null;
    private _deferredReadEof = false;
    private readonly sendQueue: SendQueue;
    #serverBackpressureLimit = 0;
    #serverBackpressured = false;
    #serverDrainHandler?: () => void;
    private dataSendChain: Promise<void> = Promise.resolve();
    private _netRequestId: string = '';
    private _serverMeta?: ServerWebSocketMeta;
    private _serverHandshakeEmitted = false;
    private requestedProtocols: string[] = [];

    public onopen: ((this: globalThis.WebSocket, ev: globalThis.Event) => unknown) | null = null;
    public onmessage: ((this: globalThis.WebSocket, ev: globalThis.MessageEvent) => unknown) | null = null;
    public onerror: ((this: globalThis.WebSocket, ev: globalThis.ErrorEvent | globalThis.Event) => unknown) | null = null;
    public onclose: ((ev: globalThis.CloseEvent) => unknown) | null = null;

    get bufferedAmount(): number { return this.sendQueue.bufferedAmount; }
    get readyState(): WebSocketReadyState { return this._readyState; }

    [failWebSocket](error: Error): void {
        this.handleConnectionFailure(error);
    }

    [closeServerWebSocket](mode: ServerWebSocketCloseMode): void {
        if (mode === ServerWebSocketCloseMode.Abort) {
            this.handleClose(WebSocketCloseCode.NO_STATUS, '', true);
            return;
        }
        const afterWrite = mode === ServerWebSocketCloseMode.AfterWrite;
        this.initiateClose(WebSocketCloseCode.GOING_AWAY, afterWrite ? 'Server closed' : 'Server shutting down');
        this.startCloseTimer();
        const frame = this._closeFrame;
        if (afterWrite && frame) {
            frame.sent.then(
                () => this.handleClose(frame.code, frame.reason, this._closeReceived),
                error => this.handleConnectionFailure(error),
            );
        }
    }

    private emitOpen(): void {
        const event = new Event('open');
        this.dispatchEvent(event);
        this.onopen?.(event);
    }

    private scheduleOpen(): void {
        this._openEventPending = true;
        timers.setTimeout(() => {
            this._openEventPending = false;
            if (this._readyState === WebSocketReadyState.OPEN) this.emitOpen();
            if (this._rxTotal > 0 && this._readyState !== WebSocketReadyState.CLOSED) this.processFrames();
            const failure = this._deferredReadFailure;
            this._deferredReadFailure = null;
            const readEof = this._deferredReadEof;
            this._deferredReadEof = false;
            if (failure && this._readyState !== WebSocketReadyState.CLOSED
                && !(readEof && this._closeReceived)) this.handleConnectionFailure(failure);
        }, 0);
    }

    constructor(url: string | URL, protocols?: string | string[] | WebSocketOptions);
    constructor(connection: Promise<ServerWebSocketConnection>, isServer: true);
    constructor(urlOrConnection: string | URL | Promise<ServerWebSocketConnection>, protocolsOrIsServer?: string | string[] | WebSocketOptions | true) {
        super();
        const isServerConnection = protocolsOrIsServer === true && engine.isPromise(urlOrConnection);
        this.isClient = !isServerConnection;
        this.url = isServerConnection ? '' : normalizeClientWebSocketUrl(urlOrConnection as string | URL);
        this.sendQueue = new SendQueue(null, this.isClient, () => this.handleConnectionFailure(new Error('Connection closed')));
        if (!isServerConnection) {
            const options = protocolsOrIsServer && typeof protocolsOrIsServer === 'object' && !(Symbol.iterator in protocolsOrIsServer)
                ? protocolsOrIsServer : undefined;
            const client = options?.client;
            if (client != null && !HttpClient.isHttpClient(client)) {
                throw new TypeError("Failed to construct 'WebSocket': Argument 2 `client` must be a Deno.HttpClient");
            }
            this.requestedProtocols = validateProtocols(options ? options.protocols : protocolsOrIsServer);
            this.connectClient(client ?? undefined, new Headers(options?.headers));
        } else {
            (urlOrConnection as Promise<ServerWebSocketConnection>).then(({ socket: conn, metadata }) => {
                if (this._readyState !== WebSocketReadyState.CONNECTING) {
                    closeQuietly(conn);
                    return;
                }
                this._serverMeta = metadata;
                this.url = metadata?.url ? toWebSocketUrl(metadata.url) : '';
                this._netRequestId = metadata?.requestId ?? '';
                this._initiatorCallFrames = metadata?.callFrames;
                this._readyState = WebSocketReadyState.OPEN; this.connection = conn; this.sendQueue.setConnection(conn);
                this.emitServerHandshakeEvents();
                this.scheduleOpen();
                this.startReceiving();
            }).catch(err => { this.handleConnectionFailure(toError(err, 'Connection failed')); });
        }
    }

    private async connectClient(client: HttpClient | undefined, headers: Headers): Promise<void> {
        try {
            const url = new URL(this.url);

            const wsHook = getWebSocketHook();
            if (wsHook) {
                this._netRequestId = `ws-${++_wsIdCounter}`;
                this._initiatorCallFrames = captureUserNetworkCallFrames();
            }

            const onSocket = (socket: IWSSocket) => {
                if (this._readyState === WebSocketReadyState.CONNECTING) this.connection = socket;
                else closeQuietly(socket);
            };
            const connection = client ? await client[clientConnector](url, onSocket) : await connectHttp(url, onSocket);
            if (this._readyState !== WebSocketReadyState.CONNECTING) {
                closeQuietly(connection.socket);
                return;
            }
            this.connection = connection.socket;

            await this.sendHandshake(url, headers, connection.requestTarget, connection.proxyAuthorization);
            await this.receiveHandshake();
            if (this._readyState !== WebSocketReadyState.CONNECTING) {
                closeQuietly(connection.socket);
                this.connection = null;
                return;
            }

            this._readyState = WebSocketReadyState.OPEN;
            this.sendQueue.setConnection(connection.socket);
            this.scheduleOpen();
            this.startReceiving();
            this.startPingTimer();
        } catch (err) { this.handleConnectionFailure(toError(err)); }
    }

    private async sendHandshake(url: URL, headers: Headers, requestTarget?: string, proxyAuthorization?: string): Promise<void> {
        assert(this.connection, "Connection is not established");
        this._wsKey = this.generateWebSocketKey();
        headers.delete('host');
        headers.delete('content-length');
        headers.delete('transfer-encoding');
        headers.delete('sec-websocket-protocol');
        headers.delete('sec-websocket-extensions');
        headers.set('Upgrade', 'websocket');
        headers.set('Connection', 'Upgrade');
        headers.set('Sec-WebSocket-Version', '13');
        headers.set('Sec-WebSocket-Key', this._wsKey);
        if (this.requestedProtocols.length > 0) {
            headers.set('Sec-WebSocket-Protocol', this.requestedProtocols.join(', '));
        }
        if (proxyAuthorization) headers.set('Proxy-Authorization', proxyAuthorization);
        if (this._netRequestId) {
            const wsHook = getWebSocketHook();
            if (wsHook) {
                invokeNetworkHookQuietly(() => {
                    wsHook.onCreated?.({
                        source: 'fetch',
                        requestId: this._netRequestId,
                        url: url.href,
                        requestHeaders: Array.from(headers.entries()),
                        callFrames: this._initiatorCallFrames,
                        timestamp: wsTs(),
                    });
                });
            }
        }
        await this.connection.write(buildRequest({ method: 'GET', url, headers, requestTarget }));
    }

    private async receiveHandshake(): Promise<void> {
        assert(this.connection, "Connection is not established");
        const parser = new HttpResponseParser();
        const { status, headers, leftover } = await readHeaders(this.connection, parser);

        if (status !== 101) throw new Error(`WebSocket handshake failed: ${status}`);
        const upgrade = responseHeaderValues(headers, 'upgrade');
        const connection = responseHeaderValues(headers, 'connection');
        if (!responseHeaderHasToken(upgrade, 'websocket') || !responseHeaderHasToken(connection, 'upgrade')) {
            throw new Error('Invalid WebSocket handshake response');
        }
        const accepts = responseHeaderValues(headers, 'sec-websocket-accept');
        if (accepts.length === 0) throw new Error('Missing Sec-WebSocket-Accept header');
        if (accepts.length !== 1 || accepts[0] !== this.computeAcceptKey(this._wsKey)) {
            throw new Error('Invalid Sec-WebSocket-Accept header');
        }

        const negotiatedHeaders = responseHeaderValues(headers, 'sec-websocket-protocol');
        if (negotiatedHeaders.length > 1 || negotiatedHeaders[0]?.includes(',')) {
            throw new Error('Server selected multiple WebSocket subprotocols');
        }
        const negotiated = negotiatedHeaders[0] ?? '';
        if (negotiated && !this.requestedProtocols.includes(negotiated)) {
            throw new Error('Server selected an unsupported WebSocket subprotocol');
        }
        this.protocol = negotiated;
        const extensions = responseHeaderValues(headers, 'sec-websocket-extensions');
        if (extensions.length > 0) {
            // This implementation never offers extensions, so the server cannot
            // unilaterally activate one in its response.
            throw new Error('Server selected an unsolicited WebSocket extension');
        }
        this.extensions = '';

        if (this._netRequestId) {
            const wsHook = getWebSocketHook();
            if (wsHook) {
                invokeNetworkHookQuietly(() => {
                    wsHook.onHandshake?.({ source: 'fetch', requestId: this._netRequestId, status, headers, timestamp: wsTs() });
                });
            }
        }
        if (leftover && leftover.byteLength > 0) {
            this._rxChunks.push(leftover);
            this._rxTotal += leftover.byteLength;
        }
    }

    private generateWebSocketKey(): string {
        const key = new Uint8Array(16);
        crypto.randomFill(key);
        return crypto.base64Encode(key);
    }
    private computeAcceptKey(key: string): string { return crypto.base64Encode(crypto.sha1(engine.encodeString(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'))); }

    private startReceiving(): void {
        if (!this.connection) return;
        const conn = this.connection;
        const onReadError = (failure: Error): void => {
            this._deferredReadEof = false;
            if (this._openEventPending && this._readyState === WebSocketReadyState.OPEN) {
                this._deferredReadFailure = failure;
                return;
            }
            this.handleConnectionFailure(failure);
        };
        conn.onReadable(data => {
            if (data === null) {
                // EOF may follow CLOSE before the queued reply settles.
                if (this._closeReceived) return;
                const failure = new Error('Connection closed');
                if (this._openEventPending && this._readyState === WebSocketReadyState.OPEN) {
                    this._deferredReadFailure = failure;
                    this._deferredReadEof = true;
                    return;
                }
                return onReadError(failure);
            }
            if (data.length === 0 || this._closeReceived || this._readyState === WebSocketReadyState.CLOSED) return;
            this._rxChunks.push(data);
            this._rxTotal += data.length;
            if (this._openEventPending && this._readyState === WebSocketReadyState.OPEN) return;
            this.processFrames();
        }, onReadError);
        if (this._rxTotal > 0 && !this._openEventPending) queueMicrotask(() => this.processFrames());
    }

    private processFrames(): void {
        while (this._rxTotal > 0 && !this._closeReceived && this._readyState !== WebSocketReadyState.CLOSED) {
            const frame = this.parseFrame();
            if (!frame) break;
            this.handleFrame(frame);
        }
    }

    private parseFrame(): WebSocketFrame | null {
        if (this._rxTotal < 2) return null;

        // Ensure we have a single flat view for header inspection.
        // For the common path (one chunk already flat) this is a free subarray.
        let buffer: Uint8Array;
        if (this._rxChunks.length === 1) {
            const first = this._rxChunks[0];
            assert(first, 'WebSocket receive buffer is empty');
            buffer = first;
        } else {
            buffer = concatChunks(this._rxChunks);
            this._rxChunks = [buffer];
        }

        const header = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        const byte1 = header.getUint8(0), byte2 = header.getUint8(1);
        const fin    = (byte1 & 0x80) !== 0;
        const opcode =  byte1 & 0x0F;
        const masked = (byte2 & 0x80) !== 0;
        let payloadLength = byte2 & 0x7F;
        let offset = 2;
        const isControl = (opcode & 0x08) !== 0;
        const knownOpcode = opcode === OpCode.CONTINUATION
            || opcode === OpCode.TEXT
            || opcode === OpCode.BINARY
            || opcode === OpCode.CLOSE
            || opcode === OpCode.PING
            || opcode === OpCode.PONG;

        if ((byte1 & 0x70) !== 0 || !knownOpcode || (isControl && !fin) || masked === this.isClient) {
            this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Invalid WebSocket frame');
            return null;
        }
        if (isControl && payloadLength > 125) {
            this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Invalid control frame');
            return null;
        }

        if (payloadLength === 126) {
            if (this._rxTotal < 4) return null;
            payloadLength = header.getUint16(2);
            if (payloadLength < 126) {
                this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Non-minimal payload length');
                return null;
            }
            offset = 4;
        } else if (payloadLength === 127) {
            if (this._rxTotal < 10) return null;
            const high = header.getUint32(2);
            if ((high & 0x80000000) !== 0) {
                this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Invalid payload length');
                return null;
            }
            if (high !== 0) { this.failConnection(WebSocketCloseCode.MESSAGE_TOO_BIG, 'Frame payload too large'); return null; }
            payloadLength = header.getUint32(6);
            if (payloadLength <= 65535) {
                this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Non-minimal payload length');
                return null;
            }
            offset = 10;
        }
        if (payloadLength > MAX_BUFFERED_AMOUNT) {
            this.failConnection(WebSocketCloseCode.MESSAGE_TOO_BIG, 'Frame payload too large');
            return null;
        }

        let maskKey: Uint8Array | null = null;
        if (masked) {
            if (this._rxTotal < offset + 4) return null;
            // subarray — zero-copy view for the 4-byte mask key
            maskKey = buffer.subarray(offset, offset + 4);
            offset += 4;
        }
        if (this._rxTotal < offset + payloadLength) return null;

        const frameLength = offset + payloadLength;

        // payload: subarray (zero-copy) before masking; wsMask (C) produces the
        // unmasked result as a new Uint8Array — unavoidable for correctness.
        let payload = buffer.subarray(offset, offset + payloadLength);
        if (masked && maskKey && payload.length > 0) payload = arrayBufferBackedBytes(algo.wsMask(payload, maskKey));

        // Advance cursor: keep the remainder as a subarray — no copy.
        if (frameLength === this._rxTotal) {
            this._rxChunks = [];
        } else {
            this._rxChunks = [buffer.subarray(frameLength)];
        }
        this._rxTotal -= frameLength;

        return { fin, opcode, payload };
    }

    private handleFrame(frame: WebSocketFrame): void {
        switch (frame.opcode) {
            case OpCode.TEXT: case OpCode.BINARY:
                if (this.fragmentOpcode !== null) {
                    this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Expected continuation frame');
                    return;
                }
                if (frame.fin) this.emitMessage(frame.opcode, frame.payload);
                else {
                    this.fragmentOpcode = frame.opcode;
                    this.fragments = [frame.payload];
                    this._fragmentBytes = frame.payload.length;
                }
                break;
            case OpCode.CONTINUATION:
                if (this.fragmentOpcode === null) {
                    this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Unexpected continuation frame');
                    return;
                }
                this._fragmentBytes += frame.payload.length;
                if (this._fragmentBytes > MAX_BUFFERED_AMOUNT) {
                    this.failConnection(WebSocketCloseCode.MESSAGE_TOO_BIG, 'Message too large');
                    return;
                }
                this.fragments.push(frame.payload);
                if (frame.fin) {
                    const combined = concatChunks(this.fragments);
                    this.emitMessage(this.fragmentOpcode, combined);
                    this.fragmentOpcode = null;
                    this.fragments = [];
                    this._fragmentBytes = 0;
                }
                break;
            case OpCode.CLOSE: this.handleCloseFrame(frame.payload); break;
            case OpCode.PING: this.sendPong(frame.payload); break;
            case OpCode.PONG: this.handlePong(); break;
            default: this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Unknown opcode');
        }
    }

    public send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
        if (this._readyState === WebSocketReadyState.CONNECTING) {
            throw new DOMException('Sent before connected.', 'InvalidStateError');
        }
        if (this._readyState !== WebSocketReadyState.OPEN) return;
        const payload = this.encodeData(data);
        this.queueData(payload.opcode, payload.length, payload.bytes);
    }

    [configureServerWebSocketBackpressure](limit: number, onDrain: () => void): void {
        this.#serverBackpressureLimit = limit;
        this.#serverDrainHandler = onDrain;
        this.sendQueue.setBufferedAmountChangeHandler(amount => {
            if (!this.#serverBackpressured || this._readyState !== WebSocketReadyState.OPEN
                || amount > this.#serverBackpressureLimit) return;
            this.#serverBackpressured = false;
            this.#serverDrainHandler?.();
        });
    }

    [sendServerWebSocketMessage](data: string | ArrayBuffer | ArrayBufferView | Blob): number {
        if (this._readyState !== WebSocketReadyState.OPEN) return 0;
        const limit = this.#serverBackpressureLimit;
        if (limit > 0 && this.sendQueue.bufferedAmount > limit) return 0;
        const payload = this.encodeData(data);
        if (!this.sendQueue.reserveData(payload.length)) return 0;
        const pressured = limit > 0 && this.sendQueue.bufferedAmount > limit;
        if (pressured) this.#serverBackpressured = true;
        this.queueReservedData(payload.opcode, payload.length, payload.bytes);
        return pressured ? -1 : payload.length;
    }

    private encodeData(data: string | ArrayBuffer | ArrayBufferView | Blob): { opcode: OpCode; length: number; bytes: () => Uint8Array | Promise<Uint8Array> } {
        if (data instanceof Blob) {
            return { opcode: OpCode.BINARY, length: data.size, bytes: async () => {
                const buffer = await data.arrayBuffer();
                return new Uint8Array(buffer);
            } };
        } else if (engine.isArrayBuffer(data)) {
            const payload = toOwnedBytes(new Uint8Array(data as ArrayBuffer));
            return { opcode: OpCode.BINARY, length: payload.length, bytes: () => payload };
        } else if (ArrayBuffer.isView(data)) {
            const payload = toOwnedBytes(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            return { opcode: OpCode.BINARY, length: payload.length, bytes: () => payload };
        } else {
            if (typeof data === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
            const text = sanitizeSurrogates(String(data));
            // RFC 6455 text frames must be valid UTF-8, so WTF-8 is not an option.
            const payload = engine.encodeString(text);
            return { opcode: OpCode.TEXT, length: payload.length, bytes: () => payload };
        }
    }

    private queueData(opcode: OpCode, byteLength: number, payload: () => Uint8Array | Promise<Uint8Array>): void {
        if (!this.sendQueue.reserveData(byteLength)) {
            queueMicrotask(() => this.handleConnectionFailure(new Error('WebSocket buffer is full')));
            return;
        }
        this.queueReservedData(opcode, byteLength, payload);
    }

    private queueReservedData(opcode: OpCode, byteLength: number, payload: () => Uint8Array | Promise<Uint8Array>): void {
        const task = this.dataSendChain.then(async () => {
            if (!this.canSendQueuedData()) {
                this.sendQueue.releaseData(byteLength);
                return;
            }
            let bytes: Uint8Array;
            try { bytes = await payload(); }
            catch (error) {
                this.sendQueue.releaseData(byteLength, false);
                if (!this.canSendQueuedData()) return;
                throw toError(error, 'WebSocket data conversion failed');
            }
            if (!this.canSendQueuedData()) {
                this.sendQueue.releaseData(byteLength);
                return;
            }
            await this.sendFrame(opcode, bytes, true);
        });
        this.dataSendChain = task.catch(error => {
            this.handleConnectionFailure(toError(error, 'WebSocket send failed'));
        });
    }

    private canSendQueuedData(): boolean {
        return !this._closeReceived && !this._failed
            && (this._readyState === WebSocketReadyState.OPEN || this._readyState === WebSocketReadyState.CLOSING);
    }

    private async sendFrame(opcode: OpCode, payload: Uint8Array, precounted = false): Promise<void> {
        // A CLOSE frame is sent *while* readyState is already CLOSING (RFC 6455
        // §5.5.1 requires the closing handshake), so only data frames need OPEN.
        const isData = opcode === OpCode.TEXT || opcode === OpCode.BINARY;
        const okState = opcode === OpCode.CLOSE
            ? (this._readyState === WebSocketReadyState.OPEN || this._readyState === WebSocketReadyState.CLOSING)
            : this._readyState === WebSocketReadyState.OPEN
                || (isData && precounted && this._readyState === WebSocketReadyState.CLOSING
                    && !this._closeReceived && !this._failed);
        if (!okState) {
            if (precounted) this.sendQueue.releaseData(payload.length);
            throw new Error('WebSocket is not open');
        }
        let handedToQueue = false;
        try {
            if (this._netRequestId && isData) {
                const wsHook = getWebSocketHook();
                if (wsHook) {
                    const hookPayload = opcode === OpCode.TEXT
                        ? decodeTextFrame(payload)
                        : hookBase64(payload);
                    const frame: WSFrameInfo = {
                        source: this.isClient ? 'fetch' : 'serve',
                        requestId: this._netRequestId, opcode, masked: this.isClient,
                        payloadData: hookPayload,
                        payloadLength: payload.byteLength, timestamp: wsTs(),
                    };
                    invokeNetworkHookQuietly(() => { wsHook.onFrameSent?.(frame); });
                }
            }
            // Data frames may be fragmented; control frames (PING/PONG/CLOSE) must not.
            const queued = this.sendQueue.enqueueFrame(opcode, payload, precounted);
            handedToQueue = true;
            await queued;
        } catch (error) {
            if (precounted && !handedToQueue) this.sendQueue.releaseData(payload.length, false);
            throw error;
        }
    }

    public close(code: number = WebSocketCloseCode.NORMAL, reason: string = ''): void {
        const normalizedCode = normalizeCloseCode(code);
        const normalizedReason = sanitizeSurrogates(String(reason));
        const reasonBytes = encodeCloseReason(normalizedReason);
        if (this._readyState === WebSocketReadyState.CONNECTING) {
            this._readyState = WebSocketReadyState.CLOSING;
            if (this.connection) {
                closeQuietly(this.connection);
                this.connection = null;
            }
            // Failing a connection queues the error/close tasks. It must not put
            // a CLOSE frame into a send queue that has no socket yet.
            timers.setTimeout(() => {
                if (this._readyState === WebSocketReadyState.CLOSING) {
                    this.handleConnectionFailure(new Error('WebSocket closed while connecting'));
                }
            }, 0);
            return;
        }
        this.initiateClose(normalizedCode, normalizedReason, reasonBytes);
    }

    /** Protocol-generated close codes are not subject to the public API's code allow-list. */
    private initiateClose(code: number, reason: string, reasonBytes = encodeCloseReason(reason)): void {
        if (this._readyState === WebSocketReadyState.CLOSING || this._readyState === WebSocketReadyState.CLOSED) return;
        this._readyState = WebSocketReadyState.CLOSING;
        const payload = new Uint8Array(2 + reasonBytes.length);
        payload[0] = (code >> 8) & 0xFF; payload[1] = code & 0xFF;
        if (reasonBytes.length > 0) payload.set(reasonBytes, 2);
        this.queueCloseFrame(payload, code, reason).then(
            () => this.startCloseTimer(),
            () => this.handleConnectionFailure(new Error('WebSocket close frame could not be sent')),
        );
    }

    private startCloseTimer(): void {
        if (this._readyState !== WebSocketReadyState.CLOSING || this._closeTimer !== null) return;
        this._closeTimer = timers.setTimeout(() => {
            this._closeTimer = null;
            this.handleConnectionFailure(this._failureError ?? new Error('WebSocket closing handshake timed out'));
        }, 1000);
    }

    private queueCloseFrame(payload: Uint8Array, code: number, reason: string): Promise<void> {
        if (this._closeFrame) return this._closeFrame.sent;
        const sent = this.dataSendChain.then(() => {
            if (this._readyState !== WebSocketReadyState.CLOSING) {
                throw new Error('WebSocket is not closing');
            }
            return this.sendFrame(OpCode.CLOSE, payload);
        });
        this._closeFrame = { code, reason, sent };
        return sent;
    }

    private failConnection(code: number, reason: string): void {
        // Once a frame has made the connection fail, none of the bytes already
        // buffered beside it may be interpreted as a fresh frame. In particular,
        // retaining a rejected header would parse it again when the peer's CLOSE
        // response arrives and would abort an otherwise valid close handshake.
        this._rxChunks = [];
        this._rxTotal = 0;
        this._failed = true;
        const failure = this._failureError ?? new Error(reason || 'WebSocket protocol error');
        this._failureError = failure;
        if (this._readyState === WebSocketReadyState.OPEN) {
            this._readyState = WebSocketReadyState.CLOSING;
            const reasonBytes = encodeCloseReason(reason);
            const payload = new Uint8Array(2 + reasonBytes.length);
            payload[0] = (code >> 8) & 0xff;
            payload[1] = code & 0xff;
            payload.set(reasonBytes, 2);
            const finish = () => this.handleConnectionFailure(failure);
            this.startCloseTimer();
            // The protocol close code is sent on the wire, but a failed WebSocket
            // connection is exposed to script as the reserved code 1006.
            this.sendFrame(OpCode.CLOSE, payload).then(finish, finish);
        } else if (this._readyState === WebSocketReadyState.CLOSING) {
            // A malformed peer frame cannot complete an in-flight close
            // handshake. Do not let initiateClose() silently ignore it.
            this.handleConnectionFailure(failure);
        }
    }

    private handleConnectionFailure(error: Error): void {
        if (this._readyState === WebSocketReadyState.CLOSED) return;
        this.handleClose(WebSocketCloseCode.ABNORMAL, '', false, error);
    }

    private handleCloseFrame(payload: Uint8Array): void {
        let code = WebSocketCloseCode.NO_STATUS; let reason = '';
        if (payload.length === 1) {
            this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Invalid close payload');
            return;
        }
        if (payload.length >= 2) {
            const codeHi = payload[0], codeLo = payload[1];
            if (codeHi !== undefined && codeLo !== undefined) code = (codeHi << 8) | codeLo;
            if (!isValidReceivedCloseCode(code)) {
                this.failConnection(WebSocketCloseCode.PROTOCOL_ERROR, 'Invalid close code');
                return;
            }
            if (payload.length > 2) {
                try {
                    reason = decodeTextFrame(payload.slice(2));
                } catch {
                    this.failConnection(WebSocketCloseCode.INVALID_PAYLOAD, 'Invalid UTF-8');
                    return;
                }
            }
        }
        // RFC 6455: after receiving CLOSE, discard any further data. This also
        // prevents a data frame coalesced after CLOSE in the same socket read
        // from being delivered while the echo write is still pending.
        this._closeReceived = true;
        this._rxChunks = [];
        this._rxTotal = 0;
        if (this._readyState === WebSocketReadyState.OPEN) {
            this._readyState = WebSocketReadyState.CLOSING;
        }
        if (this._failed) {
            this.handleConnectionFailure(this._failureError ?? new Error('WebSocket protocol error'));
        } else {
            // CLOSING does not prove our CLOSE reached the wire; the echo must
            // settle before handleClose() destroys the socket.
            this.startCloseTimer();
            this.queueCloseFrame(payload, code, reason)
                .then(() => { this.handleClose(code, reason, true); })
                .catch(() => { this.handleConnectionFailure(new Error('WebSocket close response could not be sent')); });
        }
    }

    private handleClose(code: number, reason: string, cleanHandshake = false, failureError?: Error): void {
        if (this._readyState === WebSocketReadyState.CLOSED) return;
        if (code === WebSocketCloseCode.ABNORMAL && !failureError) {
            failureError = new Error(reason || 'WebSocket connection failed');
        }
        if (this._closeTimer !== null) {
            timers.clearTimeout(this._closeTimer);
            this._closeTimer = null;
        }
        this._readyState = WebSocketReadyState.CLOSED;
        this.stopPingTimer();
        this.sendQueue.close();
        if (this.connection) {
            closeQuietly(this.connection);
            this.connection = null;
        }
        // Release receive data even when the transport closes mid-frame.
        this._rxChunks = [];
        this._rxTotal = 0;
        this.fragments = [];
        this.fragmentOpcode = null;
        this._fragmentBytes = 0;

        if (this._netRequestId) {
            const wsHook = getWebSocketHook();
            if (wsHook) {
                invokeNetworkHookQuietly(() => {
                    wsHook.onClosed?.({ source: this.isClient ? 'fetch' : 'serve', requestId: this._netRequestId, code, reason, timestamp: wsTs() });
                });
            }
            this._netRequestId = '';
        }

        // wasClean reflects whether the closing handshake completed, not which
        // code was used: close(3001) or a peer's 1001 is still a clean close.
        // Message delivery and connection-close notifications use the same task
        // queue. A data frame preceding CLOSE in one read must be observed first.
        timers.setTimeout(() => {
            if (failureError) {
                try { this.emitError(failureError); } catch { /* event handlers cannot suppress close */ }
            }
            const event = new CloseEvent('close', { code, reason, wasClean: cleanHandshake }, true);
            this.dispatchEvent(event);
            this.onclose?.(event);
        }, 0);
    }

    private sendPong(payload: Uint8Array): void {
        if (this._readyState === WebSocketReadyState.OPEN) {
            this.sendFrame(OpCode.PONG, payload).catch(() => {});
        }
    }
    private handlePong(): void {
        if (this.pongTimeout !== null) {
            timers.clearTimeout(this.pongTimeout);
            this.pongTimeout = null;
        }
    }

    private startPingTimer(): void {
        this.pingInterval = timers.setInterval(() => {
            if (this._readyState === WebSocketReadyState.OPEN) {
                this.sendFrame(OpCode.PING, new Uint8Array(0)).catch(() => {});
                this.pongTimeout = timers.setTimeout(() => {
                    this.handleConnectionFailure(new Error('WebSocket ping timed out'));
                }, 5000);
            }
        }, 30000);
    }

    private stopPingTimer(): void {
        if (this.pingInterval !== null) {
            timers.clearInterval(this.pingInterval);
            this.pingInterval = null;
        }
        if (this.pongTimeout !== null) {
            timers.clearTimeout(this.pongTimeout);
            this.pongTimeout = null;
        }
    }

    private emitMessage(opcode: OpCode, payload: Uint8Array): void {
        let data: string | ArrayBuffer | Blob;
        if (opcode === OpCode.TEXT) {
            try {
                data = decodeTextFrame(payload);
            } catch {
                this.failConnection(WebSocketCloseCode.INVALID_PAYLOAD, 'Invalid UTF-8');
                return;
            }
        }
        else data = this.binaryType === 'arraybuffer' ? bytesToArrayBuffer(payload) : new Blob([payload]);

        if (this._netRequestId) {
            const wsHook = getWebSocketHook();
            if (wsHook) {
                // `data` already holds the decoded TEXT payload; decode again
                // would re-pay a full O(n) UTF-8 pass per frame.
                const hookPayload = opcode === OpCode.TEXT
                    ? (data as string)
                    : hookBase64(payload);
                const frame: WSFrameInfo = {
                    source: this.isClient ? 'fetch' : 'serve',
                    requestId: this._netRequestId, opcode, masked: !this.isClient,
                    payloadData: hookPayload,
                    payloadLength: payload.byteLength, timestamp: wsTs(),
                };
                invokeNetworkHookQuietly(() => {
                    wsHook.onFrameReceived?.(frame);
                });
            }
        }

        timers.setTimeout(() => {
            const event = new MessageEvent('message', { data }, true);
            this.dispatchEvent(event); this.onmessage?.(event);
        }, 0);
    }

    private emitError(error: Error): void {
        const event = new ErrorEvent('error', { error, message: error.message }, true);
        this.dispatchEvent(event); this.onerror?.(event);
    }

    private emitServerHandshakeEvents(): void {
        const meta = this._serverMeta;
        const wsHook = getWebSocketHook();
        if (!meta || !wsHook || !this._netRequestId || this._serverHandshakeEmitted) return;
        this._serverHandshakeEmitted = true;
        invokeNetworkHookQuietly(() => {
            wsHook.onCreated?.({
                source: meta.source,
                requestId: this._netRequestId,
                url: toWebSocketUrl(meta.url),
                requestHeaders: meta.requestHeaders,
                callFrames: meta.callFrames,
                timestamp: wsTs(),
            });
        });
        if (meta.responseStatus != null && meta.responseHeaders) {
            const responseStatus = meta.responseStatus;
            const responseHeaders = meta.responseHeaders;
            invokeNetworkHookQuietly(() => {
                wsHook.onHandshake?.({
                    source: meta.source,
                    requestId: this._netRequestId,
                    status: responseStatus,
                    headers: responseHeaders,
                    timestamp: wsTs(),
                });
            });
        }
    }

    addEventListener<K extends keyof WebSocketEventMap>(
        type: K,
        listener: ((this: WebSocket, ev: WebSocketEventMap[K]) => void) | EventListenerObject | null,
        options?: boolean | AddEventListenerOptions
    ): void {
        super.addEventListener(type, listener as EventListenerOrEventListenerObject | null, options);
    }
    removeEventListener<K extends keyof WebSocketEventMap>(
        type: K,
        listener: ((this: WebSocket, ev: WebSocketEventMap[K]) => void) | EventListenerObject | null,
        options?: boolean | EventListenerOptions
    ): void {
        super.removeEventListener(type, listener as EventListenerOrEventListenerObject | null, options);
    }

    get [Symbol.toStringTag]() {
        return 'WebSocket';
    }
}

export interface WebSocketStreamOptions { protocols?: string | string[]; }
export interface WebSocketStreamConnection { readable: ReadableStream<Uint8Array | string>; writable: WritableStream<Uint8Array | string>; extensions: string; protocol: string; }

export class WebSocketStream {
    private ws: WebSocket;
    private readableController: ReadableStreamDefaultController<string | Uint8Array> | null = null;
    private messageChain: Promise<void> = Promise.resolve();
    private messageError: Error | null = null;
    private readonly openState = Promise.withResolvers<WebSocketStreamConnection>();
    private readonly closeState = Promise.withResolvers<{ closeCode: number; reason: string }>();
    readonly opened = this.openState.promise;
    readonly closed = this.closeState.promise;

    constructor(url: string | URL, options?: WebSocketStreamOptions) {
        void this.closed.catch(() => {});
        this.ws = new WebSocket(url, options?.protocols);
        this.ws.binaryType = 'arraybuffer';
        this.ws.addEventListener('open', () => {
            this.openState.resolve({
                readable: this.createReadableStream(), writable: this.createWritableStream(),
                extensions: this.ws.extensions, protocol: this.ws.protocol
            });
        });
        this.ws.addEventListener('message', (event: MessageEvent) => {
            const data = event.data;
            this.messageChain = this.messageChain.then(async () => {
                const controller = this.readableController;
                if (!controller || this.messageError) return;
                if (typeof data === 'string') controller.enqueue(data);
                else if (engine.isArrayBuffer(data)) controller.enqueue(new Uint8Array(data as ArrayBuffer));
                else if (data instanceof Blob) {
                    const buffer = await data.arrayBuffer();
                    controller.enqueue(new Uint8Array(buffer));
                }
            }).catch(err => {
                const error = toError(err, 'Message processing failed');
                this.messageError = error;
                if (this.readableController) {
                    errorReadableControllerQuietly(this.readableController, error);
                    this.readableController = null;
                }
                this.ws[failWebSocket](error);
            });
        });
        this.ws.addEventListener('close', (e: globalThis.CloseEvent) => {
            void this.messageChain.then(() => {
                if (this.readableController) {
                    if (this.messageError) errorReadableControllerQuietly(this.readableController, this.messageError);
                    else closeQuietly(this.readableController);
                    this.readableController = null;
                }
                if (this.messageError) this.closeState.reject(this.messageError);
                else if (e.wasClean) this.closeState.resolve({ closeCode: e.code, reason: e.reason });
                else this.closeState.reject(new Error('WebSocket connection closed abnormally'));
            });
        });
        this.ws.addEventListener('error', () => {
            const error = new Error('WebSocket connection failed');
            this.openState.reject(error);
            if (this.readableController) {
                errorReadableControllerQuietly(this.readableController, error);
                this.readableController = null;
            }
        });
    }

    get binaryType(): 'blob' | 'arraybuffer' { return this.ws.binaryType; }
    set binaryType(value: 'blob' | 'arraybuffer') { this.ws.binaryType = value; }
    get bufferedAmount(): number { return this.ws.bufferedAmount; }
    get extensions(): string { return this.ws.extensions; }
    get protocol(): string { return this.ws.protocol; }
    get readyState(): WebSocketReadyState { return this.ws.readyState; }
    get url(): string { return this.ws.url; }

    close(closeInfo?: { closeCode?: number; reason?: string }): void {
        this.ws.close(closeInfo?.closeCode ?? WebSocketCloseCode.NORMAL, closeInfo?.reason ?? '');
    }

    private createReadableStream(): ReadableStream<Uint8Array | string> {
        const source: UnderlyingDefaultSource<Uint8Array | string> = {
            start: controller => { this.readableController = controller; },
            cancel: reason => { this.close({ reason: String(reason) }); }
        };
        return new ReadableStream(source, { highWaterMark: HIGH_WATER_MARK });
    }

    private createWritableStream(): WritableStream<Uint8Array | string> {
        return new WritableStream<Uint8Array | string>({
            write: async (chunk, controller) => {
                if (this.ws.readyState !== WebSocketReadyState.OPEN) {
                    controller.error(new Error('WebSocket is not open'));
                    return;
                }
                this.ws.send(chunk);
                while (this.ws.bufferedAmount > HIGH_WATER_MARK) await new Promise<void>(resolve => timers.setTimeout(resolve, 16));
            },
            close: () => { this.close(); },
            abort: reason => { this.close({ reason: String(reason) }); }
        }, { highWaterMark: HIGH_WATER_MARK });
    }

    get [Symbol.toStringTag]() {
        return 'WebSocketStream';
    }
}

export function createWebSocketFromConnection(connection: Promise<ServerWebSocketConnection>): WebSocket {
    return new WebSocket(connection, true);
}
