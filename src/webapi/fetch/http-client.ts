import { errors } from '../../deno/01_errors';
import { basicAuth, connectDirectTcp, openTcp } from '../../utils/http';
import { connectHttpProxyTunnel, connectViaProxy, type ProxyConfig, type ProxyType } from '../../utils/proxy';
import type { RawConnection } from '../../utils/network-hooks';
import { wrapDenoError } from '../../utils/wrap';
import { createCurlPool } from './helpers';
import type { SocketTransport, TcpSocket } from '@cnojs/http/socket';

const timers = import.meta.use('timers');
const ssl = import.meta.use('ssl');

export interface HttpClientOptions {
    caCerts?: string[];
    cert?: string;
    key?: string;
    proxy?: {
        transport?: 'http' | 'https' | 'socks5';
        url: string;
        basicAuth?: {
            username: string;
            password: string;
        };
    };
    poolMaxIdlePerHost?: number;
    poolIdleTimeout?: number | false;
    http2?: boolean;
}

export interface HttpClientLease {
    pool: CModuleCURL.ConnPool;
    release(): void;
}

export const acquireHttpClientPool = Symbol('acquireHttpClientPool');
export const clientProxy = Symbol('clientProxy');
export const clientConnector = Symbol('clientConnector');

function parseProxy(proxy: NonNullable<HttpClientOptions['proxy']>): ProxyConfig {
    if (!proxy || typeof proxy.url !== 'string') throw new TypeError('proxy.url must be a string');
    const url = new URL(proxy.url);
    const type = url.protocol.slice(0, -1);
    if (!url.hostname || !isProxyType(type) || (proxy.transport !== undefined && proxy.transport !== type
        && !(proxy.transport === 'socks5' && type === 'socks5h'))) {
        throw new TypeError('Unsupported proxy protocol');
    }
    const user = proxy.basicAuth?.username ?? (url.username ? decodeURIComponent(url.username) : undefined);
    const pass = proxy.basicAuth?.password ?? (url.password ? decodeURIComponent(url.password) : undefined);
    url.username = '';
    url.password = '';
    return { url: url.href, type, user, pass };
}

function isProxyType(type: string): type is ProxyType {
    return type === 'http' || type === 'https' || type === 'socks4' || type === 'socks4a' || type === 'socks5' || type === 'socks5h';
}

function hostForUrl(hostname: string): string {
    if (hostname.startsWith('[') && hostname.endsWith(']')) return hostname;
    return hostname.includes(':') ? `[${hostname}]` : hostname;
}

export class HttpClient {
    #options: HttpClientOptions;
    [clientProxy]: ProxyConfig | null | undefined;
    #sslContext: CModuleSSL.Context | null = null;
    #pool: CModuleCURL.ConnPool | undefined;
    #requests = 0;
    #idleTimer: number | null = null;
    #closed = false;

    constructor(options: HttpClientOptions = {}) {
        if ((options.cert === undefined) !== (options.key === undefined)) {
            throw new TypeError('cert and key must be provided together');
        }
        this[clientProxy] = options.proxy === undefined ? null : parseProxy(options.proxy);
        this.#options = {
            poolIdleTimeout: 30000,
            http2: true,
            ...options,
        };
    }

    static isHttpClient(value: unknown): value is HttpClient {
        return typeof value === 'object' && value !== null && #pool in value;
    }

    get options(): HttpClientOptions {
        return this.#options;
    }

    assertOpen(): void {
        if (this.#closed) throw new errors.BadResource('Bad resource ID');
    }

    [acquireHttpClientPool](): HttpClientLease {
        this.assertOpen();
        this.#clearIdleTimer();
        const pool = this.#pool ??= createCurlPool();
        this.#requests++;
        let released = false;
        return {
            pool,
            release: () => {
                if (released) return;
                released = true;
                if (--this.#requests !== 0) return;
                if (this.#closed) this.#closePool();
                else this.#scheduleIdleClose();
            },
        };
    }

    async [clientConnector](url: URL, onSocket: (socket: TcpSocket) => void): Promise<RawConnection> {
        this.assertOpen();
        const proxy = this[clientProxy];
        const tls = (this.#options.caCerts || this.#options.cert || this.#options.key)
            ? { caCerts: this.#options.caCerts, cert: this.#options.cert, key: this.#options.key }
            : undefined;
        return proxy ? connectViaProxy(url, proxy, tls, onSocket) : { socket: await connectDirectTcp(url, tls, onSocket) };
    }

    getProxyUrl(): URL | null {
        const proxy = this[clientProxy];
        return proxy ? new URL(proxy.url) : null;
    }

    getSSLContext(): CModuleSSL.Context | null {
        if (!this.#sslContext && (this.options.caCerts || this.options.cert || this.options.key)) {
            this.#sslContext = this.createSSLContext();
        }
        return this.#sslContext;
    }

    getProxyAuth(): string | null {
        const proxy = this[clientProxy];
        return proxy?.user != null ? basicAuth(proxy.user, proxy.pass) : null;
    }

    @wrapDenoError
    async connect(hostname: string, port: number, isSecure: boolean): Promise<SocketTransport> {
        if (this.#closed) throw new Error('HttpClient is closed');

        const target = new URL(`${isSecure ? 'https' : 'http'}://${hostForUrl(hostname)}:${port}/`);
        const proxy = this[clientProxy];
        if (!proxy) return (await openTcp(hostname, port)).socket;
        if (proxy.type !== 'http') {
            throw new TypeError('HttpClient.connect supports only HTTP proxies');
        }
        if (isSecure) return (await connectHttpProxyTunnel(target, proxy)).socket;
        const proxyUrl = new URL(proxy.url);
        return (await openTcp(proxyUrl.hostname, Number(proxyUrl.port) || 80)).socket;
    }

    private createSSLContext(): CModuleSSL.Context {
        const ca = this.options.caCerts?.filter(cert => cert && cert.trim()).join('\n');
        const cert = this.options.cert?.trim() ? this.options.cert : undefined;
        const key = this.options.key?.trim() ? this.options.key : undefined;
        return new ssl.Context({
            mode: 'client',
            verify: !!ca,
            ...(ca ? { ca } : {}),
            ...(cert && key ? { cert, key } : {}),
        });
    }

    #closePool(): void {
        this.#clearIdleTimer();
        const pool = this.#pool;
        this.#pool = undefined;
        pool?.close();
    }

    #clearIdleTimer(): void {
        if (this.#idleTimer === null) return;
        timers.clearTimeout(this.#idleTimer);
        this.#idleTimer = null;
    }

    #scheduleIdleClose(): void {
        this.#clearIdleTimer();
        const timeout = this.options.poolIdleTimeout;
        const pool = this.#pool;
        if (pool === undefined || timeout === false || timeout === undefined) return;
        this.#idleTimer = timers.setTimeout(() => {
            this.#idleTimer = null;
            if (this.#closed || this.#requests !== 0 || this.#pool !== pool) return;
            if (pool.closeIdleConnections) pool.closeIdleConnections();
            else this.#closePool();
        }, timeout);
        timers.unrefTimer(this.#idleTimer);
    }

    close(): void {
        if (this.#closed) throw new errors.BadResource('Bad resource ID');
        this.#closed = true;
        this.#clearIdleTimer();
        if (this.#requests === 0) {
            this.#closePool();
        } else if (this.#pool?.closeIdleConnections) {
            // close() can be called by a fetch observer inside curl_multi_socket_action.
            const pool = this.#pool;
            queueMicrotask(() => {
                if (this.#pool === pool) pool.closeIdleConnections?.();
            });
        }
        // Older libcurl has no idle-only eviction API; the last lease closes its pool.
    }

    [Symbol.dispose](): void {
        if (!this.#closed) this.close();
    }
}

export function createHttpClientWithProxyRules(
    options: Pick<HttpClientOptions, 'caCerts' | 'cert' | 'key'> | undefined,
    proxy?: { url: string; noProxy?: string } | false,
): HttpClient {
    const client = new HttpClient(options);
    if (proxy === undefined) client[clientProxy] = undefined;
    else if (proxy) client[clientProxy] = { ...parseProxy(proxy), noProxy: proxy.noProxy };
    return client;
}
