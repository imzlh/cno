/** Shared protocol symbols for the embedded WebSocket and setup-managed Bun adapter. */
export const configureServerWebSocketBackpressure = Symbol.for('cno.websocket.configureServerWebSocketBackpressure');
export const sendServerWebSocketMessage = Symbol.for('cno.websocket.sendServerWebSocketMessage');
