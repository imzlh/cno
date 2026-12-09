import { DOMException, Event, EventTarget, ProgressEvent } from "../events";
import { bytesToArrayBuffer } from "../../utils/bytes";
import { basicAuth } from "../../utils/http";
import { getFetchHook, getFetchInterceptHook, captureUserNetworkCallFrames, getCurlInitHook, invokeNetworkHookQuietly, type InterceptResult, type NetworkCallFrame } from "../../utils/network-hooks";
import { abortCurlQuietly, attachCurlDebugTrace, buildConnectionInfo, CHARSET_RE, type CurlDebugTrace, curlMod, Decoder, getCurlPool, parseHeaders, responseBodyToBytes, serializeBody, toCurlBody, truncateHookPostData, utf8Decoder } from "./helpers";
import { isLocalFetchProtocol, loadLocalProtocol, type LocalProtocolResponse } from "./protocols";

type Uint8Array = globalThis.Uint8Array<ArrayBuffer>;


let _xhrRequestIdCounter = 0;
function newRequestId(): string {
    return `fetch-${++_xhrRequestIdCounter}`;
}

const XHR_UNSENT = 0;
const XHR_OPENED = 1;
const XHR_HEADERS_RECEIVED = 2;
const XHR_LOADING = 3;
const XHR_DONE = 4;

type XMLHttpRequestResponseType = '' | 'arraybuffer' | 'blob' | 'document' | 'json' | 'text';
type XHREventType = 'readystatechange' | 'load' | 'error' | 'abort' | 'loadstart' | 'loadend' | 'progress' | 'timeout';
type XHREventHandler<T extends globalThis.Event = globalThis.Event> = ((this: XMLHttpRequest, ev: T) => unknown) | null;
interface XHRRequest {
    curl: CModuleCURL.CURL | null;
    active: boolean;
    url: string;
    method: string;
    async: boolean;
}
const RESPONSE_TYPES = new Set(['', 'arraybuffer', 'blob', 'document', 'json', 'text']);
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);
const METHOD_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function normalizeMethod(method: string): string {
    const raw = String(method);
    if (!METHOD_RE.test(raw)) throw new DOMException('Invalid HTTP method', 'SyntaxError');
    const normalized = raw.toUpperCase();
    if (FORBIDDEN_METHODS.has(normalized)) throw new DOMException('Forbidden HTTP method', 'SecurityError');
    return normalized;
}

export class XMLHttpRequest extends EventTarget {
    static readonly UNSENT = XHR_UNSENT;
    static readonly OPENED = XHR_OPENED;
    static readonly HEADERS_RECEIVED = XHR_HEADERS_RECEIVED;
    static readonly LOADING = XHR_LOADING;
    static readonly DONE = XHR_DONE;

    readonly UNSENT = XHR_UNSENT;
    readonly OPENED = XHR_OPENED;
    readonly HEADERS_RECEIVED = XHR_HEADERS_RECEIVED;
    readonly LOADING = XHR_LOADING;
    readonly DONE = XHR_DONE;

    readyState: number = XHR_UNSENT;
    status: number = 0;
    statusText: string = '';
    responseURL: string = '';
    timeout: number = 0;
    withCredentials: boolean = false;
    upload: EventTarget = new EventTarget();

    private _url: string = '';
    private _method: string = '';
    private _responseType: XMLHttpRequestResponseType = '';
    private _headers: Array<[string, string]> = [];
    private _responseHeaders: string = '';
    private _responseHeaderMap: Map<string, string> | null = null;
    private _response: unknown = null;
    private _responseText: string = '';
    private _request: XHRRequest | null = null;
    private _async: boolean = true;
    private _user: string | null = null;
    private _password: string | null = null;
    private _overrideMimeType: string | null = null;

    onreadystatechange: XHREventHandler = null;
    onload: XHREventHandler = null;
    onerror: XHREventHandler = null;
    onabort: XHREventHandler = null;
    onloadstart: XHREventHandler<ProgressEvent> = null;
    onloadend: XHREventHandler<ProgressEvent> = null;
    onprogress: XHREventHandler<ProgressEvent> = null;
    ontimeout: XHREventHandler<ProgressEvent> = null;

    private _emit(type: XHREventType): void {
        if (type === 'loadstart' || type === 'loadend' || type === 'progress' || type === 'timeout') {
            const evt = new ProgressEvent(type);
            this[`on${type}`]?.call(this, evt);
            this.dispatchEvent(evt);
            return;
        }
        const evt = new Event(type);
        this[`on${type}`]?.call(this, evt);
        this.dispatchEvent(evt);
    }

    private _setState(state: number): void {
        this.readyState = state;
        this._emit('readystatechange');
    }

    private _resetResponse(): void {
        this._response = null;
        this._responseText = '';
        this._responseHeaders = '';
        this._responseHeaderMap = null;
        this.status = 0;
        this.statusText = '';
        this.responseURL = '';
    }

    get responseType(): XMLHttpRequestResponseType {
        return this._responseType;
    }

    set responseType(value: XMLHttpRequestResponseType) {
        if (this.readyState === XHR_LOADING || this.readyState === XHR_DONE || (this.readyState === XHR_OPENED && this._request?.active)) {
            throw new DOMException('InvalidStateError', 'InvalidStateError');
        }
        const next = String(value);
        if (!RESPONSE_TYPES.has(next)) {
            throw new TypeError(`Invalid XMLHttpRequest responseType: ${next}`);
        }
        this._responseType = next as XMLHttpRequestResponseType;
    }

    open(method: string, url: string, async: boolean = true, user?: string | null, password?: string | null): void {
        const normalizedMethod = normalizeMethod(method);
        const previous = this._request;
        this._request = null;
        if (previous) {
            previous.active = false;
            if (previous.curl) abortCurlQuietly(previous.curl);
            previous.curl = null;
        }
        this._method = normalizedMethod;
        this._url = url;
        this._async = async;
        this._user = user ?? null;
        this._password = password ?? null;
        this._resetResponse();
        this._headers = [];
        this._overrideMimeType = null;
        this._setState(XHR_OPENED);
    }

    setRequestHeader(name: string, value: string): void {
        if (this.readyState !== XHR_OPENED || this._request?.active) throw new DOMException('InvalidStateError', 'InvalidStateError');
        // Reject CRLF/NUL to match fetch() header validation (prevents request smuggling).
        for (const c of [name, value]) {
            for (let i = 0; i < c.length; i++) {
                const code = c.charCodeAt(i);
                if (code === 0x00 || code === 0x0a || code === 0x0d || code > 0xff) {
                    throw new TypeError('Invalid header name or value');
                }
            }
        }
        this._headers.push([name, value]);
    }

    getResponseHeader(name: string): string | null {
        const lower = name.toLowerCase();
        if (this._responseHeaderMap == null) {
            const map = new Map<string, string>();
            for (const line of this._responseHeaders.split(/\r?\n/)) {
                const colon = line.indexOf(':');
                if (colon > 0) map.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
            }
            this._responseHeaderMap = map;
        }
        return this._responseHeaderMap.get(lower) ?? null;
    }

    getAllResponseHeaders(): string {
        return this._responseHeaders;
    }

    overrideMimeType(mime: string): void {
        if (this.readyState === XHR_LOADING || this.readyState === XHR_DONE) {
            throw new DOMException('InvalidStateError', 'InvalidStateError');
        }
        this._overrideMimeType = String(mime);
    }

    private _isActive(request: XHRRequest): boolean {
        return this._request === request && request.active;
    }

    abort(): void {
        const request = this._request;
        this._resetResponse();
        if (request?.active) {
            request.active = false;
            if (request.curl) abortCurlQuietly(request.curl);
            request.curl = null;
            this._setState(XHR_DONE);
            this._emit('abort');
            this._emit('loadend');
        }
        if (this._request === request && this.readyState === XHR_DONE) this.readyState = XHR_UNSENT;
    }

    send(body?: BodyInit | null): void {
        if (this.readyState !== XHR_OPENED || this._request?.active) throw new DOMException('InvalidStateError', 'InvalidStateError');
        const request: XHRRequest = {
            curl: null,
            active: true,
            url: this._url,
            method: this._method,
            async: this._async,
        };
        this._request = request;
        try {
            this._send(request, body);
        } catch (error) {
            request.active = false;
            if (request.curl) abortCurlQuietly(request.curl);
            request.curl = null;
            throw error;
        }
    }

    private _send(request: XHRRequest, body?: BodyInit | null): void {
        this._emit('loadstart');
        if (!this._isActive(request)) return;

        let parsedUrl: URL | null = null;
        try {
            parsedUrl = new URL(request.url);
        } catch {}
        if (parsedUrl && isLocalFetchProtocol(parsedUrl.protocol)) {
            const localPromise = loadLocalProtocol(parsedUrl, request.url);
            localPromise.then((response) => {
                if (!this._isActive(request) || !response) return;
                this._handleLocalResponse(request, response);
            }).catch(() => {
                this._failRequest(request);
            });
            return;
        }

        const curl = new curlMod.CURL(getCurlPool());
        request.curl = curl;
        const netHook = getFetchHook();
        const curlTrace = netHook ? attachCurlDebugTrace(curl) : undefined;
        const interceptHook = getFetchInterceptHook();
        const reqId = (netHook || interceptHook) ? newRequestId() : '';
        const reqCallFrames = netHook ? captureUserNetworkCallFrames() : undefined;
        const hdrs: Record<string, string> = {};
        for (const [k, v] of this._headers) {
            const lk = k.toLowerCase();
            if (lk in hdrs) {
                hdrs[lk] += (lk === 'cookie' ? '; ' : ', ') + v;
            } else {
                hdrs[lk] = v;
            }
        }

        // Basic auth from open() user/password (RFC 7617)
        if (this._user !== null) {
            hdrs['Authorization'] = basicAuth(this._user, this._password);
        }

        curl.setUrl(request.url)
            .setMethod(request.method)
            .setHeaders(hdrs)
            .setFollowRedirects(true)
            .setMaxRedirects(20);
        if (parsedUrl) getCurlInitHook()?.(curl, parsedUrl);
        if (!this._isActive(request)) return;
        const xhrAE = hdrs['accept-encoding'];
        curl.setAcceptEncoding(xhrAE === 'identity' ? 'identity' : undefined);

        if (this.timeout > 0) {
            curl.setTimeout(this.timeout);
            curl.setConnectTimeout(this.timeout);
            curl.setLowSpeedLimit(1, Math.max(1, Math.ceil(this.timeout / 1000)));
        }

        const bodyBytes = (body !== undefined && body !== null) ? serializeBody(body) : null;
        if (!this._isActive(request)) return;
        if (bodyBytes) {
            curl.setBody(toCurlBody(bodyBytes));
        }

        // CDP Fetch interception
        if (interceptHook?.onRequest) {
            interceptHook.onRequest({
                requestId: reqId, url: request.url, method: request.method,
                headers: hdrs, postData: truncateHookPostData(bodyBytes ?? null), resourceType: 'XHR',
            }).then(result => {
                if (!this._isActive(request)) return;
                const action = result?.action;
                if (!this._isActive(request)) return;
                if (action === 'fulfill') {
                    request.curl = null;
                    this._handleInterceptedFulfill(request, result!);
                } else if (action === 'fail') {
                    request.curl = null;
                    this._failRequest(request);
                } else {
                    this._doPerform(request, curl, netHook, reqId, hdrs, bodyBytes, reqCallFrames, curlTrace);
                }
            }).catch(() => {
                if (!this._isActive(request)) return;
                this._doPerform(request, curl, netHook, reqId, hdrs, bodyBytes, reqCallFrames, curlTrace);
            });
        } else {
            this._doPerform(request, curl, netHook, reqId, hdrs, bodyBytes, reqCallFrames, curlTrace);
        }
    }

    private _failRequest(request: XHRRequest): void {
        if (!this._isActive(request)) return;
        request.active = false;
        this._setState(XHR_DONE);
        this._emit('error');
        this._emit('loadend');
    }

    private _doPerform(request: XHRRequest, curl: CModuleCURL.CURL, netHook: ReturnType<typeof getFetchHook>, reqId: string, hdrs: Record<string, string>, bodyBytes: Uint8Array | null, reqCallFrames?: NetworkCallFrame[], curlTrace?: CurlDebugTrace): void {
        const ts = () => Date.now() / 1000;
        const reqStartTime = Date.now() / 1000;

        if (netHook) {
            invokeNetworkHookQuietly(() => {
                netHook.onRequest?.({ requestId: reqId, url: request.url, method: request.method, headers: hdrs, postData: truncateHookPostData(bodyBytes ?? null), callFrames: reqCallFrames, resourceType: 'XHR', timestamp: reqStartTime });
            });
        }
        if (!this._isActive(request)) return;

        const handleDone = (response: CModuleCURL.Response): void => {
            if (!this._isActive(request)) return;
            const conn = buildConnectionInfo(curl, reqStartTime, curlTrace);

            // Parse response headers for netHook
            const resHdrs: Record<string, string> = {};
            parseHeaders(response.headers).forEach(([k, v]) => { resHdrs[k] = v; });

            if (netHook) {
                invokeNetworkHookQuietly(() => {
                    netHook.onResponse?.({
                        requestId: reqId, url: request.url, status: response.status,
                        headers: resHdrs, requestHeaders: hdrs, resourceType: 'XHR', connection: conn, timestamp: ts()
                    });
                    const bytes = responseBodyToBytes(response.body);
                    netHook.onData?.({ requestId: reqId, data: bytes, timestamp: ts() });
                    netHook.onFinished?.({ requestId: reqId, success: true, connection: conn, timestamp: ts() });
                });
            }

            if (this._isActive(request)) this._handleResponse(request, curl, response);
        };
        const handleError = (): void => {
            if (!this._isActive(request)) return;
            if (netHook) {
                invokeNetworkHookQuietly(() => {
                    netHook.onFinished?.({ requestId: reqId, success: false, errorText: 'network error', timestamp: ts() });
                });
            }
            this._failRequest(request);
        };

        if (request.async) {
            curl.perform().then(handleDone).catch(handleError).finally(() => {
                request.curl = null;
            });
        } else {
            try {
                handleDone(curl.performSync());
            } catch {
                handleError();
            } finally {
                request.curl = null;
            }
        }
    }

    private _handleInterceptedFulfill(request: XHRRequest, result: Extract<InterceptResult, { action: 'fulfill' }>): void {
        const hdrs: string[] = [];
        const responseHeaders = result.responseHeaders;
        for (const [k, v] of responseHeaders) hdrs.push(`${k}: ${v}`);
        const contentType = responseHeaders.find(([k]) => k.toLowerCase() === 'content-type')?.[1];
        const responseCode = result.responseCode;
        const responseBody = result.body;
        if (!this._isActive(request)) return;
        this._responseHeaders = hdrs.join('\r\n');
        this._responseHeaderMap = null;
        this.status = responseCode;
        this.statusText = '';
        this.responseURL = request.url;
        const bytes: Uint8Array = new globalThis.Uint8Array(responseBody.byteLength);
        bytes.set(responseBody);
        if (!this._isActive(request)) return;
        this._setState(XHR_HEADERS_RECEIVED);
        if (!this._isActive(request)) return;
        this._applyBody(bytes, contentType);
        this._finishResponse(request);
    }

    private _handleLocalResponse(request: XHRRequest, response: LocalProtocolResponse): void {
        const hdrs: string[] = [];
        for (const [k, v] of response.headers) hdrs.push(`${k}: ${v}`);
        this.status = response.status;
        this.statusText = '';
        this.responseURL = response.url;
        this._responseHeaders = hdrs.join('\r\n');
        this._responseHeaderMap = null;
        this._setState(XHR_HEADERS_RECEIVED);
        if (!this._isActive(request)) return;
        this._applyBody(response.body, response.headers.get('content-type') ?? undefined);
        this._finishResponse(request);
    }

    private _handleResponse(request: XHRRequest, curl: CModuleCURL.CURL, response: CModuleCURL.Response): void {
        this.status = response.status;
        this.statusText = '';
        this._responseHeaders = response.headers;
        this._responseHeaderMap = null;
        try {
            const responseURL = curl.getInfo(curlMod.CURLINFO_EFFECTIVE_URL);
            this.responseURL = typeof responseURL === 'string' && responseURL.length > 0 ? responseURL : request.url;
        } catch {
            this.responseURL = request.url;
        }

        this._setState(XHR_HEADERS_RECEIVED);
        if (!this._isActive(request)) return;

        const bytes = responseBodyToBytes(response.body);
        this._applyBody(bytes, this.getResponseHeader('content-type') ?? undefined);

        this._finishResponse(request);
    }

    private _finishResponse(request: XHRRequest): void {
        this._setState(XHR_LOADING);
        if (!this._isActive(request)) return;
        this._emit('progress');
        if (!this._isActive(request)) return;
        request.active = false;
        this._setState(XHR_DONE);
        if (this._request !== request || this.readyState !== XHR_DONE) return;
        this._emit('load');
        this._emit('loadend');
    }

    private _applyBody(bytes: Uint8Array, contentType?: string): void {
        const effectiveContentType = this._overrideMimeType ?? contentType;
        switch (this._responseType) {
            case '':
            case 'text':
            default: {
                const m = effectiveContentType ? CHARSET_RE.exec(effectiveContentType) : null;
                this._responseText = new Decoder(m?.[1]).decode(bytes);
                this._response = this._responseText;
                break;
            }
            case 'json':
                try {
                    this._response = JSON.parse(utf8Decoder.decode(bytes));
                } catch {
                    this._response = null;
                }
                break;
            case 'arraybuffer':
                this._response = bytesToArrayBuffer(bytes);
                break;
            case 'blob':
                this._response = new Blob([bytes], effectiveContentType ? { type: effectiveContentType.split(';', 1)[0].trim() } : undefined);
                break;
        }
    }

    get response(): unknown { return this._response; }
    get responseText(): string {
        if (this._responseType !== '' && this._responseType !== 'text') {
            throw new DOMException('InvalidStateError', 'InvalidStateError');
        }
        return this._responseText;
    }
}
