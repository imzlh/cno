/*
 * node:stream — helpers shared by more than one stream class. State here
 * (`baseStreamStates`, the default high-water marks) must exist exactly once
 * per process: a duplicate makes setDefaultHighWaterMark a silent no-op.
 */

import { EventEmitter } from '../events';
import { StringDecoder } from '../string_decoder';
import { Buffer } from '../buffer';
import { deferTick } from '../_internal/defer-tick';
import { asError } from '../_internal/errors';
import type {
    BaseStreamState,
    DestroyStateLike,
    Duplex,
    PipeTrackedWritable,
    Readable,
    ReadableBase,
    ReadableOptions,
    ReadableState,
    Stream,
    Writable,
    WritableState,
} from './types';

export { flattenPrototype } from '../_internal/prototype';
export { deferTick };
export { asError };

const os = import.meta.use('os');

export function isAsyncIterable(value: Iterable<unknown> | AsyncIterable<unknown>): value is AsyncIterable<unknown> {
    return value !== null && value !== undefined
        && typeof Reflect.get(value, Symbol.asyncIterator) === 'function';
}

export function isIterable(value: Iterable<unknown> | AsyncIterable<unknown>): value is Iterable<unknown> {
    return value !== null && value !== undefined
        && typeof Reflect.get(value, Symbol.iterator) === 'function';
}

export function isThenable(value: unknown): value is PromiseLike<unknown> {
    return value !== null && (typeof value === 'object' || typeof value === 'function')
        && typeof Reflect.get(value, 'then') === 'function';
}

export function normalizeChunk(chunk: unknown, objectMode: boolean, encoding: BufferEncoding | undefined, defaultEncoding: BufferEncoding): unknown {
    if (objectMode || chunk === null) return chunk;
    if (typeof chunk === 'string') return Buffer.from(chunk, encoding || defaultEncoding);
    if (ArrayBuffer.isView(chunk) && !(chunk instanceof Buffer)) {
        return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    return chunk;
}

export function createWriteAfterEndError(): Error & { code: string } {
    return Object.assign(new Error('write after end'), {
        code: 'ERR_STREAM_WRITE_AFTER_END',
    });
}

export function createNullWriteError(): TypeError & { code: string } {
    return Object.assign(new TypeError('May not write null values to stream'), {
        code: 'ERR_STREAM_NULL_VALUES',
    });
}

export function createInvalidChunkError(chunk: unknown): TypeError & { code: string } {
    const constructor = chunk !== null && (typeof chunk === 'object' || typeof chunk === 'function')
        ? Reflect.get(chunk, 'constructor')
        : undefined;
    const received = chunk === undefined
        ? 'undefined'
        : `an instance of ${typeof constructor === 'function' ? constructor.name : typeof chunk}`;
    return Object.assign(new TypeError(
        'The "chunk" argument must be of type string or an instance of Buffer, TypedArray, or DataView. ' +
        `Received ${received}`,
    ), { code: 'ERR_INVALID_ARG_TYPE' });
}

export function createDestroyedError(operation: 'write' | 'end' | 'pipe' = 'write'): Error & { code: string } {
    return Object.assign(new Error(`Cannot call ${operation} after a stream was destroyed`), {
        code: 'ERR_STREAM_DESTROYED',
    });
}

function emitStreamError(stream: Stream, error: Error): void {
    const readable = isReadableLike(stream) ? stream._readableState : undefined;
    const writable = isWritableLike(stream) ? stream._writableState : undefined;
    if (readable?.errorEmitted || writable?.errorEmitted) return;
    if (readable) readable.errorEmitted = true;
    if (writable) writable.errorEmitted = true;
    stream.emit('error', error);
}

/* Shared tail of every destroy() override: invoke the user's `_destroy()` hook
 * (Node's documented teardown seam) and only once it calls back emit 'error'
 * then 'close', both deferred. */
export function runStreamDestroy(
    stream: Stream,
    error: Error | null | undefined,
    states: Array<DestroyStateLike | undefined>,
): void {
    if (error) stream.errored ??= error;
    if (isWritableLike(stream)) {
        const state = stream._writableState;
        stream.writableNeedDrain = false;
        if (state.buffer.length || state.endCallbacks.length) deferTick(() => afterWrite(stream));
    }
    let settled = false;

    const finish = (hookError?: Error | null) => {
        if (settled) return;
        settled = true;
        const finalError = hookError ?? null;
        if (finalError) stream.errored ??= finalError;
        // Node flips `closed` the moment the _destroy callback fires (so it is
        // synchronous for streams with no hook), but still defers the events.
        for (const state of states) {
            if (state) state.closed = true;
        }
        deferTick(() => {
            if (finalError) emitStreamError(stream, finalError);
            const emitClose = states.some(state => state?.emitClose);
            if (emitClose) stream.emit('close');
            else for (const state of states) {
                if (!state?.silentCloseListeners) continue;
                const listeners = state.silentCloseListeners;
                state.silentCloseListeners = undefined;
                for (const listener of listeners) listener();
            }
        });
    };

    if (typeof stream._destroy === 'function') {
        try {
            stream._destroy(error ?? null, finish);
        } catch (thrown) {
            finish(asError(thrown));
        }
        return;
    }
    finish(error);
}

// Node normalizes Windows to `win32`; circu.js exposes `windows` and the
// underlying uname spelling on the low-level os module.
const isWindowsHost = os.platform === 'windows' || os.platform === 'win32'
    || os.uname().sysname === 'Windows_NT';
let defaultByteHighWaterMark = isWindowsHost ? 16 * 1024 : 64 * 1024;
let defaultObjectHighWaterMark = 16;

export function defaultHighWaterMark(objectMode: boolean): number {
    if (objectMode) return defaultObjectHighWaterMark;
    return defaultByteHighWaterMark;
}

function validateHighWaterMark(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0x3fffffff) {
        throw new RangeError('The value of "value" is out of range. It must be a non-negative integer.');
    }
}

export function isConstructCallTarget(value: unknown, prototype: object): value is object {
    return !!value
        && (typeof value === 'object' || typeof value === 'function')
        && prototype.isPrototypeOf(value);
}

export function isReadableLike(value: unknown): value is Readable | Duplex {
    return !!value
        && typeof value === 'object'
        && '_readableState' in value
        && 'readable' in value;
}

export function isWritableLike(value: unknown): value is Writable | Duplex {
    return !!value
        && typeof value === 'object'
        && '_writableState' in value
        && 'writable' in value;
}

export function decoderBytes(chunk: unknown): Buffer | null {
    if (Buffer.isBuffer(chunk)) return chunk;
    if (chunk instanceof Uint8Array) return Buffer.from(chunk);
    return null;
}

export function createReadableState(options: ReadableOptions | undefined, objectMode: boolean, highWaterMark: number): ReadableState {
    return {
        buffer: [],
        encoding: options?.encoding ?? null,
        objectMode,
        highWaterMark,
        flowing: null,
        ended: false,
        endScheduled: false,
        endEmitted: false,
        reading: false,
        sync: false,
        needReadable: false,
        emittedReadable: false,
        readableListening: false,
        resumeScheduled: false,
        destroyed: false,
        defaultEncoding: 'utf8',
        awaitDrain: 0,
        readingMore: false,
        decoder: options?.encoding ? new StringDecoder(options.encoding) : null,
        disturbed: false,
        emitClose: options?.emitClose ?? true,
        autoDestroy: options?.autoDestroy ?? true,
        closed: false,
        errorEmitted: false,
        iteratorCancellation: null,
    };
}

export function setReadableEncoding<T extends Readable | Duplex>(stream: T, encoding: BufferEncoding): T {
    stream.readableEncoding = encoding;
    const state = stream._readableState;
    state.encoding = encoding;
    state.decoder = new StringDecoder(encoding);
    const decoded: unknown[] = [];
    for (const chunk of state.buffer) {
        const bytes = decoderBytes(chunk);
        if (bytes) {
            const out = state.decoder.write(bytes);
            if (out.length > 0) decoded.push(out);
        } else {
            decoded.push(chunk);
        }
    }
    if (state.ended) {
        const trailing = state.decoder.end();
        if (trailing.length > 0) decoded.push(trailing);
    }
    state.buffer = decoded;
    updateReadableLength(stream);
    return stream;
}

export function onReadableListenerAdded(stream: Readable | Duplex, event: string | symbol): void {
    if (event === 'data') stream.resume();
    if (event === 'readable') {
        const state = stream._readableState;
        state.readableListening = true;
        // A readable listener parks even an already flowing stream.
        state.flowing = false;
        if (state.buffer.length > 0 || state.ended) scheduleReadableEmit(stream);
        else deferTick(() => {
            if (state.readableListening) stream.read(0);
        });
    }
}

export function resumeReadable<T extends Readable | Duplex>(stream: T, drain: () => void): T {
    const state = stream._readableState;
    if (state.readableListening && stream.listenerCount('data') === 0) {
        stream.emit('resume');
        stream.read(0);
        return stream;
    }
    if (!state.flowing) {
        state.flowing = true;
        stream.emit('resume');
    }
    // pipe() registers its end listener after the data listener starts flowing.
    scheduleReadableFlow(stream, drain);
    return stream;
}

export function flowReadable(stream: Readable | Duplex): void {
    const state = stream._readableState;
    if (state.destroyed || !state.flowing) return;
    if (!stream.readableLength) stream.read(0);
    while (state.flowing && (!state.destroyed || stream.readableLength)) {
        if (stream.read() === null) break;
    }
}

export function emitReadableEndIfNeeded(this: Readable | Duplex): void {
    const state = this._readableState;
    if (!state.ended || state.endScheduled || state.endEmitted || state.buffer.length) return;
    state.endScheduled = true;
    deferTick(() => {
        state.endScheduled = false;
        if (state.buffer.length || this.errored) return;
        state.endEmitted = true;
        this.readableEnded = true;
        this.readable = false;
        this.emit('end');
        if ('allowHalfOpen' in this && !this.allowHalfOpen && !this.writableEnded) deferTick(() => this.end());
        maybeAutoDestroy(this);
    });
}

function bufferFromView(chunk: unknown): Buffer {
    if (!ArrayBuffer.isView(chunk)) return Buffer.alloc(0);
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

export const baseStreamStates = new WeakMap<object, BaseStreamState>();

export function baseStreamState(self: Stream): BaseStreamState {
    let state = baseStreamStates.get(self);
    if (!state) {
        state = { destroyed: false, emitClose: true, closed: false };
        baseStreamStates.set(self, state);
    }
    return state;
}

export function initStream(self: Stream): void {
    EventEmitter.call(self);
    if (typeof self.destroyed !== 'boolean') self.destroyed = false;
    self.errored = null;
    baseStreamState(self);
    if (!Array.isArray(self._pipedDestinations)) self._pipedDestinations = [];
}

export function readableChunkLength(state: ReadableState, chunk: unknown): number {
    if (state.objectMode) return 1;
    if (typeof chunk === 'string') return chunk.length;
    if (ArrayBuffer.isView(chunk)) return chunk.byteLength;
    return 0;
}

export function updateReadableLength(stream: { _readableState: ReadableState; readableLength: number }): number {
    const state = stream._readableState;
    let length = 0;
    for (const chunk of state.buffer) length += readableChunkLength(state, chunk);
    stream.readableLength = length;
    return stream.readableLength;
}

/* O(1) counterparts to updateReadableLength's full rescan. Buffered chunks now
 * accumulate (push() defers 'readable' instead of draining inline), so
 * recomputing the total on every push/read made those paths quadratic. */
export function addReadableLength(stream: { _readableState: ReadableState; readableLength: number }, chunk: unknown): number {
    stream.readableLength += readableChunkLength(stream._readableState, chunk);
    return stream.readableLength;
}

export function subtractReadableLength(stream: { _readableState: ReadableState; readableLength: number }, amount: number): number {
    stream.readableLength = Math.max(0, stream.readableLength - amount);
    return stream.readableLength;
}

function requestReadableData(target: ReadableBase, size: number): void {
    const state = target._readableState;
    if (state.destroyed || target.errored || state.ended || state.reading || state.readingMore || state.sync) return;
    state.reading = true;
    state.sync = true;
    try {
        target._read(size);
    } catch (err) {
        state.reading = false;
        readableErrorOrDestroy(target, err);
    } finally {
        state.sync = false;
    }
}

function readableErrorOrDestroy(target: ReadableBase, error: unknown): void {
    const state = target._readableState;
    if (!error) {
        if (state.autoDestroy) target.destroy(null);
        return;
    }
    if (state.destroyed || target.errored) return;
    const failure = asError(error);
    if (state.autoDestroy) {
        target.destroy(failure);
        return;
    }
    target.readable = false;
    target.readableAborted = true;
    target.errored = failure;
    emitStreamError(target, failure);
}

function joinReadableChunks(chunks: unknown[], stringMode: boolean): unknown {
    if (chunks.length === 1) return chunks[0];
    if (stringMode) return chunks.join('');
    return Buffer.concat(chunks.map(bufferFromView));
}

function consumeReadableData(state: ReadableState, size: number): { chunk: unknown; consumed: number } {
    if (state.objectMode) {
        return { chunk: state.buffer.shift(), consumed: 1 };
    }

    const chunks: unknown[] = [];
    let remaining = size;
    let consumed = 0;
    while (remaining > 0 && state.buffer.length > 0) {
        const chunk = state.buffer[0];
        const length = readableChunkLength(state, chunk);
        if (length <= remaining) {
            chunks.push(state.buffer.shift());
            remaining -= length;
            consumed += length;
            continue;
        }
        if (typeof chunk === 'string') {
            chunks.push(chunk.slice(0, remaining));
            state.buffer[0] = chunk.slice(remaining);
        } else {
            const bytes = bufferFromView(chunk);
            chunks.push(bytes.subarray(0, remaining));
            state.buffer[0] = bytes.subarray(remaining);
        }
        consumed += remaining;
        remaining = 0;
    }
    return { chunk: joinReadableChunks(chunks, typeof chunks[0] === 'string'), consumed };
}

function readSize(state: ReadableState, available: number, requested?: number): number {
    if (requested !== undefined && requested <= 0) return 0;
    if (state.objectMode) return 1;
    if (requested !== undefined) return requested;
    return state.flowing && available ? readableChunkLength(state, state.buffer[0]) : available;
}

export function readReadableData(target: ReadableBase, n?: number): unknown {
    const state = target._readableState;
    const numeric = n === null ? NaN : Number(n);
    const requested = n === undefined || Number.isNaN(numeric) || !Number.isFinite(numeric)
        ? undefined
        : Math.floor(numeric);
    const before = target.readableLength;
    let size = readSize(state, before, requested);
    if (!before || before - size < state.highWaterMark) {
        requestReadableData(target, Math.max(state.highWaterMark, requested ?? 0));
        if (target.readableLength !== before) size = readSize(state, target.readableLength, requested);
    }

    const available = target.readableLength;
    if (available === 0) {
        if (state.ended) target._emitReadableEndIfNeeded();
        else state.needReadable = true;
        return null;
    }
    if (!size) return null;
    if (size > available) {
        if (!state.ended) {
            state.needReadable = true;
            return null;
        }
        size = available;
    }

    const { chunk, consumed } = consumeReadableData(state, size);
    subtractReadableLength(target, consumed);
    if (requested !== consumed) target._emitReadableEndIfNeeded();
    if (!state.errorEmitted) {
        state.disturbed = true;
        target.readableDidRead = true;
        if (target.listenerCount('data') > 0) target.emit('data', chunk);
    }
    return chunk;
}

export function scheduleReadableFlow(target: { _readableState: ReadableState }, resume: () => void): void {
    const state = target._readableState;
    if (state.destroyed || state.resumeScheduled) return;
    state.resumeScheduled = true;
    queueMicrotask(() => {
        state.resumeScheduled = false;
        if (state.destroyed) return;
        resume();
    });
}

/* Node coalesces 'readable' onto a nextTick via state.emittedReadable rather
 * than firing it inline from push(): emitting synchronously re-enters push()
 * from the listener, which mis-slices chunk boundaries and overflows the stack
 * on large pushes. */
export function scheduleReadableEmit(target: Readable | Duplex): void {
    const state = target._readableState;
    if (state.destroyed || state.emittedReadable) return;
    state.emittedReadable = true;
    deferTick(() => {
        state.emittedReadable = false;
        if (state.destroyed || target.errored) return;
        if (state.buffer.length === 0 && !state.ended) return;
        target.emit('readable');
    });
}

export function pushReadableChunk<K extends '_readAndResolve' | '_duplexReadAndResolve'>(
    stream: (Readable | Duplex) & Record<K, () => void>,
    chunk: unknown,
    encoding: BufferEncoding | undefined,
    readMethod: K,
): boolean {
    const state = stream._readableState;
    if (state.destroyed) return false;
    state.reading = false;

    let decodedTrailing = false;
    const ending = chunk === null;
    if (ending) {
        state.ended = true;
        const trailing = state.decoder?.end();
        if (!trailing) {
            if (!state.flowing && state.readableListening) scheduleReadableEmit(stream);
            if (state.flowing) stream._emitReadableEndIfNeeded();
            return false;
        }
        chunk = trailing;
        decodedTrailing = true;
    }

    if (!state.objectMode && chunk === undefined) return true;
    if (!state.objectMode && typeof chunk !== 'string' && !ArrayBuffer.isView(chunk)) {
        stream.destroy(createInvalidChunkError(chunk));
        return false;
    }
    // Empty chunks are not EOF and must not surface as empty 'data' events.
    if (!state.objectMode && !ending && readableChunkLength(state, chunk) === 0) {
        return stream.readableLength < state.highWaterMark;
    }

    if (!decodedTrailing) chunk = normalizeChunk(chunk, state.objectMode, encoding, state.defaultEncoding);
    const bytes = decoderBytes(chunk);
    if (!decodedTrailing && state.decoder && bytes) {
        const decoded = state.decoder.write(bytes);
        if (decoded.length === 0) return updateReadableLength(stream) < state.highWaterMark;
        chunk = decoded;
    }

    if (state.flowing && !state.sync && !state.readableListening && !stream.readableLength) {
        state.disturbed = true;
        stream.readableDidRead = true;
        stream.emit('data', chunk);
        if (!state.destroyed) scheduleReadableFlow(stream, () => stream[readMethod]());
    } else {
        state.buffer.push(chunk);
        addReadableLength(stream, chunk);
        if (state.readableListening) scheduleReadableEmit(stream);
        if (state.flowing && !state.sync) scheduleReadableFlow(stream, () => stream[readMethod]());
    }
    return ending ? false : stream.readableLength < state.highWaterMark;
}

export function unshiftReadableChunk(stream: Readable | Duplex, chunk: unknown, encoding?: BufferEncoding): boolean {
    const state = stream._readableState;
    if (typeof chunk === 'string') {
        chunk = Buffer.from(chunk, encoding || state.defaultEncoding);
    }
    if (state.endEmitted) {
        state.endEmitted = false;
        stream.readableEnded = false;
        stream.readable = true;
    }
    chunk = normalizeChunk(chunk, state.objectMode, encoding, state.defaultEncoding);
    const bytes = decoderBytes(chunk);
    if (state.decoder && bytes) {
        const decoded = state.decoder.write(bytes);
        if (decoded.length === 0) return updateReadableLength(stream) < state.highWaterMark;
        chunk = decoded;
    }
    state.buffer.unshift(chunk);
    updateReadableLength(stream);
    /* Deferred for the same reason push() defers: unshift() is normally called
     * from inside a 'readable' handler's read() loop, and a synchronous emit
     * re-enters that handler, which appended the unshifted bytes *before* the
     * outer loop appended the ones it already held ("cdabef" for "abcdef"). */
    if (!state.flowing || state.readableListening) scheduleReadableEmit(stream);
    return stream.readableLength < state.highWaterMark;
}

/* Node's unpipe() pauses the source once its last pipe is gone. Leaving
 * `flowing` true drops every chunk produced after the unpipe: push() emits
 * 'data' to zero listeners instead of buffering. Only when a pipe was actually
 * removed and none remain. */
export function unpipeDestinations(source: Readable | Duplex, destination?: Writable): void {
    const destinations = destination ? [destination] : [...source._pipedDestinations];
    let removedAny = false;
    for (const dest of destinations) {
        const cleanups = (dest as PipeTrackedWritable).__pipeCleanups;
        const entry = cleanups?.find(item => item.source === source);
        if (entry) {
            entry.cleanup(true);
            removedAny = true;
        } else {
            const idx = source._pipedDestinations.indexOf(dest);
            if (idx !== -1) {
                source._pipedDestinations.splice(idx, 1);
                removedAny = true;
            }
        }
    }
    if (removedAny && source._pipedDestinations.length === 0) source.pause();
}

/**
 * node's errorOrDestroy(): a stream error tears the stream down, emitting
 * 'close' and releasing the resource; 'error' alone leaks (an fs WriteStream
 * keeps its fd). Only under autoDestroy.
 */
export function writableErrorOrDestroy(stream: Writable, err: Error): void {
    const state = stream._writableState;
    if (state.destroyed) return;
    if (state.autoDestroy) {
        stream.destroy(err);
        return;
    }
    stream.errored ??= err;
    deferTick(() => emitStreamError(stream, err));
}

/** Settle every pending end() callback exactly once. */
export function settleEndCallbacks(stream: Writable, error: Error | null): void {
    const pending = stream._writableState.endCallbacks.splice(0);
    for (const callback of pending) callback(error);
}

export function maybeAutoDestroy(stream: Stream): void {
    if (stream.destroyed) return;
    const readable = isReadableLike(stream) ? stream : undefined;
    const writable = isWritableLike(stream) ? stream : undefined;
    const autoDestroy = writable?._writableState.autoDestroy ?? readable?._readableState.autoDestroy ?? false;
    if (!autoDestroy) return;
    if (readable && !readable.readableEnded) return;
    if (writable && !writable.writableFinished) return;
    stream.destroy();
}

function writableChunkLength(state: WritableState, chunk: unknown, encoding: BufferEncoding): number {
    if (state.objectMode) return 1;
    if (typeof chunk === 'string') return Buffer.byteLength(chunk, encoding);
    if (ArrayBuffer.isView(chunk)) return chunk.byteLength;
    return 0;
}

export function updateWritableLength(stream: Writable): number {
    const state = stream._writableState;
    stream.writableLength = state.buffer.reduce(
        (total, entry) => total + writableChunkLength(state, entry.chunk, entry.encoding),
        0,
    );
    return stream.writableLength;
}

export function afterWrite(stream: Writable): void {
    const state = stream._writableState;
    if (state.writing) return;
    if (state.destroyed || stream.errored) {
        while (state.buffer.length) {
            const buffered = state.buffer.splice(0);
            stream.writableLength = 0;
            const error = stream.errored ?? createDestroyedError();
            for (const entry of buffered) entry.callback(error);
        }
        if (state.endCallbacks.length) settleEndCallbacks(stream, stream.errored ?? createDestroyedError('end'));
    } else if (state.ended && !state.buffer.length) {
        stream._doFinal();
    }
}

export function emitDrainIfNeeded(stream: Writable): void {
    const state = stream._writableState;
    if (!state.awaitDrain || state.destroyed || state.ended || stream.writableLength) return;
    state.awaitDrain = 0;
    stream.writableNeedDrain = false;
    stream.emit('drain');
}

export function queueSynchronousWriteCallbacks(stream: Writable, callbacks: Array<() => void>): void {
    const state = stream._writableState;
    state.afterWriteCallbacks.push(...callbacks);
    if (state.afterWriteScheduled) return;
    state.afterWriteScheduled = true;
    deferTick(() => {
        state.afterWriteScheduled = false;
        if (state.pendingDrain) {
            state.pendingDrain = false;
            emitDrainIfNeeded(stream);
        }
        /* Drain to exhaustion: a callback may write again and append more. */
        while (state.afterWriteCallbacks.length > 0) {
            const pending = state.afterWriteCallbacks.splice(0);
            for (const callback of pending) callback();
        }
        /* Teardown last, and deliberately NOT in a `finally`: measured against
         * node 24, a write callback that THROWS leaves the stream undestroyed
         * and an fs fd open. Running the teardown regardless would repair a leak
         * node itself has, i.e. diverge. */
        const teardown = state.errorTeardown;
        if (teardown) {
            state.errorTeardown = null;
            teardown();
        } else {
            afterWrite(stream);
        }
    });
}

export function getDefaultHighWaterMark(objectMode: boolean): number {
    return defaultHighWaterMark(Boolean(objectMode));
}

export function setDefaultHighWaterMark(objectMode: boolean, value: number): void {
    validateHighWaterMark(value);
    if (objectMode) {
        defaultObjectHighWaterMark = value;
    } else {
        defaultByteHighWaterMark = value;
    }
}
