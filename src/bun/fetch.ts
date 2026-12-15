import { getEnv } from '../utils/env';
import { normalizeTlsOptions, type BunTlsConfig } from './tls';

const evbus = import.meta.use('evbus');
const webFetch = globalThis.fetch;
const unsupportedOptions = [
    'verbose', 'session', 's3', 'unix', 'protocol', 'decompress', 'compress', 'maxRedirects', 'timeout',
] as const;

type BunProxyOptions = { url: string; noProxy?: string };
type CreateBunHttpClient = (tls: BunTlsConfig | undefined, proxy?: BunProxyOptions | false) => Deno.HttpClient;
const createBunHttpClient = evbus.get<CreateBunHttpClient>('cno.http', 'createBunHttpClient');

function proxyOptions(value: unknown): BunProxyOptions | false | undefined {
    if (value === false) return false;
    let url = value;
    let respectNoProxy = true;
    if (value !== null && typeof value === 'object' && !(value instanceof URL)) {
        const options = value as Record<string, unknown>;
        url = options.url;
        if (url === undefined || url === null) return undefined;
        if (options.headers !== undefined) throw new TypeError('Bun.fetch: custom proxy headers are unsupported.');
        const respect = options.respectNoProxy;
        if (respect !== undefined) {
            if (typeof respect !== 'boolean') throw new TypeError('Bun.fetch: proxy respectNoProxy must be a boolean.');
            respectNoProxy = respect;
        }
    } else if (value === undefined || value === null || value === '' || typeof value === 'number') {
        return undefined;
    }
    if (typeof url !== 'string' && !(url instanceof URL)) throw new TypeError('Bun.fetch: proxy must name an HTTP or HTTPS URL.');
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new TypeError('Bun.fetch: only HTTP and HTTPS proxies are supported.');
    }
    const noProxy = respectNoProxy ? getEnv('no_proxy') || getEnv('NO_PROXY') : undefined;
    return { url: parsed.href, noProxy };
}

export const fetch: typeof globalThis.fetch = async function fetch(input, init = undefined) {
    const options = init !== null && (typeof init === 'object' || typeof init === 'function')
        ? init as RequestInit & Record<string, unknown>
        : undefined;
    if (options === undefined) return webFetch(input);
    for (const name of unsupportedOptions) {
        if (Reflect.get(options, name) !== undefined) {
            throw new TypeError(`Bun.fetch: unsupported Bun-specific option "${name}".`);
        }
    }

    const proxy = proxyOptions(options.proxy);
    const tlsInput = options.tls;
    const tls = tlsInput !== null && typeof tlsInput === 'object'
        ? normalizeTlsOptions(tlsInput, 'client')
        : undefined;
    if (tls?.alpnProtocols !== undefined || tls?.servername !== undefined) {
        throw new TypeError('Bun.fetch: custom TLS ALPN and serverName are unsupported.');
    }
    if (proxy === undefined && tls === undefined) return webFetch(input, options);
    if (options.client != null) {
        throw new TypeError('Bun.fetch: a host client cannot be combined with proxy or TLS options.');
    }

    if (!createBunHttpClient) throw new TypeError('Bun.fetch: this host does not support Bun HTTP clients.');
    const client = createBunHttpClient(tls, proxy);
    try {
        // Preserve dictionary getters' receivers while supplying the host client.
        const clientInit = new Proxy({} as RequestInit, {
            get(_target, name) {
                return name === 'client' ? client : Reflect.get(options, name, options);
            },
            has(_target, name) {
                return name === 'client' || Reflect.has(options, name);
            },
        });
        return await webFetch(input, clientInit);
    } finally {
        // In-flight response bodies retain the pool through the host lease.
        client.close();
    }
};
