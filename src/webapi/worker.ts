import { EventTarget, MessageEvent, ErrorEvent, DOMException } from "./events";
import {
    decodeStructuredCloneFromPipe,
    encodeStructuredCloneForPipe,
    getTransferList,
    structuredCloneWithTransfer,
} from "../node/_internal/structured-clone";
import {
    MessagePort,
    addMessagePortDisentangleListener,
    closedSymbol,
    enqueueMessagePortMessage,
    isMessagePort,
    moveMessagePort,
} from "./messaging";
import {
    detachWorkerBroadcastPipe,
    handleBroadcastDelivery,
    handleWorkerBroadcastControl,
} from './broadcast-channel';
import { resolveObjectURLBytes } from './object-url';
import { assertWorkerPermission } from '../deno/worker-permissions';
import {
    createPipeRefLease,
    type PipeRefLease,
} from '../utils/worker-pipe-ref';
import { isNodeWorkerPipeMessage, nodeWorkerMessageBridge } from '../utils/node-worker-message-bridge';

const worker = import.meta.use('worker');
const crypto = import.meta.use('crypto');
const os = import.meta.use('os');
const timers = import.meta.use('timers');
const error = import.meta.use('error');
const evbus = import.meta.use('evbus');

const PORT_PLACEHOLDER = '__cno_transferred_message_port__';
type LocalPortEndpoint = {
    port: MessagePort;
    pipe: CModuleWorker.MessagePipe;
    pipeLease: PipeRefLease;
    listener: EventListener;
    nativeClose: () => void;
    removeDisentangleListener: () => void;
};
type RemotePortEndpoint = {
    port: MessagePort;
    pipe: CModuleWorker.MessagePipe;
    pipeLease: PipeRefLease;
    nativeClose: () => void;
    removeDisentangleListener: () => void;
};

// A transferred port is backed by a native MessagePipe. Keep the pipe in the
// registry entry so worker shutdown can release every closure and queued port
// belonging to that worker instead of retaining them in process-global maps.
const localPortEndpoints = new Map<string, LocalPortEndpoint>();
const remotePorts = new Map<string, RemotePortEndpoint>();

type PortPlaceholder = { [PORT_PLACEHOLDER]: string };
type MessagePipePayload = { data: unknown; transfer?: { ports?: string[] } };
type RecordLike = Record<PropertyKey, unknown>;
type WorkerMessageHandler = NonNullable<globalThis.Worker['onmessage']>;
type WorkerMessageErrorHandler = NonNullable<globalThis.Worker['onmessageerror']>;
type WorkerErrorHandler = NonNullable<globalThis.Worker['onerror']>;

function isRecord(value: unknown): value is RecordLike {
    return (typeof value === 'object' || typeof value === 'function') && value !== null;
}

function currentRuntimeConfig(): unknown {
    // Resolved config published by the CLI on its `cno.runtime` channel.
    return evbus.get('cno.runtime', 'workerRuntimeConfig');
}

function workerEntrySpecifier(specifier: string | URL): string {
    const raw = specifier.toString();
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return raw;
    }
    if (url.protocol !== 'blob:') return raw;
    const payload = resolveObjectURLBytes(url);
    if (!payload) return raw;
    const mime = payload.type || 'application/javascript';
    return `data:${mime};base64,${crypto.base64Encode(payload.bytes)}`;
}

// User arrays are enveloped by encodeStructuredCloneForPipe before reaching the pipe.
const BLOB_LOOKUP = '__cno_blob_lookup';
type BlobPayload = ReturnType<typeof resolveObjectURLBytes>;

function createParentBlobUrls(pipe: CModuleWorker.MessagePipe) {
    const pending = new Map<string, PromiseWithResolvers<BlobPayload>>();
    const lease = createPipeRefLease(pipe, false);
    let closed = false;
    let generation = 0;
    const clear = () => {
        generation++;
        for (const lookup of pending.values()) lookup.resolve(null);
        pending.clear();
        lease.unref();
    };
    return {
        resolve(url: string): Promise<BlobPayload> {
            if (closed || !/^blob:/i.test(url)) return Promise.resolve(null);
            const existing = pending.get(url);
            if (existing) return existing.promise;
            const lookup = Promise.withResolvers<BlobPayload>();
            pipe.postMessage([BLOB_LOOKUP, url, generation]);
            pending.set(url, lookup);
            lease.ref();
            return lookup.promise;
        },
        receive(frame: unknown): boolean {
            if (!Array.isArray(frame) || frame[0] !== BLOB_LOOKUP) return false;
            const [, url, serial, payload] = frame;
            if (serial !== generation) return true;
            const lookup = pending.get(url);
            if (lookup) {
                pending.delete(url);
                if (!pending.size) lease.unref();
                lookup.resolve(payload);
            }
            return true;
        },
        clear,
        close(): void {
            closed = true;
            clear();
            lease.release();
        },
    };
}

async function sendBlobUrl(pipe: CModuleWorker.MessagePipe, url: string, generation: number): Promise<void> {
    try {
        const payload = resolveObjectURLBytes(url) ?? await parentBlobUrls?.resolve(url);
        if (payload) {
            pipe.postMessage([BLOB_LOOKUP, url, generation, payload]);
            return;
        }
    } catch { /* unreadable or uncloneable Blob */ }
    try {
        pipe.postMessage([BLOB_LOOKUP, url, generation, null]);
    } catch { /* worker already closed */ }
}

function isPromiseRejectionEvent(value: Event): value is PromiseRejectionEvent {
    return isRecord(value) && 'reason' in value && typeof value.preventDefault === 'function';
}

function isClosedPort(port: MessagePort): boolean {
    return port[closedSymbol];
}

function isPipeEof(value: unknown): boolean {
    return isRecord(value) && Reflect.get(value, 'code') === error.errno.EOF;
}

function isNativePipeFailure(value: unknown): boolean {
    return isRecord(value) && typeof Reflect.get(value, 'code') === 'number';
}

function generateId(): string {
    const bytes = new Uint8Array(8);
    crypto.randomFill(bytes);
    return crypto.hexEncode(bytes) + Date.now().toString(36);
}

function isPortPlaceholder(value: unknown): value is PortPlaceholder {
    return isRecord(value)
        && typeof value[PORT_PLACEHOLDER] === 'string'
        && Object.keys(value).length === 1;
}

function createRemotePort(id: string, pipe: CModuleWorker.MessagePipe): MessagePort {
    const existing = remotePorts.get(id);
    if (existing) return existing.port;

    const port = new MessagePort();
    const close = port.close.bind(port);
    const endpoint: RemotePortEndpoint = {
        port,
        pipe,
        pipeLease: createPipeRefLease(pipe),
        nativeClose: close,
        removeDisentangleListener: () => {},
    };
    port.postMessage = (message: unknown, transferOrOptions?: Transferable[] | StructuredSerializeOptions) => {
        if (isClosedPort(port)) {
            throw new DOMException('MessagePort is closed', 'InvalidStateError');
        }
        const encoded = encodeMessageForPipe(message, transferOrOptions, pipe);
        pipe.postMessage({ __cno_port_message: { id, ...encoded } });
    };
    port.close = () => {
        if (isClosedPort(port)) return;
        closeRemotePortEndpoint(id, endpoint, true);
    };
    remotePorts.set(id, endpoint);
    endpoint.removeDisentangleListener = addMessagePortDisentangleListener(port, (closed) => {
        closeRemotePortEndpoint(id, endpoint, closed);
    });
    return port;
}

function revivePortPlaceholders(value: unknown, pipe: CModuleWorker.MessagePipe, seen = new Map<object, unknown>()): unknown {
    if (!value || typeof value !== 'object') return value;
    if (isPortPlaceholder(value)) return createRemotePort(value[PORT_PLACEHOLDER], pipe);
    if (seen.has(value)) return seen.get(value);
    seen.set(value, value);

    if (value instanceof Map) {
        const entries = Array.from(value.entries());
        value.clear();
        for (const [key, item] of entries) {
            value.set(revivePortPlaceholders(key, pipe, seen), revivePortPlaceholders(item, pipe, seen));
        }
        return value;
    }
    if (value instanceof Set) {
        const entries = Array.from(value.values());
        value.clear();
        for (const item of entries) value.add(revivePortPlaceholders(item, pipe, seen));
        return value;
    }
    for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor) || !descriptor.writable) continue;
        (value as RecordLike)[key] = revivePortPlaceholders(descriptor.value, pipe, seen);
    }
    return value;
}

function bindLocalPortEndpoint(id: string, port: MessagePort, pipe: CModuleWorker.MessagePipe): void {
    const listener: EventListener = (event: Event) => {
        // The endpoint may have been torn down while a queued message was
        // being delivered. Avoid writing through a stale pipe in that case.
        const endpoint = localPortEndpoints.get(id);
        if (!endpoint || endpoint.port !== port || endpoint.pipe !== pipe || isClosedPort(port)) return;
        const messageEvent = event as MessageEvent;
        const encoded = encodeMessageForPipe(messageEvent.data, messageEvent.ports, pipe);
        pipe.postMessage({ __cno_port_message: { id, ...encoded } });
    };
    const previous = localPortEndpoints.get(id);
    if (previous) closeLocalPortEndpoint(id, previous, false);
    const endpoint: LocalPortEndpoint = {
        port,
        pipe,
        pipeLease: createPipeRefLease(pipe),
        listener,
        nativeClose: port.close.bind(port),
        removeDisentangleListener: () => {},
    };
    // Publish the endpoint before installing the lifecycle hook: registering a
    // hook on an already-closed port invokes it synchronously.
    localPortEndpoints.set(id, endpoint);
    port.close = () => {
        if (isClosedPort(port)) return;
        closeLocalPortEndpoint(id, endpoint, true);
    };
    port.addEventListener('message', listener);
    endpoint.removeDisentangleListener = addMessagePortDisentangleListener(port, (closed) => {
        closeLocalPortEndpoint(id, endpoint, closed);
    });
}

function closeLocalPortEndpoint(id: string, endpoint: LocalPortEndpoint, notifyPeer: boolean): void {
    if (localPortEndpoints.get(id) !== endpoint) return;
    localPortEndpoints.delete(id);
    endpoint.port.removeEventListener('message', endpoint.listener);
    endpoint.removeDisentangleListener();
    if (!isClosedPort(endpoint.port)) endpoint.nativeClose();
    if (notifyPeer) {
        try { endpoint.pipe.postMessage({ __cno_port_close: { id } }); } catch { /* pipe teardown already owns cleanup */ }
    }
    endpoint.pipeLease.release();
}

function closeRemotePortEndpoint(id: string, endpoint: RemotePortEndpoint, notifyPeer: boolean): void {
    if (remotePorts.get(id) !== endpoint) return;
    remotePorts.delete(id);
    endpoint.removeDisentangleListener();
    if (!isClosedPort(endpoint.port)) endpoint.nativeClose();
    if (notifyPeer) {
        try { endpoint.pipe.postMessage({ __cno_port_close: { id } }); } catch { /* pipe teardown already owns cleanup */ }
    }
    endpoint.pipeLease.release();
}

type CleanupResult = { hasError: boolean; error: unknown };

function recordCleanupError(result: CleanupResult, error: unknown): void {
    if (!result.hasError) {
        result.hasError = true;
        result.error = error;
    }
}

/** Release all transferred ports and their listeners associated with a pipe. */
function detachWorkerPortPipe(pipe: CModuleWorker.MessagePipe, notifyPeer = false): CleanupResult {
    const result: CleanupResult = { hasError: false, error: undefined };
    const closeEndpoint = (id: string, endpoint: LocalPortEndpoint | RemotePortEndpoint): void => {
        try {
            if ('listener' in endpoint) closeLocalPortEndpoint(id, endpoint, notifyPeer);
            else closeRemotePortEndpoint(id, endpoint, notifyPeer);
        } catch (error) {
            // A failed endpoint teardown must not prevent the remaining
            // endpoints from releasing their routes and leases.
            try { endpoint.pipeLease.release(); } catch { /* best effort */ }
            recordCleanupError(result, error);
        }
    };
    for (const [id, endpoint] of localPortEndpoints) {
        if (endpoint.pipe === pipe) closeEndpoint(id, endpoint);
    }
    for (const [id, endpoint] of remotePorts) {
        if (endpoint.pipe === pipe) closeEndpoint(id, endpoint);
    }
    return result;
}

function detachWorkerPipeResources(
    pipe: CModuleWorker.MessagePipe,
    notifyPeer = false,
): CleanupResult {
    const result: CleanupResult = { hasError: false, error: undefined };
    try {
        detachWorkerBroadcastPipe(pipe);
    } catch (error) {
        recordCleanupError(result, error);
    } finally {
        try {
            const portResult = detachWorkerPortPipe(pipe, notifyPeer);
            if (portResult.hasError) recordCleanupError(result, portResult.error);
        } catch (error) {
            // Keep the event and lease cleanup paths alive even if the
            // endpoint registry itself fails while being traversed.
            recordCleanupError(result, error);
        }
    }
    return result;
}

function encodeMessageForPipe(
    message: unknown,
    transferOrOptions: Transferable[] | StructuredSerializeOptions | undefined,
    pipe: CModuleWorker.MessagePipe,
): MessagePipePayload {
    const portIds = new Map<MessagePort, string>();
    const getPortId = (port: MessagePort) => {
        let id = portIds.get(port);
        if (!id) {
            id = generateId();
            portIds.set(port, id);
        }
        return id;
    };
    const data = structuredCloneWithTransfer<unknown, MessagePort, PortPlaceholder>(message, transferOrOptions, {
        isPort: isMessagePort,
        createPortClone(port) {
            return { [PORT_PLACEHOLDER]: getPortId(port) };
        },
        commitPortTransfer(port, clone) {
            bindLocalPortEndpoint(clone[PORT_PLACEHOLDER], moveMessagePort(port), pipe);
        },
        isUntransferable: (item) => isMessagePort(item) && isClosedPort(item),
    });
    const encodedData = encodeStructuredCloneForPipe(data);
    const ports = getTransferList(transferOrOptions)
        .filter(isMessagePort)
        .map(getPortId);
    return ports.length > 0 ? { data: encodedData, transfer: { ports } } : { data: encodedData };
}

function postEncodedMessage(pipe: CModuleWorker.MessagePipe, encoded: MessagePipePayload): void {
    pipe.postMessage(encoded.transfer
        ? { __cno_data: encoded.data, __cno_transfer: encoded.transfer }
        : encoded.data);
}

function decodeMessageFromPipe(rawData: unknown, pipe: CModuleWorker.MessagePipe): { data: unknown; ports: MessagePort[] } {
    let data = rawData;
    if (isRecord(rawData) && rawData.__cno_transfer) {
        data = Reflect.get(rawData, '__cno_data');
    }
    const rawTransfer = isRecord(rawData) ? Reflect.get(rawData, '__cno_transfer') : undefined;
    const rawPorts = isRecord(rawTransfer) ? Reflect.get(rawTransfer, 'ports') : undefined;
    const portIds = Array.isArray(rawPorts) ? rawPorts.filter((id): id is string => typeof id === 'string') : [];
    const ports = portIds.map((id) => createRemotePort(id, pipe));
    return { data: revivePortPlaceholders(decodeStructuredCloneFromPipe(data), pipe), ports };
}

function errorFromWorkerPayload(payload: unknown, fallbackMessage: string): Error {
    if (payload instanceof Error) return payload;
    const record = isRecord(payload) ? payload : {};
    const name = typeof record.name === 'string' ? record.name : 'Error';
    const message = typeof record.message === 'string' ? record.message : fallbackMessage;
    const ctor = name === 'TypeError' ? TypeError
        : name === 'RangeError' ? RangeError
        : name === 'ReferenceError' ? ReferenceError
        : name === 'SyntaxError' ? SyntaxError
        : Error;
    const error = new ctor(message);
    error.name = name;
    if (typeof record.stack === 'string') {
        Object.defineProperty(error, 'stack', {
            value: record.stack,
            configurable: true,
        });
    }
    return error;
}

function errorPayload(error: unknown, fallbackMessage: string): { name: string; message: string; stack?: string } {
    if (error instanceof Error) {
        return {
            name: error.name,
            message: error.message,
            stack: typeof error.stack === 'string' ? error.stack : undefined,
        };
    }
    return { name: 'Error', message: fallbackMessage };
}

function handlePortControlMessage(rawData: unknown, pipe: CModuleWorker.MessagePipe): boolean {
    if (!isRecord(rawData)) return false;

    const portMessage = rawData.__cno_port_message;
    if (isRecord(portMessage) && typeof portMessage.id === 'string') {
        const localCandidate = localPortEndpoints.get(portMessage.id);
        const localEndpoint = localCandidate?.pipe === pipe ? localCandidate : undefined;
        const remoteCandidate = remotePorts.get(portMessage.id);
        const remoteEndpoint = remoteCandidate?.pipe === pipe ? remoteCandidate : undefined;
        if (!localEndpoint && !remoteEndpoint) {
            const orphanIds = new Set<string>([portMessage.id]);
            const transfer = portMessage.transfer;
            const rawPorts = isRecord(transfer) ? transfer.ports : undefined;
            if (Array.isArray(rawPorts)) {
                for (const id of rawPorts) if (typeof id === 'string') orphanIds.add(id);
            }
            for (const id of orphanIds) {
                try { pipe.postMessage({ __cno_port_close: { id } }); } catch { break; }
            }
            return true;
        }
        const decoded = decodeMessageFromPipe(portMessage.transfer
            ? { __cno_data: portMessage.data, __cno_transfer: portMessage.transfer }
            : portMessage.data, pipe);
        if (localEndpoint) {
            localEndpoint.port.postMessage(decoded.data, decoded.ports);
        } else if (remoteEndpoint) {
            enqueueMessagePortMessage(remoteEndpoint.port, decoded.data, decoded.ports);
        }
        return true;
    }

    const portClose = rawData.__cno_port_close;
    if (isRecord(portClose) && typeof portClose.id === 'string') {
        const localEndpoint = localPortEndpoints.get(portClose.id);
        if (localEndpoint?.pipe === pipe) closeLocalPortEndpoint(portClose.id, localEndpoint, false);
        const remoteEndpoint = remotePorts.get(portClose.id);
        if (remoteEndpoint?.pipe === pipe) closeRemotePortEndpoint(portClose.id, remoteEndpoint, false);
        return true;
    }

    return false;
}

class Worker extends EventTarget implements globalThis.Worker {
    #worker: CModuleWorker.Worker;
    #terminated = false;
    #onmessage: WorkerMessageHandler | null = null;
    #onmessageerror: WorkerMessageErrorHandler | null = null;
    #onerror: WorkerErrorHandler | null = null;
    #onmessageListener: ((ev: Event) => void) | null = null;
    #onmessageerrorListener: ((ev: Event) => void) | null = null;
    #onerrorListener: ((ev: Event) => void) | null = null;
    #messageQueue: MessageEvent[] = [];
    #messageConsumerReady = false;

    constructor(specifier: string | URL, options?: WorkerOptions) {
        super();
        assertWorkerPermission('run');
        const denied = options?.deno?.permissions === 'none';
        this.#worker = new worker.Worker({
            name: options?.name,
            '__cts_role': 'web',
            '__cts_entry': workerEntrySpecifier(specifier),
            '__cts_runtime_config': denied ? undefined : currentRuntimeConfig(),
            '__cno_denied_permissions': denied,
        });
        this.#setupMessagePipe();
    }

    #setupMessagePipe(): void {
        const p = this.#worker.messagePipe;
        
        p.onmessage = (rawData: unknown) => {
            if (this.#terminated) return;
            if (Array.isArray(rawData) && rawData[0] === BLOB_LOOKUP) {
                if (typeof rawData[1] === 'string' && typeof rawData[2] === 'number') void sendBlobUrl(p, rawData[1], rawData[2]);
                return;
            }
            if (handleWorkerBroadcastControl(p, rawData)) return;
            if (handlePortControlMessage(rawData, p)) return;

            if (isRecord(rawData)
                && ('__cno_node_worker_ready__' in rawData
                    || '__cno_node_worker_exit__' in rawData
                    || '__cno_node_worker_error__' in rawData)) return;

            if (isRecord(rawData)) {
                if (rawData.__cno_role === 'error') {
                    const fallbackMessage = typeof rawData.message === 'string' ? rawData.message : 'Unknown error';
                    const error = errorFromWorkerPayload(rawData.error, fallbackMessage);
                    const event = new ErrorEvent('error', {
                        message: error.message,
                        error,
                        filename: typeof rawData.filename === 'string' ? rawData.filename : '',
                        lineno: typeof rawData.lineno === 'number' ? rawData.lineno : 0,
                        colno: typeof rawData.colno === 'number' ? rawData.colno : 0,
                        cancelable: true,
                    }, true);
                    this.dispatchEvent(event);
                    return;
                }
            }

            const { data, ports } = decodeMessageFromPipe(rawData, p);
            this.#dispatchMessage(new MessageEvent('message', { data, ports }, true));
        };

        p.onmessageerror = (e: unknown) => {
            if (this.#terminated) return;
            if (isPipeEof(e)) {
                this.#terminated = true;
                try {
                    this.#detachMessagePipe(p);
                } catch {
                    // Preserve the native EOF/messageerror as the observable
                    // event; resource cleanup is best effort on this path.
                } finally {
                    try {
                        this.#worker.terminate();
                    } catch { /* the worker is already terminating */ }
                }
            }
            this.dispatchEvent(new MessageEvent('messageerror', { data: e }, true));
        };

        p.onclose = () => {
            if (this.#terminated) return;
            this.#terminated = true;
            this.#detachMessagePipe(p);
            this.#worker.terminate();
        };
    }

    get onmessage(): WorkerMessageHandler | null { return this.#onmessage; }
    set onmessage(value: WorkerMessageHandler | null) {
        if (this.#onmessageListener) {
            super.removeEventListener('message', this.#onmessageListener);
            this.#onmessageListener = null;
        }
        this.#onmessage = typeof value === 'function' ? value : null;
        if (this.#onmessage) {
            this.#onmessageListener = (event) => this.#onmessage?.call(this, event as globalThis.MessageEvent);
            super.addEventListener('message', this.#onmessageListener);
            this.#messageConsumerReady = true;
            this.#flushMessages();
        }
    }

    get onmessageerror(): WorkerMessageErrorHandler | null { return this.#onmessageerror; }
    set onmessageerror(value: WorkerMessageErrorHandler | null) {
        if (this.#onmessageerrorListener) {
            super.removeEventListener('messageerror', this.#onmessageerrorListener);
            this.#onmessageerrorListener = null;
        }
        this.#onmessageerror = typeof value === 'function' ? value : null;
        if (this.#onmessageerror) {
            this.#onmessageerrorListener = (event) => this.#onmessageerror?.call(this, event as globalThis.MessageEvent);
            super.addEventListener('messageerror', this.#onmessageerrorListener);
        }
    }

    get onerror(): WorkerErrorHandler | null { return this.#onerror; }
    set onerror(value: WorkerErrorHandler | null) {
        if (this.#onerrorListener) {
            super.removeEventListener('error', this.#onerrorListener);
            this.#onerrorListener = null;
        }
        this.#onerror = typeof value === 'function' ? value : null;
        if (this.#onerror) {
            this.#onerrorListener = (event) => this.#onerror?.call(this, event as globalThis.ErrorEvent);
            super.addEventListener('error', this.#onerrorListener);
        }
    }

    postMessage(message: unknown, transferOrOptions?: Transferable[] | StructuredSerializeOptions): void {
        if (this.#terminated) return;

        const encoded = encodeMessageForPipe(message, transferOrOptions, this.#worker.messagePipe);
        postEncodedMessage(this.#worker.messagePipe, encoded);
    }

    terminate(): void {
        if (this.#terminated) return;
        this.#terminated = true;
        this.#detachMessagePipe(this.#worker.messagePipe);
        return this.#worker.terminate();
    }

    addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void {
        super.addEventListener(type, listener, options);
        if (type === 'message' && listener) {
            this.#messageConsumerReady = true;
            this.#flushMessages();
        }
    }

    get [Symbol.toStringTag]() {
        return 'Worker';
    }

    #dispatchMessage(event: MessageEvent): void {
        if (!this.#messageConsumerReady) {
            this.#messageQueue.push(event);
            return;
        }
        this.dispatchEvent(event);
    }

    #flushMessages(): void {
        while (!this.#terminated && this.#messageQueue.length > 0) {
            const event = this.#messageQueue.shift();
            if (event !== undefined) this.#dispatchMessage(event);
        }
    }

    #detachMessagePipe(pipe: CModuleWorker.MessagePipe): void {
        this.#messageQueue.length = 0;
        pipe.onmessage = undefined;
        pipe.onmessageerror = undefined;
        pipe.onclose = undefined;
        detachWorkerPipeResources(pipe);
    }
}

let parentBlobUrls: ReturnType<typeof createParentBlobUrls> | undefined;
if (worker.isWorker) {
    const pipe = worker.pipe;
    if (!pipe) throw new Error('worker pipe was not created');
    const workerData = isRecord(worker.workerData) ? worker.workerData : undefined;
    const nodeWorker = workerData !== undefined && '__node_workerData' in workerData;
    if (workerData?.__cts_role === 'web') {
        parentBlobUrls = createParentBlobUrls(pipe);
        evbus.set('cno.runtime', 'parentBlobUrls', parentBlobUrls);
        pipe.onclose = parentBlobUrls.close;
    }
    const workerNameValue = workerData?.name;
    const workerName = typeof workerNameValue === 'string' ? workerNameValue : '';

    Reflect.set(self, 'name', workerName);

    Reflect.set(self, 'postMessage', (message: unknown, transferOrOptions?: Transferable[] | StructuredSerializeOptions) => {
        const encoded = encodeMessageForPipe(message, transferOrOptions, pipe);
        postEncodedMessage(pipe, encoded);
    });

    const events = {
        onmessage: null as ((ev: MessageEvent) => unknown) | null,
        onmessageerror: null as ((ev: MessageEvent) => unknown) | null,
        onerror: null as ((ev: ErrorEvent) => unknown) | null
    };
    const messageQueue: MessageEvent[] = [];
    // Keep this sticky: messages sent while no listener is registered are dropped,
    // not retained and replayed when a later listener is added.
    let messageConsumerReady = false;
    let messageFlushScheduled = false;
    let flushingMessages = false;
    type MessageListener = EventListenerOrEventListenerObject;
    type MessageListenerRecord = {
        listener: MessageListener;
        capture: boolean;
        once: boolean;
        wrapped: EventListener;
        signal?: AbortSignal;
        abortHandler?: () => void;
    };
    const messageListeners: MessageListenerRecord[] = [];
    const addEventListener = self.addEventListener.bind(self);
    const removeEventListener = self.removeEventListener.bind(self);
    const pipeLease = createPipeRefLease(pipe, false);
    let pipeResourcesDetached = false;
    const detachPipeResources = (notifyPeer = false): CleanupResult => {
        if (pipeResourcesDetached) return { hasError: false, error: undefined };
        pipeResourcesDetached = true;
        parentBlobUrls?.close();
        return detachWorkerPipeResources(pipe, notifyPeer);
    };
    const setPipeRef = (refed: boolean): void => {
        if (refed) pipeLease.ref();
        else pipeLease.unref();
    };

    const captureOption = (options?: boolean | EventListenerOptions): boolean =>
        typeof options === 'boolean' ? options : !!options?.capture;
    const findMessageListener = (listener: MessageListener, capture: boolean): MessageListenerRecord | undefined =>
        messageListeners.find((entry) => entry.listener === listener && entry.capture === capture);
    const releaseMessageListener = (entry: MessageListenerRecord): void => {
        const index = messageListeners.indexOf(entry);
        if (index === -1) return;
        messageListeners.splice(index, 1);
        removeEventListener('message', entry.wrapped, entry.capture);
        entry.signal?.removeEventListener('abort', entry.abortHandler!);
        if (messageListeners.length === 0) setPipeRef(false);
    };
    const addMessageListener = (listener: MessageListener, options?: boolean | AddEventListenerOptions): void => {
        const capture = captureOption(options);
        const signal = typeof options === 'boolean' ? undefined : options?.signal;
        if (signal?.aborted || findMessageListener(listener, capture)) return;

        const entry = {} as MessageListenerRecord;
        entry.listener = listener;
        entry.capture = capture;
        entry.once = typeof options !== 'boolean' && !!options?.once;
        entry.signal = signal;
        entry.wrapped = (event: Event): void => {
            if (entry.once) releaseMessageListener(entry);
            if (typeof entry.listener === 'function') {
                entry.listener.call(self, event);
            } else {
                entry.listener.handleEvent?.call(entry.listener, event);
            }
        };
        messageListeners.push(entry);
        addEventListener('message', entry.wrapped, options);
        if (signal) {
            entry.abortHandler = () => releaseMessageListener(entry);
            signal.addEventListener('abort', entry.abortHandler, { once: true });
            if (signal.aborted) releaseMessageListener(entry);
        }
        if (messageListeners.includes(entry)) {
            setPipeRef(true);
            messageConsumerReady = true;
            scheduleMessageFlush();
        }
    };
    const removeMessageListener = (listener: MessageListener, options?: boolean | EventListenerOptions): boolean => {
        const entry = findMessageListener(listener, captureOption(options));
        if (!entry) return false;
        releaseMessageListener(entry);
        return true;
    };
    // The control pipe is an implementation detail. It must not keep a worker
    // alive until user code opts into receiving messages.
    let messageListener: ((event: Event) => void) | null = null;
    let messageErrorListener: ((event: Event) => void) | null = null;
    let errorListener: ((event: Event) => void) | null = null;
    let workerClosing = false;

    const isWorkerCloseError = (value: unknown): boolean => {
        return (isRecord(value) && value.__cno_worker_close === true)
            || (value instanceof Error && value.name === 'WorkerCloseError' && value.message === 'Worker closed');
    };

    Reflect.set(self, 'close', () => {
        if (workerClosing) return;
        workerClosing = true;
        messageQueue.length = 0;
        pipe.onmessage = undefined;
        pipe.onmessageerror = undefined;
        const cleanupResult: CleanupResult = { hasError: false, error: undefined };
        try {
            const result = detachPipeResources(true);
            if (result.hasError) recordCleanupError(cleanupResult, result.error);
        } catch (error) {
            recordCleanupError(cleanupResult, error);
        } finally {
            try {
                pipeLease.release();
            } catch (error) {
                recordCleanupError(cleanupResult, error);
            }
            timers.setTimeout(() => os.exit(0), 10);
        }
        if (cleanupResult.hasError) throw cleanupResult.error;
        const error = new Error('Worker closed');
        error.name = 'WorkerCloseError';
        Object.defineProperty(error, '__cno_worker_close', { value: true });
        throw error;
    });

    const dispatchMessage = (event: MessageEvent) => {
        // Keep frames received while a deferred queue flush is pending in
        // arrival order. A native pipe callback can run before the scheduled
        // microtask, so dispatching it directly would overtake older frames.
        if (!messageConsumerReady || (messageQueue.length > 0 && !flushingMessages)) {
            messageQueue.push(event);
            if (messageConsumerReady) scheduleMessageFlush();
            return;
        }
        self.dispatchEvent(event);
    };

    const flushMessages = () => {
        if (flushingMessages) return;
        flushingMessages = true;
        try {
            while (!workerClosing && messageQueue.length > 0) {
                const event = messageQueue.shift();
                if (event !== undefined) self.dispatchEvent(event);
            }
        } finally {
            flushingMessages = false;
        }
    };

    // A message may already be queued when the entry module starts registering
    // listeners. Defer the flush until the current turn completes so a listener
    // can add/remove capture variants atomically before the queued event runs.
    const scheduleMessageFlush = (): void => {
        if (messageFlushScheduled || messageQueue.length === 0) return;
        messageFlushScheduled = true;
        queueMicrotask(() => {
            messageFlushScheduled = false;
            if (messageConsumerReady) flushMessages();
        });
    };

    Object.defineProperty(self, 'onmessage', {
        get() { return events.onmessage; },
        set(value: ((ev: MessageEvent) => unknown) | null) {
            if (messageListener) {
                removeMessageListener(messageListener);
                messageListener = null;
            }
            events.onmessage = typeof value === 'function' ? value : null;
            if (events.onmessage) {
                messageListener = (event) => events.onmessage?.(event as MessageEvent);
                addMessageListener(messageListener);
            }
        }
    });

    Object.defineProperty(self, 'onmessageerror', {
        get() { return events.onmessageerror; },
        set(value: ((ev: MessageEvent) => unknown) | null) {
            if (messageErrorListener) {
                removeEventListener('messageerror', messageErrorListener);
                messageErrorListener = null;
            }
            events.onmessageerror = typeof value === 'function' ? value : null;
            if (events.onmessageerror) {
                messageErrorListener = (event) => events.onmessageerror?.(event as MessageEvent);
                addEventListener('messageerror', messageErrorListener);
            }
        }
    });

    Object.defineProperty(self, 'onerror', {
        get() { return events.onerror; },
        set(value: ((ev: ErrorEvent) => unknown) | null) {
            if (errorListener) {
                removeEventListener('error', errorListener);
                errorListener = null;
            }
            events.onerror = typeof value === 'function' ? value : null;
            if (events.onerror) {
                errorListener = (event) => {
                    if (event instanceof ErrorEvent) events.onerror?.(event);
                };
                addEventListener('error', errorListener);
            }
        }
    });

    Reflect.set(self, 'addEventListener', (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
    ) => {
        if (!listener) return;
        if (type === 'message') {
            addMessageListener(listener, options);
            return;
        }
        addEventListener(type, listener, options);
    });

    Reflect.set(self, 'removeEventListener', (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions,
    ) => {
        if (!listener) return;
        if (type === 'message' && removeMessageListener(listener, options)) return;
        removeEventListener(type, listener, options);
    });

    addEventListener('error', (event) => {
        if (!(event instanceof ErrorEvent) || !event.isTrusted) return;
        if (workerClosing || isWorkerCloseError(event.error)) {
            event.preventDefault();
            return;
        }
        pipe.postMessage({
            __cno_role: 'error',
            message: event.message,
            error: errorPayload(event.error, event.message),
            filename: event.filename,
            lineno: event.lineno,
            colno: event.colno,
        });
        event.preventDefault();
    });

    addEventListener('unhandledrejection', (event) => {
        if (!isPromiseRejectionEvent(event) || !event.isTrusted) return;
        const reason = event.reason;
        if (workerClosing || isWorkerCloseError(reason)) {
            event.preventDefault();
            return;
        }
        const error = reason instanceof Error ? reason : new Error(String(reason));
        pipe.postMessage({
            __cno_role: 'error',
            message: error.message,
            error: errorPayload(error, error.message),
            filename: '',
            lineno: 0,
            colno: 0,
        });
        event.preventDefault();
    });

    pipe.onmessage = (rawData: unknown) => {
        if (workerClosing) return;
        if (parentBlobUrls?.receive(rawData)) return;
        if (handleBroadcastDelivery(rawData)) return;
        if (handleWorkerBroadcastControl(pipe, rawData)) return;
        if (handlePortControlMessage(rawData, pipe)) return;
        if (nodeWorker && isNodeWorkerPipeMessage(rawData)) {
            nodeWorkerMessageBridge.dispatchMessage(rawData);
            return;
        }
        const { data, ports } = decodeMessageFromPipe(rawData, pipe);
        dispatchMessage(new MessageEvent('message', { data, ports }, true));
    };

    pipe.onmessageerror = (e: unknown) => {
        if (workerClosing) return;
        if (nodeWorker) {
            nodeWorkerMessageBridge.dispatchMessageError(e);
            return;
        }
        if (!isNativePipeFailure(e)) parentBlobUrls?.clear();
        if (isNativePipeFailure(e)) {
            try {
                detachPipeResources();
            } catch {
                // Preserve the native pipe error for the user event. Cleanup
                // failures cannot replace that event during teardown.
            } finally {
                try {
                    pipeLease.release();
                } catch { /* lease release is best effort during teardown */ }
            }
        }
        const event = new MessageEvent('messageerror', { data: e }, true);
        self.dispatchEvent(event);
    };
}

Reflect.set(globalThis, 'Worker', Worker);
