type PendingMessage = { kind: 'message'; value: unknown } | { kind: 'messageerror'; value: unknown };

// Node workers use a private envelope because the Web Worker listener owns the
// native pipe in a worker isolate. Keep this marker out of the public message
// namespace so ordinary Web Worker payloads continue down their existing path.
export const NODE_WORKER_FRAME = '__cno_node_worker_frame_v1_7f3e2a91__';
export const NODE_WORKER_DATA = '__cno_node_worker_data_v1_7f3e2a91__';
export const NODE_WORKER_PORT_PLACEHOLDER = '__cno_node_worker_port_v1_7f3e2a91__';
export const NODE_WORKER_PORT_MESSAGE = '__cno_node_worker_port_message_v1_7f3e2a91__';
export const NODE_WORKER_PORT_CLOSE = '__cno_node_worker_port_close_v1_7f3e2a91__';

export function isNodeWorkerPipeMessage(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    return NODE_WORKER_FRAME in value
        || NODE_WORKER_PORT_MESSAGE in value
        || NODE_WORKER_PORT_CLOSE in value;
}

export interface NodeWorkerMessageBridge {
    dispatchMessage(value: unknown): void;
    dispatchMessageError(value: unknown): void;
    subscribe(onMessage: (value: unknown) => void, onMessageError: (value: unknown) => void): void;
}

const evbus = import.meta.use('evbus');
const CHANNEL = 'cno.runtime';
const KEY = 'nodeWorkerMessageBridge';

function createBridge(): NodeWorkerMessageBridge {
    const pending: PendingMessage[] = [];
    let onMessage: ((value: unknown) => void) | undefined;
    let onMessageError: ((value: unknown) => void) | undefined;

    const dispatch = (message: PendingMessage): void => {
        const receiver = message.kind === 'message' ? onMessage : onMessageError;
        if (receiver) receiver(message.value);
        else pending.push(message);
    };

    return {
        dispatchMessage(value) {
            dispatch({ kind: 'message', value });
        },
        dispatchMessageError(value) {
            dispatch({ kind: 'messageerror', value });
        },
        subscribe(messageReceiver, errorReceiver) {
            if (onMessage || onMessageError) {
                throw new Error('Node worker message receiver is already registered');
            }
            onMessage = messageReceiver;
            onMessageError = errorReceiver;
            const queued = pending.splice(0);
            for (const message of queued) {
                const receiver = message.kind === 'message' ? onMessage : onMessageError;
                receiver(message.value);
            }
        },
    };
}

const existing = evbus.get<NodeWorkerMessageBridge>(CHANNEL, KEY);
export const nodeWorkerMessageBridge = existing ?? createBridge();
if (!existing) evbus.set(CHANNEL, KEY, nodeWorkerMessageBridge);
