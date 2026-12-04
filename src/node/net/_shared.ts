/**
 * node:net internals shared by ./socket, ./server and ./blocklist: socket
 * options, quiet cleanup, listen-error shaping, tick deferral, port/address
 * normalisation, connect-time DNS, and the IP-literal utilities.
 *
 * mod.ts re-exports IP utilities and connection defaults from here.
 */

import type { EventEmitter } from '../events';
import type { LookupAddress } from 'node:dns';
import { normalizeErrnoError } from '../_internal/errno';
import { describeReceived, withCode } from '../_internal/errors';
import { deferTick } from '../_internal/defer-tick';
import { isIPv4, parseIpv6Parts } from '../_internal/ip';
import { errnoDescription, errnoName, errorCode, hasErrno, isErrorValue } from '../../utils/errno';
export { flattenPrototype } from '../_internal/prototype';
import type { Server, Socket, TcpNetConnectOpts } from './types';

export { closeQuietly } from '../_internal/close';
export { deferTick };
export { isIPv4, parseIpv6Parts };

const os = import.meta.use('os');
const nativeDns = import.meta.use('dns');
const nativeError = import.meta.use('error');

let defaultAutoSelectFamily = true;
let defaultAutoSelectFamilyAttemptTimeout = 250;

export function validateAutoSelectFamily(value: unknown, name = 'value'): boolean {
    if (typeof value !== 'boolean') {
        throw withCode(new TypeError(`The "${name}" argument must be of type boolean. Received ${describeReceived(value)}`), 'ERR_INVALID_ARG_TYPE');
    }
    return value;
}

export function normalizeAutoSelectFamilyAttemptTimeout(value: unknown, name = 'value'): number {
    if (typeof value !== 'number') {
        throw withCode(new TypeError(`The "${name}" argument must be of type number. Received ${describeReceived(value)}`), 'ERR_INVALID_ARG_TYPE');
    }
    const range = Number.isInteger(value) ? '>= 1 && <= 2147483647' : 'an integer';
    if (!Number.isInteger(value) || value < 1 || value > 2147483647) {
        throw withCode(new RangeError(`The value of "${name}" is out of range. It must be ${range}. Received ${Object.is(value, -0) ? '-0' : value}`), 'ERR_OUT_OF_RANGE');
    }
    return Math.max(10, value);
}

export function getDefaultAutoSelectFamily(): boolean {
    return defaultAutoSelectFamily;
}

export function setDefaultAutoSelectFamily(value: boolean): void {
    defaultAutoSelectFamily = validateAutoSelectFamily(value);
}

export function getDefaultAutoSelectFamilyAttemptTimeout(): number {
    return defaultAutoSelectFamilyAttemptTimeout;
}

export function setDefaultAutoSelectFamilyAttemptTimeout(value: number): void {
    defaultAutoSelectFamilyAttemptTimeout = normalizeAutoSelectFamilyAttemptTimeout(value);
}

export function normalizeTcpHost(host: string): string {
    if (!host || host === '*') return '0.0.0.0';
    if (host === 'localhost') return '127.0.0.1';
    return host;
}

export function keepAliveDelayToSeconds(delayMs: number): number {
    if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
    return Math.max(1, Math.ceil(delayMs / 1000));
}

export function setTcpKeepAlive(tcp: CModuleStreams.TCP, enabled: boolean, delayMs: number): void {
    const delay = enabled ? keepAliveDelayToSeconds(delayMs) : 0;
    try { tcp.setKeepAlive(enabled, delay); }
    catch (error) {
        // libuv rejects uv_tcp_keepalive(1, 0) with EINVAL on Windows, and Node
        // ignores that return value, so `setKeepAlive(true)` with the default
        // delay is a no-op there rather than a throw.
        if (enabled && delay === 0 && hasErrno(error, nativeError.errno.EINVAL)) return;
        throw error;
    }
}

/* Destroy paths must finish cleaning up even when a handle is already closed. */
export function stopPipeReadQuietly(pipe: CModuleStreams.Pipe): void {
    try { pipe.stopRead(); } catch { /* best-effort */ }
}

/**
 * Close a stream handle and report completion exactly once: via `onclose` when
 * libuv runs it, or synchronously when close() throws (handle already gone).
 */
export function closeCounting(handle: CModuleStreams.TCP | CModuleStreams.Pipe, onClosed: () => void): void {
    handle.onclose = onClosed;
    try {
        handle.close();
    } catch {
        onClosed();
    }
}

export function emitErrorQuietly(emitter: EventEmitter, error: Error): void {
    try {
        emitter.emit('error', error);
    } catch {
        // An error listener threw; destroy() cleanup must still run.
    }
}

// Node's listen failures carry `syscall:'listen'` and the message is
// `listen <CODE>: <desc> <address>[:<port>]`. Verified on Node v24.18 Windows:
//   listen EADDRINUSE: address already in use 127.0.0.1:49625
//   listen EACCES: permission denied C:\...\x.sock
export function toListenError(raw: unknown, address: string, port?: number): Error {
    if (!isErrorValue(raw)) return new Error(String(raw));
    const code = errorCode(raw);
    if (typeof code !== 'number' || !(code < 0)) return raw;
    const name = errnoName(code);
    if (name === undefined) return raw;
    const where = port === undefined ? address : `${address}:${port}`;
    const err = new Error(`listen ${name}: ${errnoDescription(code)}${where ? ` ${where}` : ''}`) as NodeJS.ErrnoException & {
        address?: string;
        port?: number;
    };
    err.code = name;
    err.errno = code;
    err.syscall = 'listen';
    err.address = address;
    if (port !== undefined) err.port = port;
    return err;
}

// A read error is fatal in Node: destroy(err) emits one 'error' then 'close'
// with hadError=true. Emitting bare and leaving the socket open was measured to
// produce 35 'error' emissions on a peer RST mid-write (later ones raw native
// errors with a numeric code) and no 'close' at all.
export function destroyWithReadError(socket: Socket, raw: unknown): void {
    if (socket._destroyed) return;
    socket.destroy(normalizeErrnoError(raw, 'read'));
}

// Emitting a listen failure inline makes the standard EADDRINUSE retry throw
// out of listen() instead of reaching an 'error' listener.
export function emitListenErrorAsync(server: Server, err: Error): void {
    deferTick(() => emitErrorQuietly(server, err));
}

// Measured against Node v24.18: `listen()` never emits 'listening' inline, and
// emitting inline broke both `listen(p); on('listening', h)` and listen
// callbacks that close the server (the close callback was silently dropped).
export function emitListeningAsync(server: Server): void {
    deferTick(() => {
        // close() between listen() and this tick means Node never emits.
        if (!server._listening) return;
        server.emit('listening');
    });
}

// Port validation, address-family normalisation, and connect-time DNS
// resolution. Internal to the net module — not re-exported from mod.ts.

export type ResolvedConnectAddress = { address: string; family: 4 | 6 };

export function normalizeFamily(value: unknown): 0 | 4 | 6 {
    if (value === undefined || value === 0) return 0;
    if (value === 4 || value === 'IPv4') return 4;
    if (value === 6 || value === 'IPv6') return 6;
    throw new TypeError(`The "family" option must be 0, 4, 6, "IPv4", or "IPv6". Received ${String(value)}`);
}

// Node's ERR_SOCKET_BAD_PORT text reports the RAW value, so a numeric string
// stays `type string ('99999')` and is not coerced first. Measured v24.18.0.
export function badPortError(value: unknown, name: string): RangeError {
    const shown = typeof value === 'string' ? `'${value}'` : String(value);
    return Object.assign(
        new RangeError(`${name} should be >= 0 and < 65536. Received type ${typeof value} (${shown}).`),
        { code: 'ERR_SOCKET_BAD_PORT' },
    );
}

export function validatePort(value: unknown, name = 'Port'): number {
    // Accepts a numeric string and returns `port | 0`, like Node; undici passes
    // the port through from URL parsing, where it is a string.
    const bad = (typeof value !== 'number' && typeof value !== 'string')
        || (typeof value === 'string' && value.trim().length === 0)
        || +value !== (+value >>> 0)
        || +value > 0xFFFF;
    if (bad) throw badPortError(value, name);
    return +value | 0;
}

export function abortError(): Error & { code: string; name: string } {
    const error = new Error('The operation was aborted') as Error & { code: string; name: string };
    error.code = 'ABORT_ERR';
    error.name = 'AbortError';
    return error;
}

export function resolveConnectAddresses(hostname: string, options: TcpNetConnectOpts, all: boolean): Promise<LookupAddress[]> {
    const requestedFamily = normalizeFamily(options.family);
    const literalFamily = isIPv4(hostname) ? 4 : isIPv6(hostname) ? 6 : 0;
    if (literalFamily) {
        if (requestedFamily && requestedFamily !== literalFamily) {
            const error = new Error('Address family not supported') as Error & { code?: string };
            error.code = 'EAI_FAMILY';
            return Promise.reject(error);
        }
        return Promise.resolve([{ address: hostname, family: literalFamily }]);
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error: unknown, address?: string | LookupAddress[], family?: number | string): void => {
            if (settled) return;
            settled = true;
            if (error) {
                reject(error);
                return;
            }
            if (all) {
                if (!Array.isArray(address) || address.length === 0) {
                    reject(Object.assign(new Error('Invalid address returned by lookup'), { code: 'EAI_FAIL' }));
                } else {
                    resolve(address);
                }
                return;
            }
            const resolvedFamily = family === 'IPv4' ? 4 : family === 'IPv6' ? 6 : family;
            if (typeof address !== 'string' || (resolvedFamily !== 4 && resolvedFamily !== 6)) {
                reject(Object.assign(new Error('Invalid address returned by lookup'), { code: 'EAI_FAIL' }));
                return;
            }
            if (requestedFamily && requestedFamily !== resolvedFamily) {
                reject(Object.assign(new Error('Address family not supported'), { code: 'EAI_FAMILY' }));
                return;
            }
            resolve([{ address, family: resolvedFamily }]);
        };

        if (options.lookup) {
            try {
                const lookupOptions = {
                    family: requestedFamily,
                    hints: options.hints ?? 0,
                    ...(all ? { all: true } : {}),
                };
                options.lookup(hostname, lookupOptions, finish);
            } catch (error) {
                finish(error);
            }
            return;
        }

        nativeDns.resolve(hostname, {
            family: requestedFamily === 4 ? os.AF_INET : requestedFamily === 6 ? os.AF_INET6 : os.AF_UNSPEC,
            hints: options.hints ?? 0,
        }).then((addresses: Array<{ ip: string; family: number }>) => {
            const first = addresses[0];
            const error = first ? null : Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
            finish(error, all ? addresses.map(({ ip, family }) => ({ address: ip, family })) : first?.ip, first?.family);
        }, finish);
    });
}

export function orderConnectAddresses(addresses: LookupAddress[]): ResolvedConnectAddress[] {
    const preferred: ResolvedConnectAddress[] = [];
    const alternate: ResolvedConnectAddress[] = [];
    const seen = new Set<string>();
    for (const { address, family } of addresses) {
        if (typeof address !== 'string' || (family !== 4 && family !== 6) || isIP(address) !== family) continue;
        const key = `${family}:${address}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const destination = preferred.length === 0 || family === preferred[0].family ? preferred : alternate;
        destination.push({ address, family });
    }
    const ordered: ResolvedConnectAddress[] = [];
    for (let index = 0; index < Math.max(preferred.length, alternate.length); index++) {
        if (index < preferred.length) ordered.push(preferred[index]);
        if (index < alternate.length) ordered.push(alternate[index]);
    }
    return ordered;
}

// IP-literal utilities: `isIP` / `isIPv4` / `isIPv6` plus the IPv6 parser
// shared with BlockList.

export function isIP(input: string): number {
    if (isIPv4(input)) return 4;
    if (isIPv6(input)) return 6;
    return 0;
}

export function isIPv6(input: string): boolean {
    return parseIpv6Parts(input) !== null;
}
