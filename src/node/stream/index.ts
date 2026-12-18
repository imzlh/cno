export * from './mod';
export * as promises from './promises';

import { Stream } from './mod';
import { runPipeline, watchFinished, type CompletionOptions, type StreamCallback } from './lifecycle';
import { describeReceived, withCode } from '../_internal/errors';
import * as stream from './mod';
import * as streamPromises from './promises';
import * as streamWeb from './web';
import * as streamConsumers from './consumers';

declare const __CNO_EMBEDDED__: boolean | undefined;

Object.assign(stream.Readable, {
    fromWeb: streamWeb.readableFromWeb,
    toWeb: streamWeb.readableToWeb,
});
Object.assign(stream.Writable, {
    fromWeb: streamWeb.writableFromWeb,
    toWeb: streamWeb.writableToWeb,
});
// Duplex inherits from Writable, so without this it would pick up
// Writable.toWeb and silently drop the readable side.
Object.assign(stream.Duplex, {
    fromWeb: streamWeb.duplexFromWeb,
    toWeb: streamWeb.duplexToWeb,
});

function assertCallback(callback: unknown): asserts callback is StreamCallback {
    if (typeof callback !== 'function') {
        throw withCode(new TypeError(`The "callback" argument must be of type function. Received ${describeReceived(callback)}`), 'ERR_INVALID_ARG_TYPE');
    }
}

export function pipeline(...args: unknown[]): Stream {
    const callback = args.pop();
    assertCallback(callback);
    return runPipeline(args, callback);
}

export function finished(
    streamInstance: Stream | globalThis.ReadableStream | globalThis.WritableStream,
    options?: CompletionOptions | StreamCallback,
    callback?: StreamCallback
): () => void {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? undefined : options;
    assertCallback(cb);
    return watchFinished(streamInstance, opts, cb);
}

export const web = streamWeb;
export const consumers = streamConsumers;

const publicStream = { ...stream };
delete (publicStream as { default?: unknown }).default;

const streamModule = Object.assign(Stream, publicStream, {
    pipeline,
    finished,
    promises: streamPromises,
    web: streamWeb,
    consumers: streamConsumers,
});

if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = streamModule;
export default streamModule;
