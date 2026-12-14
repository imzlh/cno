/**
 * node:stream Readable.
 *
 * The readable-state machinery itself lives in ./_shared because Duplex drives
 * the same helpers; this file is the Readable constructor, its prototype, and
 * Readable.from.
 */

import { Stream } from './base';
import { AbortError } from '../_internal/errors';
import {
    createReadableState,
    flowReadable,
    onReadableListenerAdded,
    resumeReadable,
    setReadableEncoding,
    asError,
    createNullWriteError,
    defaultHighWaterMark,
    emitReadableEndIfNeeded,
    flattenPrototype,
    isAsyncIterable,
    isConstructCallTarget,
    isIterable,
    isThenable,
    isWritableLike,
    pushReadableChunk,
    readReadableData,
    runStreamDestroy,
    unpipeDestinations,
    unshiftReadableChunk,
} from './_shared';
import type {
    Readable as ReadableShape,
    ReadableBase,
    ReadableConstructor,
    ReadableOptions,
    ReadableWrappedSource,
    StreamListener,
    Writable,
} from './types';

function cancelIterator(stream: ReadableBase): void {
    const error = new AbortError();
    stream._readableState.iteratorCancellation = error;
    stream.destroy(error);
}

export interface Readable extends ReadableShape {}

export const Readable: ReadableConstructor = function Readable(this: Readable | undefined, options?: ReadableOptions) {
    const target: Readable = isConstructCallTarget(this, Readable.prototype)
        ? this
        : Object.create(Readable.prototype);
    Stream.call(target);
    target.readable = true;
    target.readableEnded = false;
    target.readableObjectMode = options?.objectMode ?? false;
    target.readableHighWaterMark = options?.highWaterMark ?? defaultHighWaterMark(target.readableObjectMode);
    target.readableLength = 0;
    target.readableEncoding = options?.encoding ?? null;
    target.readableAborted = false;
    target.readableDidRead = false;
    target._readableState = createReadableState(options, target.readableObjectMode, target.readableHighWaterMark);

    if (options?.read) {
        target._read = options.read;
    }
    if (options?.destroy) {
        target._destroy = options.destroy;
    }
    return target;
} as ReadableConstructor;

Object.setPrototypeOf(Readable, Stream);
Readable.prototype = Object.create(Stream.prototype);

Readable.prototype.on = function on(this: Readable, event: string | symbol, fn: StreamListener): Readable {
    Stream.prototype.on.call(this, event, fn);
    onReadableListenerAdded(this, event);
    return this;
};

Readable.prototype.once = function once(this: Readable, event: string | symbol, fn: StreamListener): Readable {
    Stream.prototype.once.call(this, event, fn);
    onReadableListenerAdded(this, event);
    return this;
};

Readable.prototype.removeListener = function removeListener(this: Readable, event: string | symbol, fn: StreamListener): Readable {
    Stream.prototype.removeListener.call(this, event, fn);
    if (event === 'readable' && this.listenerCount('readable') === 0) {
        this._readableState.readableListening = false;
    }
    return this;
};

Readable.prototype.off = Readable.prototype.removeListener;

Readable.prototype.removeAllListeners = function removeAllListeners(this: Readable, event?: string | symbol): Readable {
    Stream.prototype.removeAllListeners.call(this, event);
    if (event === undefined || event === 'readable') {
        this._readableState.readableListening = false;
    }
    return this;
};

Readable.prototype._emitReadableEndIfNeeded = emitReadableEndIfNeeded;

Readable.from = function from(iterable: Iterable<unknown> | AsyncIterable<unknown>, options?: ReadableOptions): Readable {
    if (typeof iterable === 'string' || Buffer.isBuffer(iterable)) {
        const readable = new Readable({ objectMode: true, ...options });
        let ended = false;
        readable._read = () => {
            if (ended) return;
            ended = true;
            readable.push(iterable);
            readable.push(null);
        };
        return readable;
    }

    const asyncSource = isAsyncIterable(iterable) ? iterable[Symbol.asyncIterator]() : undefined;
    const syncSource = !asyncSource && isIterable(iterable) ? iterable[Symbol.iterator]() : undefined;
    const iterator = asyncSource ?? syncSource;
    if (!iterator || typeof iterator.next !== 'function') {
        throw new TypeError('The "iterable" argument must be an instance of Iterable');
    }

    const readable = new Readable({ objectMode: true, highWaterMark: 1, ...options });
    const state = readable._readableState;
    const originalDestroy = readable._destroy;
    const closeIterator = async (error: Error | null) => {
        if (error && typeof iterator.throw === 'function') {
            const result = await iterator.throw(error);
            await result.value;
            if (result.done) return;
        }
        if (typeof iterator.return === 'function') {
            const result = await iterator.return();
            await result.value;
        }
    };

    readable._destroy = function destroyFromIterator(error, callback) {
        let called = false;
        const finish = (destroyError?: Error | null) => {
            if (called) return;
            called = true;
            const originalError = destroyError ?? error ?? null;
            void closeIterator(originalError).then(
                () => callback(originalError),
                cleanupError => {
                    const error = asError(cleanupError);
                    if (!originalError || originalError === cleanupError) {
                        callback(error);
                        return;
                    }
                    callback(Object.assign(new AggregateError([error, originalError], error.message), { code: (error as Error & { code?: string }).code }));
                },
            );
        };
        if (typeof originalDestroy === 'function') {
            try {
                originalDestroy.call(this, error, finish);
            } catch (thrown) {
                finish(asError(thrown));
            }
        } else {
            finish(error);
        }
    };

    readable._read = async () => {
        if (state.readingMore) return;
        state.readingMore = true;
        try {
            while (!readable.destroyed) {
                const result = asyncSource ? await asyncSource.next() : syncSource!.next();
                if (result.done) {
                    readable.push(null);
                    return;
                }
                let value = result.value;
                if (syncSource && isThenable(value)) value = await value;
                if (readable.destroyed) return;
                if (value === null) throw createNullWriteError();
                if (!readable.push(value)) return;
            }
        } catch (error) {
            if (!readable.destroyed) readable.destroy(asError(error));
        } finally {
            state.readingMore = false;
        }
    };

    return readable;
};

Readable.prototype.read = function read(this: Readable, n?: number): unknown {
    return readReadableData(this, n);
};

Readable.prototype.setEncoding = function setEncoding(this: Readable, enc: BufferEncoding): Readable {
    return setReadableEncoding(this, enc);
};

Readable.prototype.pause = function pause(this: Readable): Readable {
    const state = this._readableState;
    if (state.flowing !== false) {
        state.flowing = false;
        this.emit('pause');
    }
    return this;
};

Readable.prototype.resume = function resume(this: Readable): Readable {
    return resumeReadable(this, () => this._readAndResolve());
};

Readable.prototype._readAndResolve = function _readAndResolve(this: Readable): void {
    flowReadable(this);
};

Readable.prototype.isPaused = function isPaused(this: Readable): boolean {
    return this._readableState.flowing === false;
};

/* Mirror of _readableState.flowing rather than a field: it was assigned null at
 * init and never updated, so anything branching on the documented
 * null -> false -> true state machine saw null forever. */
Object.defineProperty(Readable.prototype, 'readableFlowing', {
    get(this: Readable): boolean | null { return this._readableState.flowing; },
    set(this: Readable, v: boolean | null) { this._readableState.flowing = v; },
    enumerable: true,
    configurable: true,
});

Readable.prototype.unpipe = function unpipe(this: Readable, destination?: Writable): Readable {
    unpipeDestinations(this, destination);
    return this;
};

Readable.prototype.unshift = function unshift(this: Readable, chunk: unknown, encoding?: BufferEncoding): boolean {
    return unshiftReadableChunk(this, chunk, encoding);
};

Readable.prototype.wrap = function wrap(this: Readable, stream: ReadableWrappedSource): Readable {
    if (stream && typeof stream.on === 'function') {
        stream.on('data', (chunk: unknown) => {
            if (!this.push(chunk)) {
                stream.pause?.();
            }
        });
        stream.on('end', () => { this.push(null); });
        stream.on('error', (err: Error) => { this.destroy(err); });
        stream.resume?.();
    }
    return this;
};

Readable.prototype.push = function push(this: Readable, chunk: unknown, encoding?: BufferEncoding): boolean {
    return pushReadableChunk(this, chunk, encoding, '_readAndResolve');
};

Readable.prototype._read = function _read(this: Readable, size: number): void {
    throw new Error('_read() must be implemented');
};

Readable.prototype.destroy = function destroy(this: Readable, error?: Error | null): Readable {
    const state = this._readableState;
    if (state.destroyed) return this;
    state.destroyed = true;
    this.destroyed = true;
    this.readableAborted = !this.readableEnded;
    this.readable = false;
    runStreamDestroy(this, error, [state]);
    return this;
};

Object.defineProperty(Readable.prototype, 'closed', {
    get(this: Readable): boolean { return this._readableState.closed; },
    enumerable: false,
    configurable: true,
});

async function* iterateReadable(stream: ReadableBase, destroyOnReturn: boolean) {
    const state = stream._readableState;
    const writable = isWritableLike(stream);
    const waitForClose = state.emitClose && (!writable || stream._writableState.writable === false);
    let closed = stream.closed;
    let failure: unknown = closed || state.errorEmitted ? stream.errored : null;
    let wake: (() => void) | undefined;
    const notify = () => {
        wake?.();
        wake = undefined;
    };
    const onError = (error: unknown) => {
        failure = error;
        notify();
    };
    const onClose = () => {
        closed = true;
        failure ??= stream.errored;
        notify();
    };
    stream.on('error', onError);
    stream.on('end', notify);
    stream.on('close', onClose);
    if (!state.emitClose && !closed) (state.silentCloseListeners ??= new Set()).add(onClose);
    stream.on('readable', notify);
    try {
        for (;;) {
            const chunk = stream.destroyed ? null : stream.read();
            if (chunk !== null) {
                yield chunk;
                continue;
            }
            if (failure) throw failure;
            if (stream.readableEnded && (closed || !state.autoDestroy || !waitForClose)) {
                if (destroyOnReturn && state.autoDestroy && writable
                    && stream.writable && !stream.writableEnded
                    && ('allowHalfOpen' in stream ? stream.allowHalfOpen !== false : true)) {
                    cancelIterator(stream);
                }
                destroyOnReturn = false;
                return;
            }
            if (closed) {
                throw Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
            }
            await new Promise<void>(resolve => { wake = resolve; });
        }
    } catch (error) {
        destroyOnReturn = !!error && state.autoDestroy;
        throw error;
    } finally {
        stream.off('readable', notify);
        stream.off('end', notify);
        stream.off('close', onClose);
        state.silentCloseListeners?.delete(onClose);
        if (destroyOnReturn && !stream.destroyed) cancelIterator(stream);
        stream.off('error', onError);
        const pendingClose = stream.readableEnded && state.autoDestroy && !stream.closed
            && (!isWritableLike(stream) || stream.writableFinished);
        if (!state.errorEmitted && (pendingClose || stream.destroyed && stream.errored)) stream.once('error', () => {});
    }
}

export function createReadableIterator(stream: ReadableBase, destroyOnReturn = true) {
    return Object.assign(iterateReadable(stream, destroyOnReturn), { stream });
}

Readable.prototype[Symbol.asyncIterator] = function asyncIterator(this: Readable) {
    return createReadableIterator(this);
};

Object.defineProperty(Readable.prototype, 'constructor', {
    value: Readable,
    writable: true,
    configurable: true,
});

flattenPrototype(Readable.prototype);
