import { HttpClient, createHttpClientWithProxyRules, type HttpClientOptions } from '../webapi/fetch/http-client';

const evbus = import.meta.use('evbus');

export { HttpClient };
export type { HttpClientOptions };

function createHttpClient(options: HttpClientOptions = {}): HttpClient {
    return new HttpClient(options);
}

Object.assign(Deno, {
    createHttpClient,
    HttpClient
});

evbus.set('cno.http', 'createBunHttpClient', createHttpClientWithProxyRules);
