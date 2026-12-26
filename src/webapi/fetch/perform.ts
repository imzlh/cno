import { Headers } from "../headers";
import pkg from "../../../package.json";
import { getFetchHook, getUserAgentOverride, getExtraHTTPHeaders, getFetchInterceptHook, captureUserNetworkCallFrames, getCurlInitHook, invokeNetworkHookQuietly, type NetworkCallFrame, type InterceptResult } from "../../utils/network-hooks";
import { acquireHttpClientPool, clientProxy, type HttpClient, type HttpClientLease } from "./http-client";
import { systemCaBundle } from '../../utils/ca-certs';
import { getRequestClient, getRequestUploadStream, normalizeRequestMethod, Request } from "./request";
import { Response, setResponseMetadata } from "./response";
import { abortCurlQuietly, abortError, attachCurlDebugTrace, buildConnectionInfo, compressionAcceptEncoding, curlMod, engine, getCurlPool, headerPairsToHeaders, isCurlTimeoutError, isNullBodyStatus, markRequestBodyUsed, maxPendingBodyBytes, parseHeaders, prepareRequestBody, streamHighWaterMark, throwIfAborted, timeoutError, toCurlBody, truncateHookPostData } from "./helpers";
import { isLocalFetchProtocol, loadLocalProtocol } from "./protocols";
import { assertWorkerPermission } from '../../deno/worker-permissions';

type Uint8Array = globalThis.Uint8Array<ArrayBuffer>;
type FetchStreamController = ReadableStreamDefaultController<Uint8Array> & {
    _backpressured?: boolean;
    _onEnqueueCallback?: (() => void) | null;
    _onDequeueCallback?: (() => void) | null;
};
type BodyTerminal = { type: 'close' } | { type: 'error'; error: unknown };

const { version } = pkg as { version: string };

let _fetchIdCounter = 0;
function newRequestId(): string { return `fetch-${++_fetchIdCounter}`; }

function isFollowedRedirect(status: number, headerPairs: Array<[string, string]>): boolean {
    if (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308) return false;
    return headerPairs.some(([name, value]) => name === 'location' && value.length > 0);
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
        const value = curl.getInfo(curlMod.CURLINFO_EFFECTIVE_URL);
        return typeof value === 'string' && value.length > 0 ? value : fallback;
    } catch {
        return fallback;
    }
}

function applyClientToCurl(curl: CModuleCURL.CURL, client: HttpClient): void {
    const opts = client.options;
    curl.setHTTPVersion(opts.http2 === false ? '1.1' : '2TLS');
    const proxy = client[clientProxy];
    if (proxy !== undefined) {
        // Empty strings disable libcurl's independent environment lookup. Null restores it.
        curl.setOpt(curlMod.CURLOPT_NOPROXY, proxy?.noProxy ?? '');
        curl.setOpt(curlMod.CURLOPT_PROXYUSERNAME, proxy?.user ?? null);
        curl.setOpt(curlMod.CURLOPT_PROXYPASSWORD, proxy?.pass ?? null);
        if (proxy) curl.setProxy(proxy.url, proxy.type);
        else curl.setOpt(curlMod.CURLOPT_PROXY, '');
    }
    if (opts.poolMaxIdlePerHost === 0) curl.setOpt(curlMod.CURLOPT_FORBID_REUSE, 1);

    if (opts.caCerts?.length) {
        const option = curlMod.CURLOPT_CAINFO_BLOB;
        if (typeof option !== 'number') throw new Error('custom CA certificates require libcurl with CAINFO_BLOB support');
        const bundle = engine.encodeString(systemCaBundle(opts.caCerts)!);
        curl.setOpt(option, bundle);
        if (proxy?.type === 'https') curl.setOpt(curlMod.CURLOPT_PROXY_CAINFO_BLOB, bundle);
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

function prepareUpload(curl: CModuleCURL.CURL, stream: ReadableStream<Uint8Array>, fail: (error: unknown) => void) {
    const reader = stream.getReader();
    let chunk: Uint8Array | null | undefined;
    let pulling = true;
    let stopped = false;
    const stop = (reason?: unknown) => {
        if (stopped) return;
        stopped = true;
        if (chunk !== null) void reader.cancel(reason).catch(() => {});
        reader.releaseLock();
        chunk = null;
    };
    const pull = async () => {
        try {
            while (!stopped) {
                const { done, value } = await reader.read();
                if (stopped) return;
                if (done) chunk = null;
                else {
                    if (!(value instanceof Uint8Array)) throw new TypeError('Request body stream chunks must be Uint8Array values');
                    if (!value.length) continue;
                    chunk = value;
                }
                pulling = false;
                curl.resumeSend();
                if (done) stop();
                return;
            }
        } catch (error) {
            if (stopped) return;
            stop(error);
            fail(error);
        }
    };
    const start = () => {
        curl.setUploadStream(capacity => {
            if (chunk === undefined && !pulling) {
                pulling = true;
                queueMicrotask(pull);
            }
            if (chunk == null) return chunk;
            const result = chunk.length > capacity ? chunk.subarray(0, capacity) : chunk;
            chunk = chunk.length > capacity ? chunk.subarray(capacity) : undefined;
            return result;
        });
        queueMicrotask(pull);
    };
    return { start, stop };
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
        if (url.protocol === 'file:') assertWorkerPermission('read');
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

    assertWorkerPermission('net');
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
    const uploadStream = getRequestUploadStream(request);
    let body: globalThis.Uint8Array | null = uploadStream ? null : await prepareRequestBody(request);
    let requestMethod = request.method;
    if (uploadStream) request[markRequestBodyUsed]();
    throwIfAborted(request.signal);

    const curl = new curlMod.CURL(lease?.pool ?? getCurlPool());

    // A Deno.HttpClient is applied to curl rather than reimplementing HTTP on a raw socket.
    const configureRequestNetwork = (target: URL) => {
        getCurlInitHook()?.(curl, target);
        if (client) applyClientToCurl(curl, client);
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
    let reqStartTime = 0;
    let networkAnnounced = false;
    let networkFinished = false;
    const finishNetworkRequest = (success: boolean, error?: unknown): void => {
        if (!netHook || !networkAnnounced || networkFinished) return;
        networkFinished = true;
        const conn = buildConnectionInfo(curl, reqStartTime, curlTrace);
        invokeNetworkHookQuietly(() => {
            netHook.onFinished?.({
                requestId,
                success,
                ...(success ? {} : { errorText: error instanceof Error ? error.message : String(error) }),
                connection: conn,
                timestamp: ts(),
            });
        });
    };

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
    if (uploadStream && !finalHeaders.has('expect')) objHeaders.expect = '';
    curl.setUrl(url.href).setHeaders(objHeaders);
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

    const headersDone = Promise.withResolvers<{ status: number; headers: Array<[string, string]> }>();
    let upload = uploadStream ? prepareUpload(curl, uploadStream, error => {
        headersDone.reject(error);
        errorBody(error);
        abortCurl();
    }) : undefined;
    let performStarted = false;
    let cancelInterception: ((reason: unknown) => void) | null = null;
    let abortHandler: (() => void) | null = null;
    if (request.signal) {
        abortHandler = () => {
            const err = abortError(request.signal);
            upload?.stop(err);
            const cancel = cancelInterception;
            if (cancel) {
                cancel(err);
            }
            if (performStarted) {
                headersDone.reject(err);
                errorBody(err);
            } else if (!cancel) {
                removeAbortHandler();
            }
            finishNetworkRequest(false, err);
            abortCurl();
        };
        if (request.signal.aborted) {
            upload?.stop(abortError(request.signal));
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
    const cleanupBeforePerform = (reason?: unknown) => {
        cancelInterception = null;
        upload?.stop(reason);
        removeAbortHandler();
        pendingBodyChunks.length = 0;
        pendingBodySize = 0;
        finishNetworkRequest(false, reason);
        abortCurl();
    };
    const throwIfAbortedBeforePerform = () => {
        if (!request.signal?.aborted) return;
        const error = abortError(request.signal);
        cancelInterception?.(error);
        cleanupBeforePerform(error);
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
                if (upload) {
                    if (status !== 303) throw new TypeError('Cannot replay a streaming request body after a redirect');
                    queueMicrotask(upload.stop);
                    upload = undefined;
                }
                if (status === 303 && requestMethod !== 'GET' && requestMethod !== 'HEAD') {
                    curl.setOpt(curlMod.CURLOPT_CUSTOMREQUEST, null);
                    requestMethod = 'GET';
                }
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
            invokeNetworkHookQuietly(() => {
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
            invokeNetworkHookQuietly(() => {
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
            cleanupBeforePerform(error);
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
                const error = new TypeError(`Request blocked: ${result.reason}`);
                cleanupBeforePerform(error);
                throw error;
            }
            // action === 'continue': apply modifications to the already-configured curl handle
            try {
                if (result.url) {
                    curl.setUrl(result.url);
                    configureRequestNetwork(new URL(result.url, url));
                }
                if (result.method) requestMethod = normalizeRequestMethod(result.method);
                if (result.headers) curl.setHeaders(result.headers);
                const discardBody = requestMethod === 'GET' || requestMethod === 'HEAD';
                if (discardBody || result.postData) {
                    body = discardBody ? null : result.postData!;
                    upload?.stop();
                    upload = undefined;
                }
            } catch (error) {
                cleanupBeforePerform(error);
                throw error;
            }
        }
    }

    throwIfAbortedBeforePerform();
    cancelInterception = null;
    reqStartTime = Date.now() / 1000;  // absolute start for timing delta calc
    if (netHook) {
        networkAnnounced = true;
        invokeNetworkHookQuietly(() => {
            netHook.onRequest?.({
                requestId, url: url.href, method: requestMethod,
                headers: objHeaders, postData: truncateHookPostData(body ?? null), callFrames: reqCallFrames, resourceType: 'Fetch', timestamp: reqStartTime
            });
        });
    }

    // perform() runs in background; we await headers independently
    let performPromise: Promise<unknown>;
    try {
        throwIfAbortedBeforePerform();
        curl.setMethod(requestMethod);
        if (upload) upload.start();
        else if (body?.length) curl.setBody(toCurlBody(body));
        else if (body || requestMethod === 'POST' || requestMethod === 'PUT') curl.setBody('');
        if (followingRedirects && requestMethod !== 'POST' && (body || requestMethod === 'PUT')) {
            curl.setOpt(curlMod.CURLOPT_POSTREDIR, curlMod.CURL_REDIR_POST_301 | curlMod.CURL_REDIR_POST_302);
        }
        performStarted = true;
        performPromise = curl.perform().then(
            () => {
                closeBody();
                finishNetworkRequest(true);
            },
            (err: Error) => {
                const fetchErr = redirectError ?? (isCurlTimeoutError(err) ? timeoutError() : err);
                upload?.stop(fetchErr);
                headersDone.reject(fetchErr);
                errorBody(fetchErr);
                finishNetworkRequest(false, fetchErr);
            }
        ).finally(() => {
            curlRecvPaused = false;
            try {
                upload?.stop();
                removeAbortHandler();
            } finally {
                lease?.release();
            }
        });
    } catch (error) {
        cleanupBeforePerform(error);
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
        const bodyStream = isNullBodyStatus(status) || requestMethod === 'HEAD' ? null : new ReadableStream<Uint8Array>({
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
    const request = new Request(
        input instanceof Request || typeof input === 'string' ? input : String(input),
        init,
    );
    request.setInitiatorCallFrames(initiatorCallFrames);
    try {
        throwIfAborted(request.signal);
        const url = new URL(request.url);
        if (url.protocol !== 'http:' && url.protocol !== 'https:' && !isLocalFetchProtocol(url.protocol)) throw new TypeError(`Unsupported protocol: ${url.protocol}`);
        return await performFetch(request, url);
    } catch (error) {
        try {
            const body = request.body;
            if (body && !body.locked) void body.cancel(error).catch(() => {});
        } catch {}
        throw error;
    }
}

export function fetch(input: unknown, init?: RequestInit): Promise<Response> {
    const initiatorCallFrames = (getFetchHook() || getFetchInterceptHook()) ? captureUserNetworkCallFrames() : undefined;
    return fetchAsync(input, init, initiatorCallFrames);
}
