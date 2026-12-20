import { EventEmitter } from '../events';
import { PassThrough } from '../stream';
import {
    dataCloneError,
    decodeStructuredCloneFromPipe,
    encodeStructuredCloneForPipe,
    errorConstructorByName,
    getTransferList,
    structuredCloneWithTransfer,
} from '../_internal/structured-clone';
import {
    handleBroadcastDelivery,
    handleWorkerBroadcastControl,
    detachWorkerBroadcastPipe,
} from '../../utils/worker-broadcast-channel';
import { createPipeRefLease, type PipeRefLease } from '../../utils/worker-pipe-ref';
import {
    NODE_WORKER_DATA,
    NODE_WORKER_FRAME,
    NODE_WORKER_PORT_CLOSE,
    NODE_WORKER_PORT_MESSAGE,
    NODE_WORKER_PORT_PLACEHOLDER,
    nodeWorkerMessageBridge,
} from '../../utils/node-worker-message-bridge';

const wk = import.meta.use('worker');
const osmod = import.meta.use('os');
const error = import.meta.use('error');
const engine = import.meta.use('engine');
const timers = import.meta.use('timers');

const INTERNAL_KEYS = new Set([
    '__cts_entry',
    '__cts_role',
    '__cts_runtime_config',
    '__node_workerData',
    '__node_threadId',
    '__node_threadName',
    '__node_envData',
    '__node_resourceLimits',
    '__node_readyToken',
    'name',
]);
const NODE_WORKER_READY = '__cno_node_worker_ready__';
const NODE_WORKER_EXIT = '__cno_node_worker_exit__';
const NODE_WORKER_ERROR = '__cno_node_worker_error__';
const WORKER_JOIN_GRACE_MS = 250;
const otherPortSymbol = Symbol('otherPort');
const startedSymbol = Symbol('started');
const closedSymbol = Symbol('closed');
const closedByPeerSymbol = Symbol('closedByPeer');
const messageQueueSymbol = Symbol('messageQueue');
const dispatchQueuedSymbol = Symbol('dispatchQueued');
const dispatchingSymbol = Symbol('dispatching');
const refedSymbol = Symbol('refed');
const pipeRefLeaseSymbol = Symbol('pipeRefLease');
const messagePipeRefLeaseSymbol = Symbol('messagePipeRefLease');
const onMessageSymbol = Symbol('onmessage');
const onMessageErrorSymbol = Symbol('onmessageerror');

type QueuedMessage = { data: unknown; ports: MessagePort[] };
type MessagePortEvent = { type: string; data: unknown; ports?: MessagePort[] };
type MessagePortEventHandler = (this: MessagePort, ev: MessagePortEvent) => unknown;
type MessagePortErrorEvent = { type: string; data: unknown };
type MessagePortErrorHandler = (this: MessagePort, ev: MessagePortErrorEvent) => unknown;
// Keep this local widening until older generated worker.d.ts files catch up
// with the native transfer-list overload.
type NativeMessagePipe = CModuleWorker.MessagePipe & {
    postMessage(data: unknown, transferList?: unknown[]): void;
};
type NativeWorkerConstructor = new (userData: unknown, transferList?: unknown[]) => CModuleWorker.Worker;
type WorkerStdio = PassThrough & NodeJS.ReadableStream;
type RawWorkerData = {
    __cts_role?: unknown;
    __node_workerData?: unknown;
    __node_threadId?: unknown;
    __node_threadName?: unknown;
    __node_envData?: unknown;
    __node_resourceLimits?: unknown;
    __node_readyToken?: unknown;
};
type EnvDataEntry = readonly [unknown, unknown];
type WorkerErrorPayload = { name?: unknown; message?: unknown; stack?: unknown };
// A MessagePort can have messages queued before it is transferred.  The
// native pipe carries the port identity separately, so retain those queued
// payloads in the placeholder as well.  Port entries in queued messages are a
// separate transfer boundary and are intentionally left to the normal port
// transfer list validation.
const NODE_WORKER_PORT_QUEUE = 'queue';
type NodePortPlaceholder = {
    [NODE_WORKER_PORT_PLACEHOLDER]: string;
    [NODE_WORKER_PORT_QUEUE]?: unknown[];
};
type NodeForwardTarget = { pipe: CModuleWorker.MessagePipe; id: string };
type NodeTransferRoute = LocalNodePortRoute | RemoteNodePortRoute;
type LocalNodePortRoute = {
    kind: 'local';
    id: string;
    pipe: CModuleWorker.MessagePipe;
    port: MessagePort;
    listener: (...args: unknown[]) => void;
    pipeLease: PipeRefLease;
    forward?: NodeForwardTarget;
};
type RemoteNodePortRoute = {
    kind: 'remote';
    id: string;
    pipe: CModuleWorker.MessagePipe;
    port: MessagePort;
    pipeLease: PipeRefLease;
    forward?: NodeForwardTarget;
};
type PreparedNodeTransfer = {
    data: unknown;
    bufferTransfers: ArrayBuffer[];
    portMoves: Array<{ source: MessagePort; clone: MessagePort; id: string; returning: boolean }>;
    portIds: string[];
    referencedPortIds: Set<string>;
};

const untransferableObjects = new WeakSet<object>();
const uncloneableObjects = new WeakSet<object>();
const workerRegistry = new Map<number, Worker>();
const nodeRoutesByPort = new WeakMap<MessagePort, NodeTransferRoute>();
const nodeRoutesByPipe = new WeakMap<CModuleWorker.MessagePipe, Map<string, NodeTransferRoute>>();
let nextPortTransferId = 1;

// Native teardown synchronously joins every worker. Do not wait at exit for a
// stopped or unref'd worker until pipe EOF proves it can be reaped.
const abandonedWorkers = new Set<Worker>();
let exitHookInstalled = false;
let forcingExit = false;

type ProcessExitHost = { on(event: string, listener: (code?: unknown) => void): unknown };

function processExitHost(): ProcessExitHost | null {
    const candidate: unknown = Reflect.get(globalThis, 'process');
    if (!candidate || typeof candidate !== 'object') return null;
    const on: unknown = Reflect.get(candidate, 'on');
    if (typeof on !== 'function') return null;
    return candidate as ProcessExitHost;
}

// Bypass native teardown when it would block on an abandoned worker.
function installExitHook(): void {
    if (exitHookInstalled) return;
    const host = processExitHost();
    if (!host) return;
    exitHookInstalled = true;
    host.on('exit', (code?: unknown) => {
        if (forcingExit) return;
        if (abandonedWorkers.size === 0) return;
        forcingExit = true;
        // Preserve the code the runtime already decided on; this must not
        // change the observable status, only skip a join that cannot return.
        osmod.exit(typeof code === 'number' ? code : 0);
    });
}

function markAbandoned(worker: Worker): void {
    abandonedWorkers.add(worker);
    installExitHook();
}

let nextThreadId = 1;

function createReadyToken(threadId: number): string {
    return `${threadId}:${Date.now()}:${Math.random()}`;
}

// Worker os.args omits the parent's CLI flags, so forward the resolved config.
function currentRuntimeConfig(): unknown {
    // Resolved config published by the CLI on its `cno.runtime` channel.
    return import.meta.use('evbus').get('cno.runtime', 'workerRuntimeConfig');
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
    return value !== null && typeof value === 'object';
}

/** A byte cap of 0 means "unlimited" in cts (TIER_MEM_LIMIT.high), so compare as +Infinity. */
function capAsComparable(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return Infinity;
    return value === 0 ? Infinity : value;
}

/** Node's resourceLimits are MEGABYTES; cts config caps are BYTES. */
function mbToBytes(value: unknown): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
    return Math.floor(value) * 1024 * 1024;
}

// Apply per-worker MB limits as byte caps without widening the parent config.
function runtimeConfigWithResourceLimits(config: unknown, limits: Record<string, number>): unknown {
    const memBytes = mbToBytes(limits.maxOldGenerationSizeMb);
    const stackBytes = mbToBytes(limits.stackSizeMb);
    if (memBytes === undefined && stackBytes === undefined) return config;
    const base: Record<PropertyKey, unknown> = isRecord(config) ? { ...config } : {};
    if (memBytes !== undefined) {
        base.memoryLimit = Math.min(capAsComparable(base.memoryLimit), memBytes);
    }
    if (stackBytes !== undefined) {
        base.maxStackSize = Math.min(capAsComparable(base.maxStackSize), stackBytes);
    }
    return base;
}

function isEnvDataEntry(value: unknown): value is EnvDataEntry {
    return Array.isArray(value) && value.length >= 2;
}

function isWorkerReadyMessage(value: unknown, readyToken: string): boolean {
    return !!value
        && typeof value === 'object'
        && Reflect.get(value, NODE_WORKER_READY) === readyToken;
}

function isWorkerExitMessage(value: unknown): value is Record<typeof NODE_WORKER_EXIT, { code?: unknown }> {
    return !!value
        && typeof value === 'object'
        && NODE_WORKER_EXIT in value;
}

function isWorkerErrorMessage(value: unknown): value is Record<typeof NODE_WORKER_ERROR, WorkerErrorPayload> {
    return !!value
        && typeof value === 'object'
        && NODE_WORKER_ERROR in value;
}

function errorFromWorkerPayload(payload: WorkerErrorPayload): Error {
    const message = typeof payload.message === 'string' ? payload.message : 'Worker error';
    // Rebuild with the concrete constructor so `instanceof TypeError` etc. still
    // holds after the error crossed the thread boundary as a plain JSON payload.
    const name = typeof payload.name === 'string' ? payload.name : '';
    const error = new (errorConstructorByName(name))(message);
    if (name) error.name = name;
    if (typeof payload.stack === 'string') error.stack = payload.stack;
    return error;
}

function isPipeEof(err: unknown): boolean {
    return err instanceof Error && Reflect.get(err, 'code') === error.errno.EOF;
}

function isMessagePort(value: unknown): value is MessagePort {
    return value instanceof MessagePort;
}

function createTransferredPort(port: MessagePort): MessagePort {
    const clone = new MessagePort();
    clone[otherPortSymbol] = port[otherPortSymbol];
    clone[startedSymbol] = port[startedSymbol];
    clone[messageQueueSymbol] = port[messageQueueSymbol];
    clone[refedSymbol] = port[refedSymbol];
    return clone;
}

function commitTransferredPort(port: MessagePort, clone: MessagePort): void {
    const otherPort = port[otherPortSymbol];
    clone[otherPortSymbol] = otherPort;
    if (otherPort?.[otherPortSymbol] === port) {
        otherPort[otherPortSymbol] = clone;
    }
    port[otherPortSymbol] = null;
    port[closedSymbol] = true;
    port[closedByPeerSymbol] = false;
    port[messageQueueSymbol] = [];
}

function cloneForMessage<T>(value: T, transferList?: readonly unknown[]): QueuedMessage {
    const portClones = new Map<MessagePort, MessagePort>();
    const data = structuredCloneWithTransfer(value, transferList, {
        isPort: isMessagePort,
        createPortClone(port) {
            const clone = createTransferredPort(port);
            portClones.set(port, clone);
            return clone;
        },
        commitPortTransfer: commitTransferredPort,
        isUncloneable: (item) => uncloneableObjects.has(item),
        isUntransferable: (item) => untransferableObjects.has(item)
            || (isMessagePort(item) && item[closedSymbol] && !item[closedByPeerSymbol]),
    });
    const ports = getTransferList(transferList)
        .filter(isMessagePort)
        .map((port) => portClones.get(port) ?? port);
    return { data, ports };
}

function nextPortId(): string {
    return `${threadId}.${nextPortTransferId++}`;
}

function prepareNodeTransfer(
    value: unknown,
    transferList?: readonly unknown[],
    destinationPipe?: CModuleWorker.MessagePipe,
): PreparedNodeTransfer {
    const transfers = getTransferList(transferList);
    const portMoves = new Map<MessagePort, {
        source: MessagePort;
        clone: MessagePort;
        id: string;
        returning: boolean;
    }>();
    const cloned = structuredCloneWithTransfer<unknown, MessagePort, NodePortPlaceholder>(value, transfers, {
        isPort: isMessagePort,
        createPortClone(port) {
            let move = portMoves.get(port);
            if (!move) {
                const route = nodeRoutesByPort.get(port);
                const returning = route?.kind === 'remote' && route.pipe === destinationPipe;
                move = {
                    source: port,
                    clone: createTransferredPort(port),
                    id: returning ? route.id : nextPortId(),
                    returning,
                };
                portMoves.set(port, move);
            }
            const queued = move.returning
                ? port[messageQueueSymbol].map((item) => item.data)
                : [];
            return queued.length > 0
                ? { [NODE_WORKER_PORT_PLACEHOLDER]: move.id, [NODE_WORKER_PORT_QUEUE]: queued }
                : { [NODE_WORKER_PORT_PLACEHOLDER]: move.id };
        },
        isUncloneable: (item) => uncloneableObjects.has(item),
        isUntransferable: (item) => untransferableObjects.has(item)
            || (isMessagePort(item) && item[closedSymbol] && !item[closedByPeerSymbol]),
        deferTransferCommit: true,
        preserveArrayBufferTransfers: true,
    });
    const data = encodeStructuredCloneForPipe(cloned);
    const referencedPortIds = new Set<string>();
    collectNodePortPlaceholders(cloned, referencedPortIds);
    return {
        data,
        bufferTransfers: transfers.filter((item): item is ArrayBuffer => engine.isArrayBuffer(item)),
        portMoves: Array.from(portMoves.values()),
        portIds: transfers.filter(isMessagePort).map((port) => portMoves.get(port)!.id),
        referencedPortIds,
    };
}

function collectNodePortPlaceholders(value: unknown, ids: Set<string>, seen = new Set<object>()): void {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    if (isNodePortPlaceholder(value)) {
        ids.add(value[NODE_WORKER_PORT_PLACEHOLDER]);
        const queued = value[NODE_WORKER_PORT_QUEUE];
        if (Array.isArray(queued)) {
            for (const item of queued) collectNodePortPlaceholders(item, ids, seen);
        }
        return;
    }
    seen.add(value);
    if (value instanceof Map) {
        for (const [key, item] of value) {
            collectNodePortPlaceholders(key, ids, seen);
            collectNodePortPlaceholders(item, ids, seen);
        }
        return;
    }
    if (value instanceof Set) {
        for (const item of value) collectNodePortPlaceholders(item, ids, seen);
        return;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
    for (const key of Object.keys(value)) collectNodePortPlaceholders(Reflect.get(value, key), ids, seen);
}

function routesForPipe(pipe: CModuleWorker.MessagePipe): Map<string, NodeTransferRoute> {
    let routes = nodeRoutesByPipe.get(pipe);
    if (!routes) {
        routes = new Map();
        nodeRoutesByPipe.set(pipe, routes);
    }
    return routes;
}

function routePort(pipe: CModuleWorker.MessagePipe, id: string): MessagePort {
    const existing = routesForPipe(pipe).get(id);
    return existing?.port ?? createRemoteNodePort(pipe, id).port;
}

function createRemoteNodePort(pipe: CModuleWorker.MessagePipe, id: string): RemoteNodePortRoute {
    const port = new MessagePort();
    const route: RemoteNodePortRoute = {
        kind: 'remote', id, pipe, port,
        pipeLease: createPipeRefLease(pipe, false),
    };
    routesForPipe(pipe).set(id, route);
    nodeRoutesByPort.set(port, route);
    port[pipeRefLeaseSymbol] = createPipeRefLease(pipe, false);
    port[messagePipeRefLeaseSymbol] = createPipeRefLease(pipe, false);
    return route;
}

function bindLocalNodePort(id: string, port: MessagePort, pipe: CModuleWorker.MessagePipe): void {
    const routes = routesForPipe(pipe);
    const previous = routes.get(id);
    if (previous) closeNodeRoute(previous, false);
    const route = {} as LocalNodePortRoute;
    const listener = (data: unknown, ports?: unknown) => {
        if (routes.get(id) !== route || port[closedSymbol]) return;
        const transferList = Array.isArray(ports) ? ports : undefined;
        postNodePortMessage(pipe, id, data, transferList);
    };
    Object.assign(route, {
        kind: 'local', id, pipe, port, listener,
        pipeLease: createPipeRefLease(pipe, false),
    });
    routes.set(id, route);
    nodeRoutesByPort.set(port, route);
    port[startedSymbol] = true;
    schedulePortDispatch(port);
    const peer = port[otherPortSymbol];
    if (peer) updatePipeRef(peer);
}

function postNodePortMessage(
    pipe: CModuleWorker.MessagePipe,
    id: string,
    value: unknown,
    transferList?: readonly unknown[],
): void {
    const prepared = prepareNodeTransfer(value, transferList, pipe);
    pipe.postMessage({
        [NODE_WORKER_PORT_MESSAGE]: { id, data: prepared.data, ports: prepared.portIds },
    }, prepared.bufferTransfers);
    commitNodePortMoves(prepared, pipe);
}

function closeNodeRoute(route: NodeTransferRoute, notifyPeer: boolean): void {
    const routes = nodeRoutesByPipe.get(route.pipe);
    if (routes?.get(route.id) !== route) return;
    routes.delete(route.id);
    nodeRoutesByPort.delete(route.port);
    if (notifyPeer) {
        try { route.pipe.postMessage({ [NODE_WORKER_PORT_CLOSE]: { id: route.id } }); } catch { /* pipe teardown already owns cleanup */ }
        forwardNodeRouteClose(route);
    }
    route.pipeLease.release();
}

function forwardNodeRouteClose(route: NodeTransferRoute): void {
    if (!route.forward) return;
    try {
        route.forward.pipe.postMessage({ [NODE_WORKER_PORT_CLOSE]: { id: route.forward.id } });
    } catch { /* destination teardown already owns cleanup */ }
}

function releasePortPipeLeases(port: MessagePort): void {
    const lease = port[pipeRefLeaseSymbol];
    const messageLease = port[messagePipeRefLeaseSymbol];
    port[pipeRefLeaseSymbol] = undefined;
    port[messagePipeRefLeaseSymbol] = undefined;
    lease?.release();
    messageLease?.release();
}

function detachNodePortRoutes(pipe: CModuleWorker.MessagePipe): void {
    const routes = nodeRoutesByPipe.get(pipe);
    if (!routes) return;
    for (const route of Array.from(routes.values())) {
        closeNodeRoute(route, false);
        closePort(route.port, true, true, true);
    }
    nodeRoutesByPipe.delete(pipe);
}

function commitNodePortMoves(
    prepared: PreparedNodeTransfer,
    pipe: CModuleWorker.MessagePipe,
    exposeTransferListPorts = true,
): void {
    for (const move of prepared.portMoves) {
        if (move.returning) {
            const route = nodeRoutesByPort.get(move.source);
            if (route?.kind === 'remote' && route.pipe === pipe) closeNodeRoute(route, false);
            releasePortPipeLeases(move.source);
            commitTransferredPort(move.source, move.clone);
            closePort(move.clone, false, false);
            continue;
        }
        commitTransferredPort(move.source, move.clone);
        if (exposeTransferListPorts || prepared.referencedPortIds.has(move.id)) {
            bindLocalNodePort(move.id, move.clone, pipe);
            const sourceRoute = nodeRoutesByPort.get(move.source);
            if (sourceRoute?.kind === 'remote' && sourceRoute.pipe !== pipe) {
                releasePortPipeLeases(move.source);
                nodeRoutesByPort.delete(move.source);
                sourceRoute.forward = { pipe, id: move.id };
                const destinationRoute = nodeRoutesByPipe.get(pipe)?.get(move.id);
                if (destinationRoute) destinationRoute.forward = { pipe: sourceRoute.pipe, id: sourceRoute.id };
            }
        } else {
            closePort(move.clone, false, false);
        }
    }
}

function commitNodeTransfersWithoutDelivery(prepared: PreparedNodeTransfer): void {
    structuredCloneWithTransfer(prepared.data, prepared.bufferTransfers);
    for (const move of prepared.portMoves) {
        commitTransferredPort(move.source, move.clone);
        closePort(move.clone, false, false);
    }
}

function decodeNodePayload(data: unknown, ids: unknown, pipe: CModuleWorker.MessagePipe): QueuedMessage {
    const decoded = decodeStructuredCloneFromPipe(data);
    const portIds = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
    const ports = portIds.length > 0
        ? portIds.map((id) => routePortPlaceholder(id, pipe))
        : [];
    const value = reviveNodePortPlaceholders(decoded, pipe);
    for (const id of portIds) {
        const route = nodeRoutesByPipe.get(pipe)?.get(id);
        if (route?.kind !== 'local') continue;

        const forward = route.forward;
        const forwardedRoute = forward
            ? nodeRoutesByPipe.get(forward.pipe)?.get(forward.id)
            : undefined;
        if (forwardedRoute?.kind === 'remote'
            && forwardedRoute.forward?.pipe === pipe
            && forwardedRoute.forward.id === id) {
            closeNodeRoute(route, false);
            const forwardedPort = forwardedRoute.port;
            nodeRoutesByPort.delete(forwardedPort);
            releasePortPipeLeases(forwardedPort);
            forwardedRoute.port = route.port;
            forwardedRoute.forward = undefined;
            nodeRoutesByPort.set(route.port, forwardedRoute);
            route.port[pipeRefLeaseSymbol] = createPipeRefLease(forwardedRoute.pipe, false);
            route.port[messagePipeRefLeaseSymbol] = createPipeRefLease(forwardedRoute.pipe, false);
            updatePipeRef(route.port);
        } else {
            closeNodeRoute(route, false);
        }
    }
    return { data: value, ports };
}

function routePortPlaceholder(id: string, pipe: CModuleWorker.MessagePipe): MessagePort {
    return routePort(pipe, id);
}

function isNodePortPlaceholder(value: unknown): value is NodePortPlaceholder {
    if (!value || typeof value !== 'object'
        || typeof Reflect.get(value, NODE_WORKER_PORT_PLACEHOLDER) !== 'string') return false;
    for (const key of Reflect.ownKeys(value)) {
        if (key !== NODE_WORKER_PORT_PLACEHOLDER && key !== NODE_WORKER_PORT_QUEUE) return false;
    }
    const queued = Reflect.get(value, NODE_WORKER_PORT_QUEUE);
    return queued === undefined || Array.isArray(queued);
}

function reviveNodePortPlaceholders(value: unknown, pipe: CModuleWorker.MessagePipe, seen = new Map<object, unknown>()): unknown {
    if (!value || typeof value !== 'object') return value;
    if (isNodePortPlaceholder(value)) {
        const existing = seen.get(value);
        if (existing) return existing;
        const port = routePortPlaceholder(value[NODE_WORKER_PORT_PLACEHOLDER], pipe);
        seen.set(value, port);
        const queued = value[NODE_WORKER_PORT_QUEUE];
        if (Array.isArray(queued)) {
            for (const item of queued) {
                port[messageQueueSymbol].push({
                    data: reviveNodePortPlaceholders(item, pipe, seen),
                    ports: [],
                });
            }
            schedulePortDispatch(port);
        }
        return port;
    }
    if (seen.has(value)) return seen.get(value);
    seen.set(value, value);
    if (value instanceof Map) {
        const entries = Array.from(value.entries());
        value.clear();
        for (const [key, item] of entries) {
            value.set(reviveNodePortPlaceholders(key, pipe, seen), reviveNodePortPlaceholders(item, pipe, seen));
        }
        return value;
    }
    if (value instanceof Set) {
        const entries = Array.from(value.values());
        value.clear();
        for (const item of entries) value.add(reviveNodePortPlaceholders(item, pipe, seen));
        return value;
    }
    for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor) || !descriptor.writable) continue;
        Reflect.set(value, key, reviveNodePortPlaceholders(descriptor.value, pipe, seen));
    }
    return value;
}

function handleNodePortFrame(pipe: CModuleWorker.MessagePipe, raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const close = Reflect.get(raw, NODE_WORKER_PORT_CLOSE);
    if (close && typeof close === 'object' && typeof Reflect.get(close, 'id') === 'string') {
        const id = Reflect.get(close, 'id') as string;
        const route = nodeRoutesByPipe.get(pipe)?.get(id);
        if (route) {
            forwardNodeRouteClose(route);
            closeNodeRoute(route, false);
            closePort(route.port, false, true, true);
        }
        return true;
    }
    const message = Reflect.get(raw, NODE_WORKER_PORT_MESSAGE);
    if (message && typeof message === 'object' && typeof Reflect.get(message, 'id') === 'string') {
        const id = Reflect.get(message, 'id') as string;
        const route = nodeRoutesByPipe.get(pipe)?.get(id);
        if (!route) {
            const ids = Array.isArray(Reflect.get(message, 'ports')) ? Reflect.get(message, 'ports') as unknown[] : [];
            for (const transferredId of ids) {
                if (typeof transferredId === 'string') {
                    try { pipe.postMessage({ [NODE_WORKER_PORT_CLOSE]: { id: transferredId } }); } catch { break; }
                }
            }
            return true;
        }
        const decoded = decodeNodePayload(Reflect.get(message, 'data'), Reflect.get(message, 'ports'), pipe);
        if (route.kind === 'local') {
            if (route.forward) {
                postNodePortMessage(route.forward.pipe, route.forward.id, decoded.data, decoded.ports);
                return true;
            }
            const destination = route.port[otherPortSymbol];
            if (destination) enqueuePortMessage(destination, decoded);
        } else {
            if (route.forward) {
                postNodePortMessage(route.forward.pipe, route.forward.id, decoded.data, decoded.ports);
                return true;
            }
            enqueuePortMessage(route.port, decoded);
        }
        return true;
    }
    return false;
}

function decodeNodeFrame(pipe: CModuleWorker.MessagePipe, raw: unknown): QueuedMessage | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const frame = Reflect.get(raw, NODE_WORKER_FRAME);
    if (!frame || typeof frame !== 'object') return undefined;
    return decodeNodePayload(Reflect.get(frame, 'data'), Reflect.get(frame, 'ports'), pipe);
}

function postNodeFrame(pipe: CModuleWorker.MessagePipe, value: unknown, transferList?: readonly unknown[]): void {
    const prepared = prepareNodeTransfer(value, transferList, pipe);
    pipe.postMessage({
        [NODE_WORKER_FRAME]: { data: prepared.data, ports: prepared.portIds },
    }, prepared.bufferTransfers);
    commitNodePortMoves(prepared, pipe);
}

function createPortEvent(type: string, data: unknown, ports?: MessagePort[]): MessagePortEvent {
    const event: Record<string, unknown> = {};
    Object.defineProperties(event, {
        type: { value: type, enumerable: false, configurable: true, writable: true },
        data: { value: data, enumerable: false, configurable: true, writable: true },
        ports: { value: ports, enumerable: false, configurable: true, writable: true },
    });
    return event as MessagePortEvent;
}

function emitMessage(port: MessagePort, item: QueuedMessage): void {
    const event = createPortEvent('message', item.data, item.ports);
    port.emit('message', item.data);
    const route = nodeRoutesByPort.get(port);
    if (route?.kind === 'local') route.listener(item.data, item.ports);
    port.onmessage?.call(port, event);
}

function schedulePortDispatch(port: MessagePort): void {
    if (!port[startedSymbol] || port[dispatchQueuedSymbol]) return;
    port[dispatchQueuedSymbol] = true;
    queueMicrotask(() => {
        port[dispatchQueuedSymbol] = false;
        if (!port[startedSymbol]) return;

        port[dispatchingSymbol] = true;
        const queue = port[messageQueueSymbol];
        try {
            // Keep draining messages added reentrantly by a listener. close()
            // only discards a queue before this drain has started.
            while (queue.length > 0) {
                const item = queue.shift();
                if (item !== undefined) emitMessage(port, item);
            }
        } finally {
            port[dispatchingSymbol] = false;
            if (queue.length > 0) schedulePortDispatch(port);
        }
    });
}

function closePort(
    port: MessagePort,
    preserveQueuedMessages: boolean,
    notifyNodePeer = true,
    closedByPeer = false,
): void {
    if (port[closedSymbol]) return;
    const route = nodeRoutesByPort.get(port);
    if (route) closeNodeRoute(route, notifyNodePeer);
    port[closedByPeerSymbol] = closedByPeer;
    port[closedSymbol] = true;
    const otherPort = port[otherPortSymbol];
    port[otherPortSymbol] = null;
    if (!preserveQueuedMessages && !port[dispatchingSymbol]) port[messageQueueSymbol].length = 0;
    const lease = port[pipeRefLeaseSymbol];
    const messageLease = port[messagePipeRefLeaseSymbol];
    try {
        port.unref();
    } finally {
        port[pipeRefLeaseSymbol] = undefined;
        port[messagePipeRefLeaseSymbol] = undefined;
        lease?.release();
        messageLease?.release();
    }
    deferPortClose(port);

    // A local channel loses both entangled endpoints when either side closes.
    // The EOF path has no entangled endpoint, so only that path can request
    // delivery of frames already decoded by the native pipe.
    if (otherPort && !otherPort[closedSymbol]) {
        if (otherPort[otherPortSymbol] === port) otherPort[otherPortSymbol] = null;
        closePort(otherPort, false, notifyNodePeer, true);
    }
}

function updatePipeRef(port: MessagePort): void {
    const lease = port[messagePipeRefLeaseSymbol];
    const hasMessageConsumer = port.listenerCount('message') > 0 || port[onMessageSymbol] !== null;
    if (lease) {
        if (hasMessageConsumer && port[refedSymbol]) lease.ref();
        else lease.unref();
    }

    const ownRoute = nodeRoutesByPort.get(port);
    if (ownRoute?.kind === 'remote') {
        if (port[refedSymbol]) ownRoute.pipeLease.ref();
        else ownRoute.pipeLease.unref();
    }

    const peer = port[otherPortSymbol];
    const route = peer ? nodeRoutesByPort.get(peer) : undefined;
    if (route?.kind === 'local') {
        if (port[refedSymbol]) route.pipeLease.ref();
        else route.pipeLease.unref();
    }
}

function enqueuePortMessage(port: MessagePort, item: QueuedMessage): void {
    if (port[closedSymbol]) return;
    port[messageQueueSymbol].push(item);
    schedulePortDispatch(port);
}

function discardTransferredPorts(ports: readonly MessagePort[]): void {
    for (const port of ports) closePort(port, false, false);
}

/** Defer 'close' to the check phase, with a microtask fallback. */
function deferPortClose(port: MessagePort): void {
    const emitClose = () => port.emit('close', { type: 'close' });
    const immediate: unknown = Reflect.get(globalThis, 'setImmediate');
    if (typeof immediate === 'function') immediate(emitClose);
    else queueMicrotask(emitClose);
}

function wrapMessagePipe(pipe: CModuleWorker.MessagePipe): MessagePort {
    const port = new MessagePort();
    port.__pipe = pipe;
    port[pipeRefLeaseSymbol] = createPipeRefLease(pipe);
    port[messagePipeRefLeaseSymbol] = createPipeRefLease(pipe, false);
    pipe.onmessage = (raw: unknown) => {
        if (handleNodePortFrame(pipe, raw)) return;
        const frame = decodeNodeFrame(pipe, raw);
        if (frame) {
            enqueuePortMessage(port, frame);
            return;
        }
        const data = decodeStructuredCloneFromPipe(raw);
        if (handleBroadcastDelivery(data)) return;
        if (handleWorkerBroadcastControl(pipe, data)) return;
        enqueuePortMessage(port, { data, ports: [] });
    };
    pipe.onmessageerror = (err: unknown) => {
        queueMicrotask(() => {
            if (port[closedSymbol]) return;
            const event = createPortEvent('messageerror', err);
            port.emit('messageerror', err);
            port.onmessageerror?.call(port, event);
        });
    };

    return port;
}

function wrapParentMessagePipe(pipe: CModuleWorker.MessagePipe): MessagePort {
    const port = new MessagePort();
    port.__pipe = pipe;
    port[pipeRefLeaseSymbol] = createPipeRefLease(pipe);
    port[messagePipeRefLeaseSymbol] = createPipeRefLease(pipe, false);
    nodeWorkerMessageBridge.subscribe(
        (raw: unknown) => {
            if (handleNodePortFrame(pipe, raw)) return;
            const frame = decodeNodeFrame(pipe, raw);
            if (frame) enqueuePortMessage(port, frame);
        },
        (err: unknown) => {
            queueMicrotask(() => {
                if (port[closedSymbol]) return;
                const event = createPortEvent('messageerror', err);
                port.emit('messageerror', err);
                port.onmessageerror?.call(port, event);
            });
        },
    );
    return port;
}

function normalizeWorkerData(value: unknown): unknown {
    if (value && typeof value === 'object' && '__node_workerData' in value) {
        const rawData = Reflect.get(value, '__node_workerData');
        if (rawData && typeof rawData === 'object' && NODE_WORKER_DATA in rawData) {
            const payload = Reflect.get(rawData, NODE_WORKER_DATA);
            const pipe = wk.pipe;
            if (!pipe || !payload || typeof payload !== 'object') return undefined;
            const decoded = decodeStructuredCloneFromPipe(Reflect.get(payload, 'data'));
            return reviveNodePortPlaceholders(decoded, pipe);
        }
        return decodeStructuredCloneFromPipe(rawData);
    }
    if (value && typeof value === 'object') {
        const entries = Object.entries(value).filter(([key]) => !INTERNAL_KEYS.has(key));
        return entries.length > 0 ? Object.fromEntries(entries) : undefined;
    }
    return value;
}

export class MessagePort extends EventEmitter {
    [onMessageSymbol]: MessagePortEventHandler | null = null;
    [onMessageErrorSymbol]: MessagePortErrorHandler | null = null;
    [otherPortSymbol]: MessagePort | null = null;
    [startedSymbol] = false;
    [closedSymbol] = false;
    [closedByPeerSymbol] = false;
    [messageQueueSymbol]: QueuedMessage[] = [];
    [dispatchQueuedSymbol] = false;
    [dispatchingSymbol] = false;
    // A port holds the loop only after start().
    [refedSymbol] = false;
    [pipeRefLeaseSymbol]?: PipeRefLease;
    [messagePipeRefLeaseSymbol]?: PipeRefLease;
    __pipe?: NativeMessagePipe;

    get onmessage(): MessagePortEventHandler | null {
        return this[onMessageSymbol];
    }

    set onmessage(handler: MessagePortEventHandler | null) {
        this[onMessageSymbol] = typeof handler === 'function' ? handler : null;
        if (this[onMessageSymbol] && !this[startedSymbol]) this.start();
        updatePipeRef(this);
    }

    get onmessageerror(): MessagePortErrorHandler | null {
        return this[onMessageErrorSymbol];
    }

    set onmessageerror(handler: MessagePortErrorHandler | null) {
        this[onMessageErrorSymbol] = typeof handler === 'function' ? handler : null;
    }

    postMessage(value: unknown, transferList?: unknown[]): boolean | undefined {
        const route = nodeRoutesByPort.get(this);
        if (route?.kind === 'remote') {
            if (this[closedSymbol]) {
                commitNodeTransfersWithoutDelivery(prepareNodeTransfer(value, transferList, route.pipe));
                return this[closedByPeerSymbol] ? true : undefined;
            }
            const prepared = prepareNodeTransfer(value, transferList, route.pipe);
            route.pipe.postMessage({
                [NODE_WORKER_PORT_MESSAGE]: { id: route.id, data: prepared.data, ports: prepared.portIds },
            }, prepared.bufferTransfers);
            commitNodePortMoves(prepared, route.pipe);
            return true;
        }
        const pipe = this.__pipe;
        if (pipe) {
            if (this[closedSymbol]) {
                // No native write occurs after close, so perform the same
                // clone and transfer commit that the pipe would have done.
                commitNodeTransfersWithoutDelivery(prepareNodeTransfer(value, transferList, pipe));
                return this[closedByPeerSymbol] ? true : undefined;
            }
            postNodeFrame(pipe, value, transferList);
            return true;
        }

        // Node still validates and performs transfers when a local port is
        // closed; only delivery is a no-op. Clone first so invalid payloads
        // throw and transfer-list entries are detached consistently.
        const message = cloneForMessage(value, transferList);
        if (this[closedSymbol]) {
            discardTransferredPorts(message.ports);
            return this[closedByPeerSymbol] ? true : undefined;
        }
        const otherPort = this[otherPortSymbol];
        if (!otherPort || otherPort[closedSymbol]) {
            discardTransferredPorts(message.ports);
            return true;
        }

        enqueuePortMessage(otherPort, message);
        return true;
    }

    close(): void {
        this[closedByPeerSymbol] = false;
        closePort(this, false);
    }

    hasRef(): boolean {
        return this[refedSymbol];
    }

    ref(): void {
        this[refedSymbol] = true;
        this[pipeRefLeaseSymbol]?.ref();
        updatePipeRef(this);
    }

    unref(): void {
        this[refedSymbol] = false;
        this[pipeRefLeaseSymbol]?.unref();
        this[messagePipeRefLeaseSymbol]?.unref();
        updatePipeRef(this);
    }

    start(): void {
        if (this[startedSymbol]) return;
        this[startedSymbol] = true;
        this[refedSymbol] = true;
        schedulePortDispatch(this);
        updatePipeRef(this);
    }

    on(event: string | symbol, listener: (...args: unknown[]) => void): this {
        super.on(event, listener);
        if (event === 'message' && !this[startedSymbol]) this.start();
        if (event === 'message') updatePipeRef(this);
        return this;
    }

    once(event: string | symbol, listener: (...args: unknown[]) => void): this {
        super.once(event, listener);
        if (event === 'message' && !this[startedSymbol]) this.start();
        if (event === 'message') updatePipeRef(this);
        return this;
    }

    removeListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
        super.removeListener(event, listener);
        if (event === 'message') updatePipeRef(this);
        return this;
    }

    removeAllListeners(event?: string | symbol): this {
        super.removeAllListeners(event);
        if (event === undefined || event === 'message') updatePipeRef(this);
        return this;
    }

}

MessagePort.prototype.addListener = MessagePort.prototype.on;
MessagePort.prototype.off = MessagePort.prototype.removeListener;

export class MessageChannel {
    readonly port1: MessagePort;
    readonly port2: MessagePort;

    constructor() {
        this.port1 = new MessagePort();
        this.port2 = new MessagePort();
        this.port1[otherPortSymbol] = this.port2;
        this.port2[otherPortSymbol] = this.port1;
    }
}

type WorkerOptions = {
    eval?: boolean;
    workerData?: unknown;
    transferList?: unknown[];
    resourceLimits?: Record<string, number>;
    stdin?: boolean;
    stdout?: boolean;
    stderr?: boolean;
    name?: string;
};

export class Worker extends EventEmitter {
    readonly threadId: number;
    readonly threadName: string | null;
    readonly resourceLimits: Record<string, number>;
    private _native: CModuleWorker.Worker;
    private _port: MessagePort;
    private _exited = false;
    private _refed = true;
    private _readyToken: string;
    private _stdout: WorkerStdio | null = null;
    private _stderr: WorkerStdio | null = null;
    // Wait for pipe EOF before synchronously joining the native worker.
    private _joinPending = false;
    private _joined = false;
    private _joinPromise: Promise<void> | null = null;
    private _resolveJoin: (() => void) | null = null;
    private _terminatePromise: Promise<number> | null = null;
    private _exitStatus: number | 'uncaughtException' | undefined;
    private _broadcastPipeDetached = false;

    private _detachBroadcastPipe(): void {
        if (this._broadcastPipeDetached) return;
        this._broadcastPipeDetached = true;
        try {
            detachWorkerBroadcastPipe(this._native.messagePipe);
        } catch {
            // BroadcastChannel close listeners must not prevent worker reaping.
        }
    }

    constructor(filename: string | URL, options?: WorkerOptions) {
        super();

        this.threadId = nextThreadId++;
        this.threadName = options?.name ?? null;
        this.resourceLimits = { ...(options?.resourceLimits ?? {}) };
        this._readyToken = createReadyToken(this.threadId);

        const entry = options?.eval
            ? `eval:${filename.toString()}`
            : filename.toString();
        const preparedWorkerData = prepareNodeTransfer(options?.workerData, options?.transferList);
        const workerData = {
            [NODE_WORKER_DATA]: {
                data: preparedWorkerData.data,
                ports: preparedWorkerData.portIds,
            },
        };

        const NativeWorker = wk.Worker as NativeWorkerConstructor;
        this._native = new NativeWorker({
            __cts_entry: entry,
            __cts_runtime_config: runtimeConfigWithResourceLimits(currentRuntimeConfig(), this.resourceLimits),
            __node_workerData: workerData,
            __node_threadId: this.threadId,
            __node_threadName: this.threadName,
            __node_resourceLimits: this.resourceLimits,
            __node_envData: Array.from(envDataMap.entries()),
            __node_readyToken: this._readyToken,
        }, preparedWorkerData.bufferTransfers);
        commitNodePortMoves(preparedWorkerData, this._native.messagePipe, false);
        if (options?.stdout) this._stdout = new PassThrough() as unknown as WorkerStdio;
        if (options?.stderr) this._stderr = new PassThrough() as unknown as WorkerStdio;
        this._port = wrapMessagePipe(this._native.messagePipe);
        this._native.messagePipe.onclose = () => queueMicrotask(() => this._onPipeEof(0));
        this._port.on('message', (data: unknown) => {
            if (this._exited || this._exitStatus === 'uncaughtException') return;
            if (handleWorkerBroadcastControl(this._native.messagePipe, data)) return;
            if (isWorkerReadyMessage(data, this._readyToken)) {
                return;
            }
            if (isWorkerErrorMessage(data)) {
                this._exitStatus = 'uncaughtException';
                this._joinPending = true;
                this._native.stop();
                this.emit('error', errorFromWorkerPayload(data[NODE_WORKER_ERROR]));
                return;
            }
            if (isWorkerExitMessage(data)) {
                const code = data[NODE_WORKER_EXIT]?.code;
                this._joinPending = true;
                this._exitStatus = typeof code === 'number' ? code : 0;
                return;
            }
            this.emit('message', data);
        });
        this._port.on('messageerror', (err: unknown) => {
            if (isPipeEof(err)) {
                this._onPipeEof(1);
                return;
            }
            if (this._exited) return;
            this.emit('messageerror', err);
        });

        workerRegistry.set(this.threadId, this);
        queueMicrotask(() => {
            if (!this._exited) this.emit('online');
        });
    }

    postMessage(value: unknown, transferList?: unknown[]): void {
        if (this._exited) return;
        // The native pipe exists from the constructor and buffers before the
        // worker installs its listener, so readiness must not gate user sends.
        postNodeFrame(this._native.messagePipe, value, transferList);
    }

    private _onPipeEof(defaultCode: number): void {
        if (this._joined) return;
        this._joinPending = false;
        this._detachBroadcastPipe();
        this._native.terminate();
        this._joined = true;
        abandonedWorkers.delete(this);
        this._native.messagePipe.onmessage = undefined;
        this._native.messagePipe.onmessageerror = undefined;
        this._native.messagePipe.onclose = undefined;
        detachNodePortRoutes(this._native.messagePipe);
        closePort(this._port, true);
        this._resolveJoin?.();
        this._resolveJoin = null;
        if (this._exited) return;
        this._exited = true;
        workerRegistry.delete(this.threadId);
        this._closeStdio();
        this.emit('exit', this._exitStatus === 'uncaughtException' ? 1 : this._exitStatus ?? defaultCode);
    }

    private _waitForJoin(): Promise<void> {
        if (this._joined) return Promise.resolve();
        if (!this._joinPromise) {
            this._joinPromise = new Promise((resolve) => {
                this._resolveJoin = resolve;
            });
        }
        return this._joinPromise;
    }

    private _waitForJoinWithGrace(): Promise<void> {
        if (this._joined) return Promise.resolve();
        return new Promise((resolve) => {
            let settled = false;
            let timer: number | undefined;
            const settle = () => {
                if (settled) return;
                settled = true;
                if (timer !== undefined) timers.clearTimeout(timer);
                if (!this._joined) {
                    // Keep the native join asynchronous only after the grace
                    // period. Until then the referenced pipe must stay alive
                    // long enough to observe EOF and reap a responsive worker.
                    this._port.unref();
                    markAbandoned(this);
                }
                resolve();
            };
            this._waitForJoin().then(settle);
            timer = timers.setTimeout(settle, WORKER_JOIN_GRACE_MS);
        });
    }

    private _closeStdio(): void {
        this._stdout?.end();
        this._stderr?.end();
    }

    postMessageToThread(targetThreadId: number, value: unknown, transferList?: unknown[], timeout?: number): Promise<void> {
        return postMessageToThread(targetThreadId, value, transferList, timeout);
    }

    terminate(): Promise<number | undefined> {
        // Node reports a terminated worker with exit code 1.
        if (this._terminatePromise) return this._terminatePromise;
        if (this._exited) return Promise.resolve(undefined);
        let resolveTermination!: (code: number) => void;
        const termination = new Promise<number>(resolve => { resolveTermination = resolve; });
        this._terminatePromise = termination;
        this._exited = true;
        workerRegistry.delete(this.threadId);
        this._detachBroadcastPipe();

        // Native terminate() joins synchronously; request a stop and join after
        // EOF so an unresponsive worker cannot block the parent event loop.
        this._joinPending = true;
        this._native.stop();
        markAbandoned(this);
        // Keep the pipe referenced during the short join grace period. An
        // immediate unref can let the parent loop stop before EOF dispatches,
        // leaving an otherwise responsive native worker joinable.
        this._port.ref();
        this._closeStdio();
        // Start the join/grace path before user exit listeners run. An exit
        // listener may throw; that exception must still escape the microtask,
        // but it cannot strand the native worker or this termination promise.
        this._waitForJoinWithGrace().then(() => {
            this._terminatePromise = null;
            resolveTermination(1);
        });
        // Let immediately attached listeners observe 'exit'.
        queueMicrotask(() => {
            this.emit('exit', 1);
        });
        return termination;
    }

    ref(): void {
        this._refed = true;
        this._port.ref();
        if (!this._joinPending) abandonedWorkers.delete(this);
    }

    unref(): void {
        this._refed = false;
        this._port.unref();
        // Native teardown would otherwise join an unref'd worker after the loop drains.
        if (!this._exited) markAbandoned(this);
    }

    hasRef(): boolean {
        return this._refed;
    }

    get stdin(): NodeJS.ReadableStream | null { return null; }
    get stdout(): NodeJS.ReadableStream | null { return this._stdout; }
    get stderr(): NodeJS.ReadableStream | null { return this._stderr; }
    get performance(): { eventLoopUtilization(): { idle: number; active: number; utilization: number } } {
        return { eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }) };
    }
}

const rawWorkerData: unknown = wk.workerData;
const rawWorkerRecord: RawWorkerData = isRecord(rawWorkerData) ? rawWorkerData : {};

function createParentPort(): MessagePort | null {
    if (isMainThread || !wk.pipe) return null;
    const pipe = wk.pipe;
    const port = wrapParentMessagePipe(pipe);
    port.unref();
    const readyToken = rawWorkerRecord.__node_readyToken;
    if (typeof readyToken === 'string') {
        pipe.postMessage({ [NODE_WORKER_READY]: readyToken });
    }
    return port;
}

export const isInternalThread = false;
export const isMainThread = !wk.isWorker || rawWorkerRecord.__cts_role === 'web';
export const threadId = Number(rawWorkerRecord.__node_threadId ?? 0);
export const threadName = typeof rawWorkerRecord.__node_threadName === 'string' ? rawWorkerRecord.__node_threadName : null;
export const workerData: unknown = isMainThread ? null : normalizeWorkerData(rawWorkerData);
export const parentPort: MessagePort | null = createParentPort();
export const resourceLimits: Record<string, number> = {};
if (isRecord(rawWorkerRecord.__node_resourceLimits)) {
    for (const [key, value] of Object.entries(rawWorkerRecord.__node_resourceLimits)) {
        if (typeof value === 'number') resourceLimits[key] = value;
    }
}

export const SHARE_ENV = Symbol.for('nodejs.worker_threads.SHARE_ENV');
export const BroadcastChannel = globalThis.BroadcastChannel;
export const structuredClone = globalThis.structuredClone;

const envDataMap = new Map<unknown, unknown>(
    Array.isArray(rawWorkerRecord.__node_envData) ? rawWorkerRecord.__node_envData.filter(isEnvDataEntry) : [],
);

export function moveMessagePortToContext(port: MessagePort, _context: unknown): MessagePort {
    port.start();
    return port;
}

export function receiveMessageOnPort(port: MessagePort): { message: unknown } | undefined {
    const queued = port[messageQueueSymbol].shift();
    if (queued !== undefined) return { message: queued.data };

    const pipe = messagePipeForPort(port);
    if (!pipe) return undefined;
    const receive = Reflect.get(pipe, 'tryReceive');
    const onmessage = pipe.onmessage;
    if (typeof receive !== 'function' || typeof onmessage !== 'function') return undefined;

    while (true) {
        const result = Reflect.apply(receive, pipe, []) as { found?: unknown; value?: unknown } | null;
        if (!result || result.found !== true) return undefined;
        Reflect.apply(onmessage, pipe, [result.value]);
        const item = port[messageQueueSymbol].shift();
        if (item !== undefined) return { message: item.data };
    }
}

function messagePipeForPort(port: MessagePort): CModuleWorker.MessagePipe | undefined {
    if (port.__pipe) return port.__pipe;
    const route = nodeRoutesByPort.get(port);
    if (route) return route.pipe;

    const peer = port[otherPortSymbol];
    if (!peer) return undefined;
    if (peer.__pipe) return peer.__pipe;
    return nodeRoutesByPort.get(peer)?.pipe;
}

export function getEnvironmentData(key: unknown): unknown {
    return envDataMap.get(key);
}

export function setEnvironmentData(key: unknown, value?: unknown): void {
    if (value === undefined) envDataMap.delete(key);
    else envDataMap.set(key, value);
}

export function markAsUntransferable(object: object): void {
    if (object && typeof object === 'object') untransferableObjects.add(object);
}

export function markAsUncloneable(object: object): void {
    if (object && typeof object === 'object') uncloneableObjects.add(object);
}

export function isMarkedAsUntransferable(object: object): boolean {
    return !!object && typeof object === 'object' && untransferableObjects.has(object);
}

export function postMessageToThread(
    targetThreadId: number,
    value: unknown,
    transferListOrTimeout?: unknown[] | number,
    maybeTimeout?: number,
): Promise<void> {
    const transferList = Array.isArray(transferListOrTimeout) ? transferListOrTimeout : undefined;
    const timeout = Array.isArray(transferListOrTimeout) ? maybeTimeout : transferListOrTimeout;

    if (targetThreadId === threadId) {
        return Promise.reject(new Error('Cannot send a message to the current thread'));
    }

    if (timeout !== undefined && timeout < 0) {
        return Promise.reject(new RangeError('timeout must be >= 0'));
    }

    const target = targetThreadId === 0 && parentPort ? parentPort : workerRegistry.get(targetThreadId);
    if (!target) {
        return Promise.reject(new Error(`Worker thread ${targetThreadId} is not running`));
    }

    try {
        target.postMessage(value, transferList);
        return Promise.resolve();
    } catch (error) {
        return Promise.reject(error);
    }
}
