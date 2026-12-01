/**
 * node:stream Readable.
 *
 * The readable-state machinery itself lives in ./_shared because Duplex drives
 * the same helpers; this file is the Readable constructor, its prototype, and
 * Readable.from.
 */

import { Stream } from './base';
import {
    createReadableState,
    flowReadable,
    onReadableListenerAdded,
    resumeReadable,
    setReadableEncoding,
    addReadableLength,
    collectReadableToArray,
    createInvalidChunkError,
    createNullWriteError,
    decoderBytes,
    defaultHighWaterMark,
    deferTick,
    flattenPrototype,
    isAsyncIterable,
    isConstructCallTarget,
    isIterable,
    maybeAutoDestroy,
    normalizeChunk,
    readReadableData,
    readableChunkLength,
    runStreamDestroy,
    scheduleReadableEmit,
    scheduleReadableFlow,
    unpipeDestinations,
    unshiftReadableChunk,
    updateReadableLength,
} from './_shared';
import type {
    Readable as ReadableShape,
    ReadableConstructor,
    ReadableOptions,
    ReadableWrappedSource,
    StreamListener,
    Writable,
} from './types';

export interface Readable extends ReadableShape {}

function initReadable(self: Readable, options?: ReadableOptions): void {
    Stream.call(self);
    self.readable = true;
    self.readableEnded = false;
    self.readableObjectMode = options?.objectMode ?? false;
    self.readableHighWaterMark = options?.highWaterMark ?? defaultHighWaterMark(self.readableObjectMode);
    self.readableLength = 0;
    self.readableEncoding = options?.encoding ?? null;
    self.readableAborted = false;
    self.readableDidRead = false;
    self._readableState = createReadableState(options, self.readableObjectMode, self.readableHighWaterMark);

    if (options?.read) {
        self._read = options.read;
    }
    if (options?.destroy) {
        self._destroy = options.destroy;
    }
}

export const Readable: ReadableConstructor = function Readable(this: Readable | undefined, options?: ReadableOptions) {
    const target = isConstructCallTarget(this, Readable.prototype)
        ? this
        : Object.create(Readable.prototype);
    initReadable(target, options);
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

Readable.prototype._emitReadableEndIfNeeded = function _emitReadableEndIfNeeded(this: Readable): void {
    const state = this._readableState;
    if (!state.ended || state.endEmitted || state.buffer.length > 0) return;
    state.endEmitted = true;
    this.readableEnded = true;
    this.readable = false;
    /* Node emits 'end' from a nextTick (endReadableNT), never inline. This is
     * reached from inside read(), so emitting synchronously ran the consumer's
     * 'end' handler before read() had returned the chunk to its caller — a
     * 'readable'+read() loop then reported an empty body with no error. */
    deferTick(() => {
        this.emit('end');
        maybeAutoDestroy(this);
    });
};

Readable.from = function from(iterable: Iterable<unknown> | AsyncIterable<unknown>, options?: ReadableOptions): Readable {
    const readable = new Readable({ objectMode: true, ...options });
    if (typeof iterable === 'string' || Buffer.isBuffer(iterable)) {
        let ended = false;
        readable._read = () => {
            if (ended) return;
            ended = true;
            readable.push(iterable);
            readable.push(null);
        };
        return readable;
    }

    const iterator = isAsyncIterable(iterable)
        ? iterable[Symbol.asyncIterator]()
        : isIterable(iterable)
            ? iterable[Symbol.iterator]()
            : undefined;
    if (!iterator || typeof iterator.next !== 'function') {
        throw new TypeError('The "iterable" argument must be an instance of Iterable');
    }

    let reading = false;
    let ended = false;
    let iteratorState: 'open' | 'closing' | 'closed' = 'open';
    let iteratorClosePromise: Promise<void> | undefined;
    const originalDestroy = readable._destroy;
    const closeIterator = (error: Error | null): Promise<void> => {
        if (iteratorState === 'closed') return Promise.resolve();
        if (iteratorClosePromise) return iteratorClosePromise;
        iteratorState = 'closing';
        iteratorClosePromise = (async () => {
            try {
                if (error && typeof iterator.throw === 'function') {
                    const result = await iterator.throw(error);
                    await result.value;
                    if (result.done) return;
                }
                if (typeof iterator.return === 'function') {
                    const result = await iterator.return();
                    await result.value;
                }
            } finally {
                iteratorState = 'closed';
            }
        })();
        return iteratorClosePromise;
    };

    readable._destroy = function destroyFromIterator(error, callback) {
        ended = true;
        let called = false;
        const finish = (destroyError?: Error | null) => {
            if (called) return;
            called = true;
            const originalError = destroyError ?? error ?? null;
            void closeIterator(originalError).then(
                () => callback(originalError),
                cleanupError => {
                    if (!originalError || originalError === cleanupError) {
                        callback(cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)));
                        return;
                    }
                    const error = cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError));
                    callback(Object.assign(new AggregateError([error, originalError], error.message), { code: (error as Error & { code?: string }).code }));
                },
            );
        };
        if (typeof originalDestroy === 'function') {
            try {
                originalDestroy.call(this, error, finish);
            } catch (thrown) {
                finish(thrown instanceof Error ? thrown : new Error(String(thrown)));
            }
        } else {
            finish(error);
        }
    };

    readable._read = async () => {
        if (reading || ended) return;
        reading = true;
        try {
            const { value, done } = await iterator.next();
            if (done) {
                ended = true;
                if (iteratorState === 'open') iteratorState = 'closed';
                readable.push(null);
            } else if (readable.destroyed) {
                ended = true;
            } else {
                if (value === null) {
                    ended = true;
                    readable.destroy(createNullWriteError());
                    return;
                }
                readable.push(value);
            }
        } catch (err) {
            readable.destroy(err instanceof Error ? err : new Error(String(err)));
        } finally {
            reading = false;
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
    const state = this._readableState;
    if (state.destroyed) return false;
    state.reading = false;

    let decodedTrailing = false;
    const ending = chunk === null;
    if (ending) {
        state.ended = true;
        const trailing = state.decoder?.end();
        if (!trailing) {
            if (!state.flowing && state.readableListening) this.emit('readable');
            if (state.flowing) this._emitReadableEndIfNeeded();
            return false;
        }
        chunk = trailing;
        decodedTrailing = true;
    }

    if (!state.objectMode && chunk === undefined) return true;
    if (!state.objectMode && typeof chunk !== 'string' && !ArrayBuffer.isView(chunk)) {
        this.destroy(createInvalidChunkError(chunk));
        return false;
    }
    // Node drops zero-length pushes entirely: they are not EOF (unlike
    // push(null)) and must not surface as an empty 'data' event.
    if (!state.objectMode && !ending && readableChunkLength(state, chunk) === 0) {
        return this.readableLength < state.highWaterMark;
    }

    if (!decodedTrailing) chunk = normalizeChunk(chunk, state.objectMode, encoding, state.defaultEncoding);
    const bytes = decoderBytes(chunk);
    if (!decodedTrailing && state.decoder && bytes) {
        const decoded = state.decoder.write(bytes);
        if (decoded.length === 0) return updateReadableLength(this) < state.highWaterMark;
        chunk = decoded;
    }

    if (state.flowing && !state.readableListening) {
        state.disturbed = true;
        this.readableDidRead = true;
        this.emit('data', chunk);
        if (!state.destroyed) scheduleReadableFlow(this, () => this._readAndResolve());
        return ending ? false : this.readableLength < state.highWaterMark;
    }

    state.buffer.push(chunk);
    addReadableLength(this, chunk);
    scheduleReadableEmit(this);

    return ending ? false : this.readableLength < state.highWaterMark;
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
    if (error) this.errored = error;
    this.readable = false;
    state.buffer.length = 0;
    this.readableLength = 0;
    runStreamDestroy(this, error, [state]);
    return this;
};

Object.defineProperty(Readable.prototype, 'closed', {
    get(this: Readable): boolean { return this._readableState.closed; },
    enumerable: false,
    configurable: true,
});

Readable.prototype.toArray = function toArray(this: Readable): Promise<unknown[]> {
    return collectReadableToArray(this);
};

Readable.prototype[Symbol.asyncIterator] = function asyncIterator(this: Readable): AsyncIterableIterator<unknown> {
    const readable = this;
    return {
        [Symbol.asyncIterator]() {
            return this;
        },
        next(): Promise<IteratorResult<unknown>> {
            const buffered = readable.read();
            if (buffered !== null) {
                return Promise.resolve({ done: false, value: buffered });
            }
            if (readable.readableEnded) {
                return Promise.resolve({ done: true, value: undefined });
            }
            // Already torn down: no further event will ever arrive.
            if (readable.destroyed) {
                if (readable.errored) {
                    const error = readable.errored;
                    // read() can synchronously enter the destroyed state while
                    // destroy(error) has only queued its 'error' event. The
                    // iterator already reports that error through its rejected
                    // next() result, but the deferred event still needs a
                    // listener. _destroy may await asynchronous cleanup, so
                    // removing it on the next tick can race the error event.
                    if (!readable._readableState.errorEmitted) {
                        const consumeDeferredError = () => {};
                        readable.once('error', consumeDeferredError);
                    }
                    return Promise.reject(error);
                }
                return Promise.resolve({ done: true, value: undefined });
            }
            // Node's createAsyncIterator waits on 'readable' and pulls with read();
            // it never resumes. Resuming here would switch the stream to flowing mode
            // and hand the data to any 'data' listener instead of this iterator, so a
            // concurrent paused-mode reader (got's Request duplex, for one) would starve
            // and observe a silently empty body.
            const useDataEvents = readable.readableFlowing === true;
            return new Promise((resolve, reject) => {
                const onReadable = () => {
                    const chunk = readable.read();
                    if (chunk !== null) {
                        cleanup();
                        resolve({ done: false, value: chunk });
                        return;
                    }
                    // A 'readable' with an empty buffer means EOF is imminent; 'end'
                    // settles it. Anything else is a spurious wakeup -- keep waiting.
                    if (readable.readableEnded) {
                        cleanup();
                        resolve({ done: true, value: undefined });
                    }
                };
                const onData = (chunk: unknown) => {
                    cleanup();
                    readable.pause();
                    resolve({ done: false, value: chunk });
                };
                const onEnd = () => {
                    cleanup();
                    resolve({ done: true, value: undefined });
                };
                const onError = (err: Error) => {
                    cleanup();
                    reject(err);
                };
                // destroy() with no error emits only 'close'; without this the
                // promise never settles and the for-await loop hangs forever.
                const onClose = () => {
                    cleanup();
                    if (readable.readableEnded) {
                        resolve({ done: true, value: undefined });
                        return;
                    }
                    const err = readable.errored;
                    if (err) {
                        reject(err);
                        return;
                    }
                    reject(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
                };
                const cleanup = () => {
                    readable.off('readable', onReadable);
                    readable.off('data', onData);
                    readable.off('end', onEnd);
                    readable.off('error', onError);
                    readable.off('close', onClose);
                };

                if (useDataEvents) {
                    // The stream was handed to us already flowing; joining the 'data'
                    // path is the only way to see those chunks.
                    readable.on('data', onData);
                } else {
                    readable.on('readable', onReadable);
                }
                readable.on('end', onEnd);
                readable.on('error', onError);
                readable.on('close', onClose);
            });
        },
        async return() {
            // Node destroys the readable when the loop is exited early via
            // break/return/throw — otherwise the fd or socket handle leaks.
            readable.pause();
            readable.destroy();
            return { done: true, value: undefined };
        },
    } as AsyncIterableIterator<unknown>;
};

Object.defineProperty(Readable.prototype, 'constructor', {
    value: Readable,
    writable: true,
    configurable: true,
});

flattenPrototype(Readable.prototype);
