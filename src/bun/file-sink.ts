import {
    arrayBufferBackedBytes,
    arrayBufferViewBytes,
    rawBufferByteLength,
    sanitizeSurrogates,
    toOwnedBytes,
} from '../utils/bytes';
import { matchesErrnoCode } from '../utils/errno';
import { isWindows } from '../utils/platform';
import { toAsyncFsErrnoException, toSyncErrnoException, wrapSync } from '../node/fs/errno-fix';

const engine = import.meta.use('engine');
const fs = import.meta.use('fs');
const streams = import.meta.use('streams');

const FILE_SINK_BUFFER_SIZE = 4096;

enum SinkState { Open, Ended, Drained }

const arrayBufferIsView = ArrayBuffer.isView;

function chunkBytes(chunk: unknown): Uint8Array<ArrayBuffer> {
    if (typeof chunk === 'string') {
        return arrayBufferBackedBytes(engine.encodeString(sanitizeSurrogates(chunk)));
    }
    if (arrayBufferIsView(chunk)) return toOwnedBytes(arrayBufferViewBytes(chunk));
    const byteLength = rawBufferByteLength(chunk);
    if (byteLength !== undefined) {
        return byteLength === 0
            ? new Uint8Array()
            : toOwnedBytes(new Uint8Array(chunk as ArrayBufferLike, 0, byteLength));
    }
    const error = new TypeError('write() expects a string, ArrayBufferView, or ArrayBuffer') as TypeError & { code: string };
    error.code = chunk === null || chunk === undefined ? 'ERR_STREAM_NULL_VALUES' : 'ERR_INVALID_ARG_TYPE';
    throw error;
}

interface SinkTarget {
    fd: number;
    path?: string;
    pipe?: CModuleStreams.Pipe;
}

function closeTarget({ fd, pipe }: SinkTarget): void {
    pipe?.close();
    if (!pipe || fd <= 2) fs.close(fd);
}

// A sink dropped without end() releases its descriptor at GC time, mirroring
// Bun's Drop: nothing is flushed, the fd is just closed.
const sinkFinalizer = typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry((target: SinkTarget) => {
        try {
            closeTarget(target);
        } catch {
            // The descriptor may already be closed or invalidated.
        }
    })
    : undefined;

const fileSinkBrands = new WeakSet<object>();

function assertFileSink(value: unknown): void {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null || !fileSinkBrands.has(value)) {
        const error = new TypeError('Expected FileSink') as TypeError & { code: string };
        error.code = 'ERR_INVALID_THIS';
        throw error;
    }
}

class FileSinkImpl {
    readonly #target: SinkTarget;
    readonly #buffer = new Uint8Array(FILE_SINK_BUFFER_SIZE);
    #buffered = 0;
    #position = 0;
    #queued: Uint8Array<ArrayBuffer>[] = [];
    #draining?: Promise<number>;
    #state = SinkState.Open;

    constructor(target: SinkTarget) {
        this.#target = target;
        fileSinkBrands.add(this);
        if (target.path !== undefined) sinkFinalizer?.register(this, target, this);
    }

    start(options?: { highWaterMark?: number } | null): void {
        assertFileSink(this);
        // Bun's sink.start() is an advisory reconfiguration hook. It accepts
        // any value and does not discard already buffered data.
        void options;
    }

    write(chunk: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer): number | Promise<number> | true {
        assertFileSink(this);
        // Native Bun validates the chunk before consulting the closed state.
        const bytes = chunkBytes(chunk);
        if (this.#state !== SinkState.Open) return true;
        const flushed = this.#draining ?? (this.#queued.length ? this.#flushBuffered() : 0);
        if (typeof flushed !== 'number') {
            if (bytes.byteLength) this.#queued.push(bytes);
            return flushed;
        }
        if (bytes.byteLength === 0) return flushed;
        if (this.#buffered + bytes.byteLength < FILE_SINK_BUFFER_SIZE) {
            this.#buffer.set(bytes, this.#buffered);
            this.#buffered += bytes.byteLength;
            if (this.#target.pipe) this.#position += bytes.byteLength;
            return flushed + bytes.byteLength;
        }
        const result = this.#flushBuffered(bytes);
        return typeof result === 'number' ? flushed + result : result;
    }

    flush(_wait?: boolean): number | Promise<number> | true | undefined {
        assertFileSink(this);
        if (this.#draining) return this.#draining;
        if (this.#state === SinkState.Drained) return undefined;
        return this.#state === SinkState.Ended ? true : this.#flushBuffered();
    }

    #writeSync(bytes: Uint8Array<ArrayBuffer>): number {
        const { fd, path, pipe } = this.#target;
        if (path === undefined) return wrapSync(() => fs.write(fd, bytes), 'write');
        if (!pipe) return wrapSync(() => fs.pwrite(fd, bytes, this.#position), 'write', path);
        try {
            return pipe.writeSync(bytes);
        } catch (error) {
            if (matchesErrnoCode(error, 'EAGAIN')) return 0;
            this.#queued.length = 0;
            throw toSyncErrnoException(error, 'write');
        }
    }

    #flushBuffered(chunk?: Uint8Array<ArrayBuffer>): number | Promise<number> {
        const { pipe } = this.#target;
        const buffered = this.#buffered;
        if (buffered) {
            this.#queued.push(this.#buffer.subarray(0, buffered));
            this.#buffered = 0;
        }
        if (chunk) this.#queued.push(chunk);
        let flushed = 0;
        while (this.#queued.length) {
            const bytes = this.#queued[0];
            const written = this.#writeSync(bytes);
            this.#position += written;
            flushed += written;
            if (written === bytes.byteLength) {
                this.#queued.shift();
                continue;
            }
            if (written > 0) this.#queued[0] = bytes.subarray(written);
            if (pipe) {
                const pending = pipe.write(this.#queued[0]);
                this.#queued.shift();
                return this.#draining = this.#drainPipe(pipe, pending, flushed - buffered);
            }
            if (written <= 0) throw new Error('FileSink write made no progress');
        }
        return flushed;
    }

    async #drainPipe(pipe: CModuleStreams.Pipe, pending: Promise<number>, flushed: number): Promise<number> {
        try {
            let drained = await pending;
            while (this.#queued.length) {
                const batch = this.#queued;
                this.#queued = [];
                for (const bytes of batch) drained += await pipe.write(bytes);
            }
            if (this.#state === SinkState.Ended) this.#position += drained;
            return flushed + drained;
        } catch (error) {
            this.#state = SinkState.Ended;
            throw toAsyncFsErrnoException(error, 'write');
        } finally {
            this.#draining = undefined;
            if (this.#state === SinkState.Ended) {
                this.#state = SinkState.Drained;
                this.#close();
            }
        }
    }

    end(...args: [error?: Error | null]): number | Promise<number> {
        assertFileSink(this);
        if (this.#state === SinkState.Drained) return this.#position;
        if (this.#state === SinkState.Ended) return this.#draining ?? 0;
        this.#state = SinkState.Ended;
        void args;
        try {
            return this.#draining ?? this.#flushBuffered();
        } finally {
            if (!this.#draining) this.#close();
        }
    }

    #close(): void {
        this.#queued.length = 0;
        if (this.#target.path === undefined) return;
        sinkFinalizer?.unregister(this);
        closeTarget(this.#target);
    }

    ref(): void {
        if (fileSinkBrands.has(this)) this.#target.pipe?.ref();
    }

    unref(): void {
        if (fileSinkBrands.has(this)) this.#target.pipe?.unref();
    }
}

// Native FileSink objects expose a built-in-style, illegal constructor rather
// than the implementation class used to allocate them.
export function configureFileSinkPrototype(prototype: object): void {
    const fileSinkConstructor = function FileSink(): never {
        const error = new TypeError('Illegal constructor') as TypeError & { code: string };
        error.code = 'ERR_ILLEGAL_CONSTRUCTOR';
        throw error;
    };
    Object.defineProperty(fileSinkConstructor, 'prototype', { value: undefined });

    Object.defineProperty(prototype, 'constructor', {
        value: fileSinkConstructor,
        writable: true,
        configurable: true,
    });
    for (const name of ['start', 'write', 'flush', 'end', 'ref', 'unref'] as const) {
        Object.defineProperty(prototype, name, {
            value: Reflect.get(prototype, name),
            enumerable: true,
            writable: false,
            configurable: false,
        });
    }
    Object.defineProperty(prototype, Symbol.toStringTag, {
        value: 'FileSink',
        configurable: true,
    });
}

configureFileSinkPrototype(FileSinkImpl.prototype);

export type FileSink = FileSinkImpl;

/** A sink that opens `path` eagerly and owns its descriptor. */
export function filePathSink(path: string): FileSink {
    // Bun.file(path).writer() creates a missing file immediately, before the
    // first write or flush, while preserving an existing file's contents.
    const fd = wrapSync(() => fs.open(path, fs.OPEN_WRONLY | fs.OPEN_CREAT | fs.OPEN_NONBLOCK, 0o664), 'open', path);
    let pipe: CModuleStreams.Pipe | undefined;
    try {
        if (!isWindows && fs.fstat(fd).isFIFO) {
            pipe = new streams.Pipe();
            pipe.open(fd);
        }
    } catch (error) {
        pipe?.close();
        fs.close(fd);
        throw toSyncErrnoException(error, 'open', path);
    }
    return new FileSinkImpl({ fd, path, pipe });
}

/** A sink over an already-owned descriptor; closing is the caller's job. */
export function fileDescriptorSink(fd: number): FileSink {
    return new FileSinkImpl({ fd });
}

export { chunkBytes as sinkChunkBytes };
