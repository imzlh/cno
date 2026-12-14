import { Duplex, PassThrough, Readable, type Stream } from './mod';
import { kPipeError } from './base';
import { asError, createDestroyedError, deferTick, isReadableLike, isWritableLike } from './_shared';
import type { ReadableBase, Writable } from './types';
import { createAbortError, describeReceived, withCode } from '../_internal/errors';
import { addAbortListener } from '../events';

export type PipelineOptions = { signal?: AbortSignal; end?: boolean };
export type CompletionOptions = { readable?: boolean; writable?: boolean; error?: boolean; signal?: AbortSignal };
export type StreamCallback = (error?: Error | null, value?: unknown) => void;

function isNodeStreamLike(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    return '_readableState' in value
        || '_writableState' in value
        || (typeof Reflect.get(value, 'write') === 'function' && typeof Reflect.get(value, 'on') === 'function')
        || (typeof Reflect.get(value, 'pipe') === 'function' && typeof Reflect.get(value, 'on') === 'function');
}

function isWebStreamLike(value: unknown): boolean {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
    if (isNodeStreamLike(value)) return false;
    return (typeof Reflect.get(value, 'pipeThrough') === 'function'
            && typeof Reflect.get(value, 'getReader') === 'function'
            && typeof Reflect.get(value, 'cancel') === 'function')
        || (typeof Reflect.get(value, 'getWriter') === 'function'
            && typeof Reflect.get(value, 'abort') === 'function')
        || (typeof Reflect.get(value, 'readable') === 'object'
            && typeof Reflect.get(value, 'writable') === 'object');
}

function isDuplexPair(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const readable = Reflect.get(value, 'readable');
    const writable = Reflect.get(value, 'writable');
    return (typeof readable === 'object' && readable !== null)
        || (typeof writable === 'object' && writable !== null);
}

export function isPipelineOptions(value: unknown): value is PipelineOptions {
    return typeof value === 'object'
        && value !== null
        && !isNodeStreamLike(value)
        && !isIterableLike(value)
        && !isWebStreamLike(value)
        && !isDuplexPair(value);
}

function isIterableLike(value: unknown): value is AsyncIterable<unknown> | Iterable<unknown> {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
    return typeof Reflect.get(value, Symbol.asyncIterator) === 'function'
        || typeof Reflect.get(value, Symbol.iterator) === 'function';
}

function prematureCloseError(): Error {
    return Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
}

function ignoreLateError(): void {}

function watchCompletion(stream: Stream, options: CompletionOptions, done: (error?: Error) => void): () => boolean {
    const reader = isReadableLike(stream) ? stream : undefined;
    const writer = isWritableLike(stream) ? stream : undefined;
    const reading = reader && options.readable !== false;
    const writing = writer && options.writable !== false;
    const state = writer?._writableState ?? reader?._readableState;
    const waitForClose = state?.autoDestroy && state.emitClose
        && (reading || !reader || reader.readableEnded)
        && (writing || !writer || writer._writableState.writable === false);
    let readDone = !reading || reader.readableEnded || reader._readableState.endEmitted;
    let writeDone = !writing || writer.writableFinished || writer._writableState.finished;
    let watching = true;

    const cleanup = () => {
        if (!watching) return false;
        watching = false;
        if (reading) stream.removeListener('end', onEnd);
        if (writing) stream.removeListener('finish', onFinish);
        stream.removeListener('close', onClose);
        state?.silentCloseListeners?.delete(onClose);
        if (options.error !== false) stream.removeListener('error', complete);
        return true;
    };
    function complete(error?: Error) {
        if (cleanup()) done(error);
    }
    function onEnd() {
        readDone = true;
        if (writeDone && !waitForClose) complete();
    }
    function onFinish() {
        writeDone = true;
        if (readDone && !waitForClose) complete();
    }
    function onClose() {
        complete(stream.errored ?? (readDone && writeDone ? undefined : prematureCloseError()));
    }

    if (reading) stream.on('end', onEnd);
    if (writing) stream.on('finish', onFinish);
    stream.on('close', onClose);
    if (state && !state.emitClose && !state.closed) (state.silentCloseListeners ??= new Set()).add(onClose);
    if (options.error !== false) stream.on('error', complete);

    if (stream.closed || (options.error !== false && (reader?._readableState.errorEmitted || writer?._writableState.errorEmitted))) {
        deferTick(onClose);
    } else if ((reading || writing) && readDone && writeDone && !waitForClose) {
        deferTick(complete);
    }
    return cleanup;
}

function validateSignal(signal: AbortSignal | undefined): void {
    if (signal === undefined) return;
    if (typeof signal !== 'object' || signal === null || !('aborted' in signal)
        || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
        throw withCode(new TypeError(`The "options.signal" property must be an instance of AbortSignal. Received ${describeReceived(signal)}`), 'ERR_INVALID_ARG_TYPE');
    }
}

export function runPipeline(streams: unknown[], callback: StreamCallback, options?: PipelineOptions): Stream {
    const args: unknown[] = streams.length === 1 && Array.isArray(streams[0]) ? streams[0] : streams;
    if (args.length < 2) {
        throw withCode(new TypeError('The "streams" argument must be specified'), 'ERR_MISSING_ARGS');
    }
    const { signal: outerSignal, end } = options ?? {};
    validateSignal(outerSignal);

    const resolved: Stream[] = [];
    const pipes: { source: ReadableBase; destination: Writable; stopReading?: () => boolean }[] = [];
    const cleanup: (() => void)[] = [];
    const inputs = new Map<Stream, Error | undefined>();
    let controller: AbortController | undefined;
    let failure: Error | undefined;
    let result: unknown;
    let pending = 1;

    const recordError = (error: Error, origin?: Stream) => {
        if (origin && inputs.has(origin) && isReadableLike(origin)) {
            const cancellation = inputs.get(origin) ?? origin._readableState.iteratorCancellation;
            if (cancellation === error) return;
        }
        if (failure) {
            if (failure.name === 'AbortError' || (failure as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE') failure = error;
            return;
        }
        failure = error;
        controller?.abort();
        for (const stream of resolved) {
            if (stream !== openDestination && !stream.destroyed) stream.destroy(error);
        }
        for (const { source, stopReading } of pipes) {
            if (source._readableState.readingMore && stopReading?.()) complete();
        }
    };
    function complete(error?: Error, origin?: Stream) {
        if (error) recordError(error, origin);
        if (--pending) return;
        for (const dispose of cleanup) dispose();
        if (!failure) controller?.abort();
        const finalError = failure;
        deferTick(() => callback(finalError, result));
    }
    const watch = (stream: Stream, options: CompletionOptions) => {
        pending++;
        return watchCompletion(stream, options, error => complete(error, stream));
    };
    const releaseInput = (last: number) => {
        if (failure) return;
        for (let index = last; index >= 0; index--) {
            const stream = resolved[index];
            if (!isReadableLike(stream) || stream.destroyed || stream.readableEnded) continue;
            const error = createDestroyedError('pipe');
            inputs.set(stream, error);
            stream.destroy(error);
        }
    };

    const connect = (stream: Stream) => {
        const source = resolved[resolved.length - 1];
        if (source) {
            if (stream.destroyed || stream.closed) {
                throw withCode(new Error('Cannot pipe to a destroyed stream'), 'ERR_STREAM_UNABLE_TO_PIPE');
            }
            if (!isReadableLike(source) || !isWritableLike(stream)) {
                throw withCode(new TypeError('Expected a readable source and a writable destination'), 'ERR_INVALID_ARG_TYPE');
            }
            pipes.push({ source, destination: stream });
        }
        resolved.push(stream);
    };

    for (const [index, arg] of args.entries()) {
        if (typeof arg !== 'function') {
            if (isReadableLike(arg) || isWritableLike(arg)) connect(arg);
            else if (index === 0 && isIterableLike(arg)) connect(Readable.from(arg));
            else connect(Duplex.from(arg));
            continue;
        }

        const { signal } = controller ??= new AbortController();
        const inputIndex = resolved.length - 1;
        const prev = resolved[inputIndex];
        const returned: unknown = prev ? arg(prev, { signal }) : arg({ signal });
        const last = index === args.length - 1;
        if (isReadableLike(returned) || isWritableLike(returned)) {
            connect(returned);
        } else if (isIterableLike(returned)) {
            if (prev) inputs.set(prev, undefined);
            const tracked = (async function* () {
                try {
                    yield* returned;
                } catch (err) {
                    recordError(asError(err));
                    throw err;
                } finally {
                    releaseInput(inputIndex);
                }
            })();
            resolved.push(Readable.from(tracked));
            if (last) connect(new PassThrough({ objectMode: true }));
        } else {
            const then = last && returned !== null && returned !== undefined
                ? Reflect.get(Object(returned), 'then')
                : undefined;
            if (typeof then !== 'function') {
                const name = !prev ? 'source' : last ? 'destination' : `transform[${index - 1}]`;
                const expected = !prev ? 'Iterable, AsyncIterable or Stream' : last ? 'AsyncIterable or Promise' : 'AsyncIterable';
                throw withCode(new TypeError(`Expected ${expected} to be returned from the "${name}" function but got ${describeReceived(returned)}.`), 'ERR_INVALID_RETURN_VALUE');
            }
            inputs.set(prev, undefined);
            const destination = new PassThrough({ objectMode: true });
            resolved.push(destination);
            pending++;
            new Promise((resolve, reject) => then.call(returned, resolve, reject)).then(value => {
                result = value;
                if (value != null) destination.write(value);
                if (end !== false) destination.end();
                releaseInput(inputIndex);
                complete();
            }, complete);
        }
    }

    const output = resolved[resolved.length - 1];
    const functionTail = typeof args[args.length - 1] === 'function';
    const openDestination = end === false && !functionTail ? output : undefined;

    for (const stream of resolved) {
        const onError = (error: Error) => recordError(error, stream);
        stream.on('error', onError);
        cleanup.push(() => {
            stream.removeListener('error', onError);
            if ((stream !== output || !isReadableLike(stream) || failure) && !stream.listenerCount('error', ignoreLateError)) {
                stream.on('error', ignoreLateError);
            }
        });
    }

    for (const pipe of pipes) {
        const { source, destination } = pipe;
        const onClose = () => {
            if (!source.readableEnded && !failure) recordError(destination.errored ?? prematureCloseError(), destination);
        };
        destination.on('close', onClose);
        pipe.stopReading = watch(source, { writable: false });
        if (destination !== openDestination) watch(destination, { readable: false });
        source.pipe(destination, { end: destination !== openDestination, [kPipeError]: recordError });
        cleanup.push(() => {
            destination.removeListener('close', onClose);
            if (failure) source.unpipe(destination);
        });
    }

    if (outerSignal) {
        const onAbort = () => recordError(createAbortError(outerSignal.reason));
        if (outerSignal.aborted) onAbort();
        else cleanup.push(addAbortListener(outerSignal, onAbort).remove);
    }
    if (options && functionTail && isReadableLike(output)) output.resume();
    complete();
    return output;
}

export function watchFinished(
    stream: Stream | globalThis.ReadableStream | globalThis.WritableStream,
    options: CompletionOptions = {},
    callback: StreamCallback,
): () => void {
    const { signal } = options;
    validateSignal(signal);

    let active = true;
    let unsubscribe: (() => void) | undefined;
    let removeAbort: (() => void) | undefined;
    const cleanup = () => {
        active = false;
        unsubscribe?.();
        removeAbort?.();
    };
    const done = (error?: Error) => {
        if (!active) return;
        cleanup();
        if (error === undefined) callback.call(stream);
        else callback.call(stream, error);
    };
    const onAbort = () => done(createAbortError(signal?.reason));
    if (signal?.aborted) {
        deferTick(onAbort);
        return cleanup;
    }
    if (isReadableLike(stream) || isWritableLike(stream)) {
        unsubscribe = watchCompletion(stream, options, done);
    } else if (stream instanceof globalThis.ReadableStream || stream instanceof globalThis.WritableStream) {
        const controller = Reflect.get(stream, '_controller');
        if (!controller || typeof Reflect.get(controller, '_addClosedCallback') !== 'function') {
            throw withCode(new TypeError('The "stream" argument must be a stream'), 'ERR_INVALID_ARG_TYPE');
        }
        const onClosed = (error?: Error) => deferTick(() => done(error));
        unsubscribe = controller._addClosedCallback(onClosed, onClosed);
    } else {
        throw withCode(new TypeError('The "stream" argument must be a stream'), 'ERR_INVALID_ARG_TYPE');
    }
    if (signal) removeAbort = addAbortListener(signal, onAbort).remove;
    return cleanup;
}
