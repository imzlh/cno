import { Headers } from "../headers";
import pkg from "../../../package.json";
import { getFetchHook, getUserAgentOverride, getExtraHTTPHeaders, getFetchInterceptHook, captureUserNetworkCallFrames, getCurlInitHook, type NetworkCallFrame, type InterceptResult } from "../../utils/network-hooks";
import { acquireHttpClientPool, type HttpClient, type HttpClientLease } from "./http-client";
import { getRequestClient, Request } from "./request";
import { Response, setResponseMetadata } from "./response";
import { abortError, attachCurlDebugTrace, buildConnectionInfo, compressionAcceptEncoding, curlMod, engine, getCurlPool, headerPairsToHeaders, isCurlTimeoutError, isNullBodyStatus, maxPendingBodyBytes, parseHeaders, prepareRequestBody, streamHighWaterMark, throwIfAborted, timeoutError, toCurlBody, truncateHookPostData } from "./helpers";
import { isLocalFetchProtocol, loadLocalProtocol } from "./protocols";

type Uint8Array = globalThis.Uint8Array<ArrayBuffer>;
type CurlProxyType = NonNullable<Parameters<CModuleCURL.CURL['setProxy']>[1]>;
type RequestInput = ConstructorParameters<typeof Request>[0];
type FetchStreamController = ReadableStreamDefaultController<Uint8Array> & {
    _backpressured?: boolean;
    _onEnqueueCallback?: (() => void) | null;
    _onDequeueCallback?: (() => void) | null;
};
type BodyTerminal = { type: 'close' } | { type: 'error'; error: unknown };

const CURL_PROXY_TYPES = new Set<string>(['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h']);
const { version } = pkg as { version: string };

let _fetchIdCounter = 0;
function newRequestId(): string { return `fetch-${++_fetchIdCounter}`; }

function emitFetchHookQuietly(callback: () => void): void {
    try {
        callback();
    } catch {
        // Network hooks are debug observers; failures must not change fetch().
    }
}

function isCurlProxyType(value: string): value is CurlProxyType {
    return CURL_PROXY_TYPES.has(value);
}

function getCurlProxyType(protocol: string): CurlProxyType {
    const value = protocol.endsWith(':') ? protocol.slice(0, -1) : protocol;
    if (isCurlProxyType(value)) return value;
    throw new Error(`Unsupported proxy protocol: ${protocol}`);
}

function isFollowedRedirect(status: number, headerPairs: Array<[string, string]>): boolean {
    if (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308) return false;
    return headerPairs.some(([name, value]) => name === 'location' && value.length > 0);
}

function getEffectiveUrl(curl: CModuleCURL.CURL, fallback: string): string {
    const value = curl.getInfo(curlMod.CURLINFO_EFFECTIVE_URL);
    return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function abortCurlQuietly(curl: CModuleCURL.CURL): void {
    try {
        curl.abort();
    } catch {
        // Abort is best-effort once the request has been short-circuited.
    }
}

function pauseCurlRecvQuietly(curl: CModuleCURL.CURL): boolean {
    try {
        curl.pauseRecv();
        return true;
    } catch {
        return false;
    }
}

function resumeCurlRecvQuietly(curl: CModuleCURL.CURL): boolean {
    try {
        curl.resumeRecv();
        return true;
    } catch {
        return false;
    }
}

function readFinalUrl(curl: CModuleCURL.CURL, fallback: string): string {
    try {
        return getEffectiveUrl(curl, fallback);
    } catch {
        return fallback;
    }
}

function toRequestInput(input: unknown): RequestInput {
    if (input instanceof URL || input instanceof Request || typeof input === 'string') return input;
    return String(input);
}

function clearCurlProxy(curl: CModuleCURL.CURL): void {
    curl.setOpt(curlMod.CURLOPT_PROXY, null);
    curl.setOpt(curlMod.CURLOPT_PROXYTYPE, curlMod.CURLPROXY_HTTP);
    curl.setOpt(curlMod.CURLOPT_PROXYUSERNAME, null);
    curl.setOpt(curlMod.CURLOPT_PROXYPASSWORD, null);
    curl.setOpt(curlMod.CURLOPT_NOPROXY, null);
}

/** Apply Deno.HttpClient proxy + mTLS settings without touching the filesystem. */
function applyClientToCurl(curl: CModuleCURL.CURL, client: HttpClient, url: URL): void {
    const opts = client.options;
    curl.setHTTPVersion(opts.http2 === false ? '1.1' : '2TLS');
    const proxy = opts.proxy;
    if (proxy) {
        clearCurlProxy(curl);
        const proxyUrl = client.shouldUseProxy(url) ? client.getProxyUrl() : null;
        if (proxyUrl) {
            curl.setProxy(proxyUrl.href, getCurlProxyType(proxyUrl.protocol));
            if (proxy.basicAuth) {
                curl.setOpt(curlMod.CURLOPT_PROXYUSERNAME, proxy.basicAuth.username);
                curl.setOpt(curlMod.CURLOPT_PROXYPASSWORD, proxy.basicAuth.password);
            }
        }
    }

    if (opts.caCerts?.length) {
        const option = curlMod.CURLOPT_CAINFO_BLOB;
        if (typeof option !== 'number') throw new Error('custom CA certificates require libcurl with CAINFO_BLOB support');
        curl.setOpt(option, engine.encodeString(opts.caCerts.join('\n')));
    }
    if (opts.cert) {
        const option = curlMod.CURLOPT_SSLCERT_BLOB;
        if (typeof option !== 'number') throw new Error('client certificates require libcurl with SSLCERT_BLOB support');
        curl.setOpt(option, engine.encodeString(opts.cert));
    }
    if (opts.key) {
        const option = curlMod.CURLOPT_SSLKEY_BLOB;
        if (typeof option !== 'number') throw new Error('client keys require libcurl with SSLKEY_BLOB support');
        curl.setOpt(option, engine.encodeString(opts.key));
    }
}

const CURL_INTERNAL_HEADERS = [
    'accept-encoding',
    'connection',
    'content-length',
    'date',
    'host',
    'pragma',
    'proxy-connection',
]
function filterHeaders(headers: Headers): void {
    for (const name of CURL_INTERNAL_HEADERS) headers.delete(name);
}


// ----------------------------------------------------------------------------
export async function performFetch(request: Request, url: URL): Promise<Response> {
    throwIfAborted(request.signal);
    const client = getRequestClient(request);
    if (isLocalFetchProtocol(url.protocol)) {
        client?.assertOpen();
        const localResponse = (await loadLocalProtocol(url, request.url))!;
        const response = new Response(localResponse.body, {
            status: localResponse.status,
            statusText: localResponse.status === 200 ? 'OK' : '',
            headers: localResponse.headers,
        });
        setResponseMetadata(response, { url: localResponse.url, type: 'basic' });
        return response;
    }

    // Admit the request before body preparation yields to user code.
    const lease = client?.[acquireHttpClientPool]();
    try {
        return await performCurlFetch(request, url, client, lease);
    } catch (error) {
        lease?.release();
        throw error;
    }
}

async function performCurlFetch(request: Request, url: URL, client?: HttpClient, lease?: HttpClientLease): Promise<Response> {
    const preparedBody = await prepareRequestBody(request);
    const body = preparedBody.kind === 'buffer' ? preparedBody.body : null;
    throwIfAborted(request.signal);

    const curl = new curlMod.CURL(lease?.pool ?? getCurlPool());

    // A Deno.HttpClient is applied to curl rather than reimplementing HTTP on a raw socket.
    const configureRequestNetwork = (target: URL) => {
        getCurlInitHook()?.(curl, target);
        if (client) applyClientToCurl(curl, client, target);
    };
    const abortCurl = () => {
        abortCurlQuietly(curl);
    };
    const netHook = getFetchHook();
    const curlTrace = netHook ? attachCurlDebugTrace(curl) : undefined;
    const interceptHook = getFetchInterceptHook();
    const requestId = (netHook || interceptHook) ? newRequestId() : '';
    const ts = () => Date.now() / 1000;
    const reqCallFrames = (netHook || interceptHook) ? request.getInitiatorCallFrames() : undefined;

    const finalHeaders = new Headers(request.headers);
    const extraHdrs = getExtraHTTPHeaders();
    for (const [k, v] of Object.entries(extraHdrs))
        finalHeaders.set(k, v);

    const uaOverride = getUserAgentOverride();
    if (uaOverride)
        finalHeaders.set('User-Agent', uaOverride);
    else if (!finalHeaders.has('User-Agent'))
        finalHeaders.set('User-Agent', `cno/${version}`);

    // Read before filterHeaders strips it.
    const acceptEncoding = compressionAcceptEncoding(finalHeaders);

    if (!finalHeaders.has('Referer') && request.referrer && request.referrer !== 'no-referrer' && request.referrer !== 'about:client') {
        try {
            const refUrl = new URL(request.referrer);
            if (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') {
                finalHeaders.set('Referer', refUrl.href);
            }
        } catch { /* invalid referrer, skip */ }
    }

    filterHeaders(finalHeaders);

    // curl.setHeaders takes a Record, so duplicates are folded: ", " per
    // HTTP/1.1 §3.2.2, except Cookie which uses "; " per RFC 6265 §5.4.
    const objHeaders: Record<string, string> = {};
    for (const [k, v] of finalHeaders.entries()) {
        if (k in objHeaders) {
            objHeaders[k] += (k === 'cookie' ? '; ' : ', ') + v;
        } else {
            objHeaders[k] = v;
        }
    }
    curl.setUrl(url.href)
        .setMethod(request.method)
        .setHeaders(objHeaders);
    configureRequestNetwork(url);
    curl.setOpt(curlMod.CURLOPT_AUTOREFERER, 1);  // update Referer to the Location URL on each redirect hop
    curl.setAcceptEncoding(acceptEncoding);
    // Bound a hung upstream so one fetch cannot block forever.
    curl.setConnectTimeout(15000);

    if (request.redirect === 'error' || request.redirect === 'manual') {
        curl.setFollowRedirects(false);
    } else {
        curl.setFollowRedirects(true);
        curl.setMaxRedirects(20);
    }

    if (preparedBody.kind === 'buffer' && body && body.length > 0) {
        curl.setBody(toCurlBody(body));
    }

    const headersDone = Promise.withResolvers<{ status: number; headers: Array<[string, string]> }>();
    let performStarted = false;
    let cancelInterception: ((reason: unknown) => void) | null = null;
    let abortHandler: (() => void) | null = null;
    if (request.signal) {
        abortHandler = () => {
            const err = abortError(request.signal);
            const cancel = cancelInterception;
            if (cancel) cancel(err);
            if (performStarted) {
                headersDone.reject(err);
                errorBody(err);
            } else if (!cancel) {
                removeAbortHandler();
            }
            abortCurl();
        };
        if (request.signal.aborted) {
            abortCurl();
            throw abortError(request.signal);
        }
        request.signal.addEventListener('abort', abortHandler, { once: true });
    }

    const removeAbortHandler = () => {
        if (abortHandler && request.signal) {
            request.signal.removeEventListener('abort', abortHandler);
            abortHandler = null;
        }
    };

    // Resolve immediately when headers arrive; stream body via ReadableStream.
    let streamController: FetchStreamController | null = null;
    let bodyCanceled = false;
    let bodyTerminal: BodyTerminal | null = null;
    const pendingBodyChunks: Uint8Array[] = [];
    let pendingBodySize = 0;

    let curlRecvPaused = false;

    const pauseCurlRecv = () => {
        if (curlRecvPaused || bodyCanceled || bodyTerminal) return;
        if (pauseCurlRecvQuietly(curl)) {
            curlRecvPaused = true;
        }
    };

    const resumeCurlRecv = () => {
        if (!curlRecvPaused || bodyCanceled || bodyTerminal) return;
        if (resumeCurlRecvQuietly(curl)) {
            curlRecvPaused = false;
        }
    };

    const shiftPendingBodyChunk = (): Uint8Array | undefined => {
        const chunk = pendingBodyChunks.shift();
        if (chunk) pendingBodySize -= chunk.byteLength;
        return chunk;
    };

    const shouldPauseCurlRecv = (): boolean => {
        if (bodyCanceled || bodyTerminal) return false;
        if (!streamController) return pendingBodySize >= maxPendingBodyBytes;
        return pendingBodySize >= maxPendingBodyBytes || !!streamController._backpressured;
    };

    const syncCurlBackpressure = () => {
        if (shouldPauseCurlRecv()) pauseCurlRecv();
        else resumeCurlRecv();
    };

    const flushPendingBodyChunks = () => {
        if (!streamController) return;
        while (pendingBodyChunks.length > 0) {
            if (streamController._backpressured) break;
            const chunk = shiftPendingBodyChunk();
            if (!chunk) break;
            try {
                streamController.enqueue(chunk);
            } catch {
                bodyCanceled = true;
                break;
            }
        }
        syncCurlBackpressure();
        if (bodyTerminal?.type === 'close' && pendingBodyChunks.length === 0 && !bodyCanceled) {
            streamController._onDequeueCallback = null;
            streamController.close();
        }
    };

    const enqueueBodyChunk = (chunk: Uint8Array): void => {
        if (bodyCanceled || bodyTerminal) return;
        if (!streamController || streamController._backpressured) {
            pendingBodyChunks.push(chunk);
            pendingBodySize += chunk.byteLength;
            syncCurlBackpressure();
            return;
        }
        try {
            streamController.enqueue(chunk);
        } catch {
            bodyCanceled = true;
            return;
        }
        syncCurlBackpressure();
    };

    const closeBody = () => {
        if (bodyCanceled || bodyTerminal) return;
        resumeCurlRecv();
        bodyTerminal = { type: 'close' };
        if (!streamController) {
            return;
        }
        flushPendingBodyChunks();
    };

    const errorBody = (error: unknown) => {
        if (bodyCanceled || bodyTerminal) return;
        resumeCurlRecv();
        pendingBodyChunks.length = 0;
        pendingBodySize = 0;
        if (!streamController) {
            bodyTerminal = { type: 'error', error };
            return;
        }
        streamController._onDequeueCallback = null;
        streamController.error(error);
        bodyTerminal = { type: 'error', error };
    };

    const startBody = (controller: ReadableStreamDefaultController<Uint8Array>) => {
        const fetchController = controller as FetchStreamController;
        streamController = fetchController;
        fetchController._onEnqueueCallback = syncCurlBackpressure;
        fetchController._onDequeueCallback = flushPendingBodyChunks;
        if (bodyTerminal?.type === 'error') {
            pendingBodyChunks.length = 0;
            pendingBodySize = 0;
            controller.error(bodyTerminal.error);
        } else {
            flushPendingBodyChunks();
            syncCurlBackpressure();
        }
    };

    // An interceptor can settle the fetch before perform() takes over cleanup.
    const cleanupBeforePerform = () => {
        cancelInterception = null;
        removeAbortHandler();
        pendingBodyChunks.length = 0;
        pendingBodySize = 0;
        abortCurl();
    };
    const throwIfAbortedBeforePerform = () => {
        if (!request.signal?.aborted) return;
        const error = abortError(request.signal);
        cancelInterception?.(error);
        cleanupBeforePerform();
        throw error;
    };

    const followingRedirects = request.redirect !== 'error' && request.redirect !== 'manual';
    let didRedirect = false;
    let redirectError: unknown;
    let waitingForFinalHeaders = false; // true between a redirect hop and the final onHeadersComplete

    curl.onHeadersComplete((status, headers) => {
        // Parse the raw block once; the redirect decision, netHook record and
        // the response Headers all derive from these pairs.
        const headerPairs = parseHeaders(headers);
        const isRedirectStatus = isFollowedRedirect(status, headerPairs);

        // When curl follows redirects, onHeadersComplete fires for each hop.
        // Skip intermediate redirect responses entirely — the netHook and
        // headersDone should only see the FINAL response.
        if (isRedirectStatus && followingRedirects) {
            try {
                // Deno admits the next hop when headers arrive, before draining this body.
                client?.assertOpen();
            } catch (error) {
                // An automatic redirect is a new request under the client resource.
                // Throwing from the header callback stops libcurl before it follows.
                redirectError = error;
                throw error;
            }
            didRedirect = true;
            waitingForFinalHeaders = true;
            // Discard any body chunks accumulated from the redirect response
            // so the body stream and netHook only contain the final response.
            pendingBodyChunks.length = 0;
            pendingBodySize = 0;
            return;
        }

        // Drop any leftover redirect-hop body before the final response starts.
        if (waitingForFinalHeaders) {
            pendingBodyChunks.length = 0;
            pendingBodySize = 0;
        }
        waitingForFinalHeaders = false;

        // Parse headers into object only for the final response.
        if (netHook) {
            const hdrs: Record<string, string> = {};
            for (const [k, v] of headerPairs) hdrs[k] = v;
            const responseUrl = readFinalUrl(curl, url.href);
            emitFetchHookQuietly(() => {
                netHook.onResponse?.({
                    requestId, url: responseUrl, status, headers: hdrs,
                    requestHeaders: objHeaders,
                    resourceType: 'Fetch',
                    connection: buildConnectionInfo(curl, reqStartTime, curlTrace), timestamp: ts()
                });
            });
        }

        headersDone.resolve({ status, headers: headerPairs });
    });

    curl.onData((chunk: ArrayBuffer) => {
        // Drop redirect body data (e.g. 302 HTML page) entirely: no netHook
        // emission and no buffering into the final response body.
        if (waitingForFinalHeaders) return false;
        const chunkView = new Uint8Array(chunk);
        const chunkBytes = new Uint8Array(chunkView.byteLength);
        chunkBytes.set(chunkView);
        if (netHook) {
            // enqueueBodyChunk hands the same buffer on without mutating it, so
            // the observer can share it like the base64 hook does.
            emitFetchHookQuietly(() => {
                netHook.onData?.({ requestId, data: chunkBytes, timestamp: ts() });
            });
        }
        enqueueBodyChunk(chunkBytes);
        return false;
    });

    // CDP Fetch interception: pause request before sending, let DevTools
    // modify/fulfill/fail it. Must happen after all curl options are configured
    // and after AbortSignal is wired, but before perform().
    if (interceptHook?.onRequest) {
        let result: InterceptResult | null;
        try {
            let settleAborted!: (value: { type: 'aborted'; reason: unknown }) => void;
            const aborted = new Promise<{ type: 'aborted'; reason: unknown }>((resolve) => {
                settleAborted = resolve;
            });
            cancelInterception = (reason) => {
                cancelInterception = null;
                try {
                    interceptHook.cancelRequest?.(requestId);
                } catch {
                    // Cancellation must preserve the AbortSignal reason.
                }
                settleAborted({ type: 'aborted', reason });
            };
            throwIfAbortedBeforePerform();
            const hookResult = Promise.resolve(interceptHook.onRequest({
                requestId, url: url.href, method: request.method,
                headers: objHeaders, postData: truncateHookPostData(body ?? null),
                callFrames: reqCallFrames, resourceType: 'Fetch',
            })).then(
                (value) => ({ type: 'result' as const, value }),
                (error: unknown) => ({ type: 'error' as const, error }),
            );
            const outcome = request.signal ? await Promise.race([hookResult, aborted]) : await hookResult;
            if (outcome.type === 'aborted') throw outcome.reason;
            if (outcome.type === 'error') throw outcome.error;
            result = outcome.value;
        } catch (error) {
            cancelInterception = null;
            cleanupBeforePerform();
            throw error;
        }
        if (result) {
            if (result.action === 'fulfill') {
                throwIfAbortedBeforePerform();
                cleanupBeforePerform();
                lease?.release();
                const resHeaders = new Headers();
                for (const [k, v] of result.responseHeaders) resHeaders.set(k, v);
                return new Response(result.body, { status: result.responseCode, headers: resHeaders });
            }
            if (result.action === 'fail') {
                throwIfAbortedBeforePerform();
                cancelInterception = null;
                removeAbortHandler();
                abortCurl();
                throw new TypeError(`Request blocked: ${result.reason}`);
            }
            // action === 'continue': apply modifications to the already-configured curl handle
            try {
                if (result.url) {
                    curl.setUrl(result.url);
                    configureRequestNetwork(new URL(result.url, url));
                }
                if (result.method) curl.setMethod(result.method);
                if (result.headers) curl.setHeaders(result.headers);
                if (result.postData) curl.setBody(toCurlBody(result.postData));
            } catch (error) {
                cleanupBeforePerform();
                throw error;
            }
        }
    }

    throwIfAbortedBeforePerform();
    cancelInterception = null;
    const reqStartTime = Date.now() / 1000;  // absolute start for timing delta calc
    if (netHook) {
        emitFetchHookQuietly(() => {
            netHook.onRequest?.({
                requestId, url: url.href, method: request.method,
                headers: objHeaders, postData: truncateHookPostData(body ?? null), callFrames: reqCallFrames, resourceType: 'Fetch', timestamp: reqStartTime
            });
        });
    }

    // perform() runs in background; we await headers independently
    let performPromise: Promise<unknown>;
    try {
        throwIfAbortedBeforePerform();
        performStarted = true;
        performPromise = curl.perform().then(
            () => {
                closeBody();
                if (netHook) {
                    const conn = buildConnectionInfo(curl, reqStartTime, curlTrace);
                    emitFetchHookQuietly(() => {
                        netHook.onFinished?.({ requestId, success: true, connection: conn, timestamp: ts() });
                    });
                }
            },
            (err: Error) => {
                const fetchErr = redirectError ?? (isCurlTimeoutError(err) ? timeoutError() : err);
                headersDone.reject(fetchErr);
                errorBody(fetchErr);
                if (netHook) {
                    const conn = buildConnectionInfo(curl, reqStartTime, curlTrace);
                    emitFetchHookQuietly(() => {
                        netHook.onFinished?.({ requestId, success: false, errorText: fetchErr instanceof Error ? fetchErr.message : String(fetchErr), connection: conn, timestamp: ts() });
                    });
                }
            }
        ).finally(() => {
            curlRecvPaused = false;
            try {
                removeAbortHandler();
            } finally {
                lease?.release();
            }
        });
    } catch (error) {
        cleanupBeforePerform();
        throw error;
    }

    try {
        const { status, headers: headerPairs } = await headersDone.promise;
        throwIfAborted(request.signal);

        const responseHeaders = headerPairsToHeaders(headerPairs);
        const isRedirect = isFollowedRedirect(status, headerPairs);

        if (request.redirect === 'error' && isRedirect) {
            abortCurl();
            throw new TypeError(`Request redirect mode is "error" but received redirect ${status}`);
        }

        // highWaterMark scaled to available RAM via memory-tier (16 KB – 256 KB).
        // ByteLengthQueuingStrategy counts actual byte sizes of Uint8Array chunks.
        const bodyStream = isNullBodyStatus(status) || request.method === 'HEAD' ? null : new ReadableStream<Uint8Array>({
            start: startBody,
            pull() {
                flushPendingBodyChunks();
                syncCurlBackpressure();
            },
            cancel() {
                bodyCanceled = true;
                if (streamController) streamController._onDequeueCallback = null;
                pendingBodyChunks.length = 0;
                pendingBodySize = 0;
                abortCurl();
            }
        }, new ByteLengthQueuingStrategy({ highWaterMark: streamHighWaterMark }));

        const result = new Response(bodyStream, { status, headers: responseHeaders });
        const finalUrl = readFinalUrl(curl, url.href);
        setResponseMetadata(result, {
            url: finalUrl,
            redirected: didRedirect || finalUrl !== url.href,
            type: 'basic',
        });
        return result;
    } catch (err) {
        abortCurl();
        // drain so perform() settles and we don't leak the handle
        await performPromise.catch(() => {});
        if (request.signal?.aborted) throw abortError(request.signal);
        if (isCurlTimeoutError(err)) throw timeoutError();
        throw err;
    }
}

export async function fetchAsync(input: unknown, init?: RequestInit, initiatorCallFrames?: NetworkCallFrame[]): Promise<Response> {
    if (input instanceof URL) input = input.href;
    const request = new Request(toRequestInput(input), init);
    request.setInitiatorCallFrames(initiatorCallFrames);
    throwIfAborted(request.signal);
    const url = new URL(request.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && !isLocalFetchProtocol(url.protocol)) throw new TypeError(`Unsupported protocol: ${url.protocol}`);
    return performFetch(request, url);
}

export function fetch(input: unknown, init?: RequestInit): Promise<Response> {
    const initiatorCallFrames = (getFetchHook() || getFetchInterceptHook()) ? captureUserNetworkCallFrames() : undefined;
    return fetchAsync(input, init, initiatorCallFrames);
}
