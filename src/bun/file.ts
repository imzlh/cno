import {
    arrayBufferBackedBytes,
    arrayBufferViewBytes,
    concatChunks,
    nativeLittleEndian,
    sanitizeSurrogates,
    toOwnedBytes,
    utf8Decode,
} from '../utils/bytes';
import { dirname, join, toFsPath } from '../utils/path';
import { ensureDirectory } from '../utils/fs-path';
import { blobBytesOf } from './blob-intrinsics';
import { isBunBytePath } from './file-path';
import { EMPTY_CONTENT_TYPE, resolveFileContentType, resolveSliceContentType, type FileContentType } from './file-mime';
import { fileDescriptorSink, filePathSink, type FileSink as BunFileSink } from './file-sink';
import { openReadableFile } from './opened-file';
import { stdioDestination, type StdioFile } from './stdio';
import { stat as nodeStat, unlink as nodeUnlink } from '../node/fs/_promises';
import { toNodeStat, validateFd, type Stats } from '../node/fs/utils';
import { wrapSync as wrapSyncFs } from '../node/fs/errno-fix';
import { normalizeErrnoError } from '../node/_internal/errno';

const fs = import.meta.use('fs');
const asyncfs = import.meta.use('asyncfs');
const engine = import.meta.use('engine');
const os = import.meta.use('os');
const algorithm = import.meta.use('algorithm');

const BUN_FILE_CHUNK_SIZE = 64 * 1024;
const MISSING_LAST_MODIFIED = 2 ** 52 - 1;
type FileBacking =
    | { readonly kind: 'path'; readonly path: string }
    | { readonly kind: 'fd'; readonly fd: number };
const fileBackings = new WeakMap<object, FileBacking>();
const arrayBufferIsView = ArrayBuffer.isView;
const arrayIsArray = Array.isArray;
const blobSize = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')!.get!;
const fileName = typeof File === 'function'
    ? Object.getOwnPropertyDescriptor(File.prototype, 'name')?.get
    : undefined;
const fileLastModified = typeof File === 'function'
    ? Object.getOwnPropertyDescriptor(File.prototype, 'lastModified')?.get
    : undefined;
const blobSlice = Blob.prototype.slice;
const blobStream = Blob.prototype.stream;
const requestBody = typeof Request === 'function'
    ? Object.getOwnPropertyDescriptor(Request.prototype, 'body')?.get
    : undefined;
const requestBodyUsed = typeof Request === 'function'
    ? Object.getOwnPropertyDescriptor(Request.prototype, 'bodyUsed')?.get
    : undefined;
const responseBody = typeof Response === 'function'
    ? Object.getOwnPropertyDescriptor(Response.prototype, 'body')?.get
    : undefined;
const responseBodyUsed = typeof Response === 'function'
    ? Object.getOwnPropertyDescriptor(Response.prototype, 'bodyUsed')?.get
    : undefined;
// Use the host's global Blob and its registered byte protocol. Importing
// webapi/formdata would bundle a second Blob into the payload, and that module
// overwrites globalThis.Blob/File/FormData when evaluated.
const blobBytesSymbol = Symbol.for('cno.blob.bytes');
const bunFileBodyStreamSymbol = Symbol('cno.bun-file.body-stream');
// Serve-route recognition protocol (serve-routes.ts): lets Bun.serve treat a
// BunFile as a static file target without importing this module there.
const bunFileServeSymbol = Symbol.for('cno.bun-file.serve-target');
const blobNames = new WeakMap<object, string>();

// The shared Node Stats class also supports bigint stats; Bun.file.stat does not.
type BunFileStats = { [K in keyof Stats]: Stats[K] extends number | bigint ? number : Stats[K] };

export type BunFileWriteOptions = NonNullable<Parameters<typeof import('bun').write>[2]>;

export interface BunFileLike extends Blob {
    readonly name?: string;
    readonly lastModified: number;
    bytes(): Promise<Uint8Array<ArrayBuffer>>;
    formData(): Promise<FormData>;
    json<T = unknown>(): Promise<T>;
    slice(begin?: number, end?: number, contentType?: string): BunFileLike;
    slice(begin?: number, contentType?: string): BunFileLike;
    slice(contentType?: string): BunFileLike;
    exists(): Promise<boolean>;
    stat(): Promise<BunFileStats>;
    unlink(): Promise<void>;
    delete(): Promise<void>;
    write(data: BunFileWriteInput, options?: { highWaterMark?: number }): Promise<number>;
    /** Incremental sink that opens immediately and overwrites from byte zero. */
    writer(options?: { highWaterMark?: number }): BunFileSink;
}

export type BunFileWriteInput = BunWriteInput | Request | ReadableStream;

export type BunWriteInput =
    | string
    | ArrayBufferView
    | ArrayBufferLike
    | BlobPart[]
    | Blob
    | Response
    | Request
    | ReadableStream
    | BunFileLike;

interface FileRange {
    start: number;
    end: number;
}

interface FileSlice {
    begin: number;
    end?: number;
}

interface FileOptions {
    type?: string;
}

/** Internal, realm-stable BunFile brand check for other Bun polyfills. */
export function isBunFile(value: unknown): value is BunFile {
    return isObject(value) && fileBackings.has(value);
}

function isObject(value: unknown): value is Record<PropertyKey, unknown> {
    return (typeof value === 'object' || typeof value === 'function') && value !== null;
}

function isArrayBufferLike(value: unknown): value is ArrayBufferLike {
    return isBunBytePath(value) && !arrayBufferIsView(value);
}

interface BodyInput {
    kind: 'Request' | 'Response';
    body: ReadableStream | null;
    bodyUsed: boolean;
}

function bodyInputOf(value: unknown): BodyInput | undefined {
    // Bun does not forward Request/Response brands through Proxy wrappers.
    if (!isObject(value) || engine.isProxy(value)) return undefined;
    for (const [kind, bodyGetter, usedGetter] of [
        ['Request', requestBody, requestBodyUsed],
        ['Response', responseBody, responseBodyUsed],
    ] as const) {
        if (!bodyGetter || !usedGetter) continue;
        try {
            return {
                kind,
                body: Reflect.apply(bodyGetter, value, []) as ReadableStream | null,
                bodyUsed: Reflect.apply(usedGetter, value, []) as boolean,
            };
        } catch {
            // The captured getter is also the internal-slot brand check.
        }
    }
    return undefined;
}

function isReadableStream(value: unknown): value is ReadableStream {
    return typeof ReadableStream !== 'undefined' && value instanceof ReadableStream;
}

function assertBlobReceiver(value: unknown): asserts value is Blob {
    Reflect.apply(blobSize, value, []);
}

function isBlob(value: unknown): value is Blob {
    try {
        assertBlobReceiver(value);
        return true;
    } catch {
        return false;
    }
}

function blobInputStream(value: Blob): ReadableStream<Uint8Array<ArrayBuffer>> {
    if (isBunFile(value)) {
        return Reflect.apply(BunFile.prototype[bunFileBodyStreamSymbol], value, []);
    }
    return Reflect.apply(blobStream, value, []);
}

function borrowedBodyStream(fd: number): ReadableStream<Uint8Array<ArrayBuffer>> {
    let cancelled = false;
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull(controller) {
            if (cancelled) return;
            try {
                const buffer = new Uint8Array(BUN_FILE_CHUNK_SIZE);
                const count = wrapSyncFs(() => fs.read(fd, buffer), 'read', `fd:${fd}`);
                if (count <= 0) controller.close();
                else controller.enqueue(buffer.slice(0, count));
            } catch (error) {
                controller.error(error);
            }
        },
        cancel() {
            cancelled = true;
        },
    });
}

function stringifyWriteInput(value: unknown): string {
    try {
        return String(value);
    } catch (error) {
        // The runtime Blob polyfill's toString has a private-slot check, while
        // Bun stringifies forged/proxied Blob-tagged objects generically.
        if (isObject(value) && Object.prototype.toString.call(value) === '[object Blob]') return '[object Blob]';
        throw error;
    }
}

function pathFromValue(value: unknown): string {
    if (typeof value === 'string') {
        if (value.includes('\0')) {
            throw bytePathError(
                "The argument 'path' must be a string, Uint8Array, or URL without null bytes.",
                'ERR_INVALID_ARG_VALUE',
            );
        }
        if (/^[a-z][a-z\d+.-]*:\/\//i.test(value) && !/^file:\/\//i.test(value)) {
            throw new TypeError('Bun.file only supports local filesystem paths and file URLs');
        }
        // Bun treats string inputs literally. Only actual URL objects are
        // decoded into filesystem paths.
        return value;
    }
    if (typeof URL !== 'undefined' && value instanceof URL) return pathFromValue(toFsPath(value));
    throw new TypeError('Bun.file path must be a string or a local file URL');
}

function parseFileOptions(value: unknown): FileOptions {
    if (value === undefined) return {};
    if (!isObject(value) || Array.isArray(value)) {
        throw new TypeError('Bun.file options must be an object');
    }
    for (const key of Reflect.ownKeys(value)) {
        if (key !== 'type') {
            throw new TypeError(`Bun.file: unsupported option "${String(key)}"`);
        }
    }
    if (value.type !== undefined && typeof value.type !== 'string') {
        throw new TypeError('Bun.file: type must be a string');
    }
    return { type: value.type as string | undefined };
}

function toInteger(value: unknown): number {
    const number = Number(value);
    if (Number.isNaN(number) || number === 0) return 0;
    // Blob.slice arguments are [Clamp]: infinities saturate instead of becoming 0.
    return Math.max(Number.MIN_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(number)));
}

function relativeIndex(value: number, length: number): number {
    return value < 0 ? Math.max(length + value, 0) : Math.min(value, length);
}

function normalizeRange(start: number | undefined, end: number | undefined, length: number): FileRange {
    const begin = relativeIndex(start ?? 0, length);
    const finish = end === undefined ? length : relativeIndex(end, length);
    return { start: begin, end: Math.max(begin, finish) };
}

function toArrayBufferBytes(value: ArrayBufferView | ArrayBufferLike): Uint8Array<ArrayBuffer> {
    return toOwnedBytes(arrayBufferIsView(value) ? arrayBufferViewBytes(value) : new Uint8Array(value));
}

function bytePathError(message: string, code: 'ERR_INVALID_ARG_TYPE' | 'ERR_INVALID_ARG_VALUE'): TypeError {
    return Object.assign(new TypeError(message), { code });
}

function validateWriteOptions(value: unknown): BunFileWriteOptions {
    if (value === undefined) return {};
    if (!isObject(value) || Array.isArray(value)) {
        throw new TypeError('Bun.write options must be an object');
    }
    for (const key of Reflect.ownKeys(value)) {
        if (key !== 'mode' && key !== 'createPath') {
            throw new TypeError(`Bun.write: unsupported option "${String(key)}"`);
        }
    }
    if (value.createPath !== undefined && typeof value.createPath !== 'boolean') {
        throw new TypeError('Bun.write: createPath must be a boolean');
    }
    if (value.mode !== undefined && (
        typeof value.mode !== 'number' ||
        !Number.isSafeInteger(value.mode) ||
        value.mode < 0 ||
        value.mode > 0o777
    )) {
        throw new RangeError('Bun.write: mode must be an integer from 0 through 0o777');
    }
    return {
        mode: value.mode as number | undefined,
        createPath: value.createPath as boolean | undefined,
    };
}

/** A lazy filesystem Blob. Path descriptors are owned; fd backings are borrowed. */
export class BunFile extends Blob implements BunFileLike {
    #backing: FileBacking;
    #contentType: FileContentType;
    #slices: readonly FileSlice[];
    #descriptorStream: ReadableStream<Uint8Array<ArrayBuffer>> | undefined;

    constructor(backing: FileBacking, contentType: FileContentType, slices: readonly FileSlice[] = []) {
        super([]);
        this.#backing = backing;
        this.#contentType = contentType;
        this.#slices = slices;
        fileBackings.set(this, backing);
    }

    get name(): string | undefined {
        if (blobNames.has(this)) return blobNames.get(this)!;
        const backing = fileBackings.get(this);
        if (backing?.kind === 'path') return backing.path;
        if (backing?.kind === 'fd') return undefined;
        assertBlobReceiver(this);
        return fileName && this instanceof File
            ? Reflect.apply(fileName, this, []) as string
            : undefined;
    }

    set name(value: string) {
        assertBlobReceiver(this);
        blobNames.set(this, String(value));
    }

    get type(): string {
        return this.#contentType.value;
    }

    get size(): number {
        try {
            const stat = this.#statSync();
            if (this.#backing.kind === 'fd' && !stat.isFile && this.#slices.length === 0) return Infinity;
            const range = this.#resolveRange(stat.size);
            return range.end - range.start;
        } catch {
            return 0;
        }
    }

    get lastModified(): number {
        const backing = fileBackings.get(this);
        if (backing === undefined) {
            assertBlobReceiver(this);
            return fileLastModified && this instanceof File
                ? Reflect.apply(fileLastModified, this, []) as number
                : MISSING_LAST_MODIFIED;
        }
        try {
            return this.#statSync().mtim?.getTime() ?? MISSING_LAST_MODIFIED;
        } catch {
            return MISSING_LAST_MODIFIED;
        }
    }

    /**
     * Incremental writer for this path. The sink opens immediately, overwrites
     * from byte zero without truncating a longer file, and owns the descriptor.
     */
    writer(options?: { highWaterMark?: number }): BunFileSink {
        if (options !== undefined && options !== null && !isObject(options)) {
            throw new TypeError('options must be an object or undefined');
        }
        const sink = this.#backing.kind === 'path'
            ? filePathSink(this.#backing.path)
            : fileDescriptorSink(this.#backing.fd);
        sink.start(options);
        return sink;
    }

    #statSync(): CModuleFS.Stats {
        return this.#backing.kind === 'path'
            ? fs.stat(this.#backing.path)
            : fs.fstat(this.#backing.fd);
    }

    #resolveRange(size: number): FileRange {
        let range = { start: 0, end: size };
        for (const slice of this.#slices) {
            const next = normalizeRange(slice.begin, slice.end, range.end - range.start);
            range = { start: range.start + next.start, end: range.start + next.end };
        }
        return range;
    }

    #needsSize(): boolean {
        return this.#slices.some(slice => slice.begin < 0 || (slice.end !== undefined && slice.end < 0));
    }

    #isKnownEmptySlice(): boolean {
        let maximumSize = Infinity;
        for (const { begin, end } of this.#slices) {
            if (end === undefined) {
                maximumSize = begin < 0 ? Math.min(maximumSize, -begin) : Math.max(maximumSize - begin, 0);
            } else if (begin < 0) {
                maximumSize = end < 0
                    ? Math.max(Math.min(maximumSize, -begin) + end, 0)
                    : Math.min(maximumSize, -begin, end);
            } else {
                maximumSize = Math.max((end < 0 ? maximumSize + end : Math.min(maximumSize, end)) - begin, 0);
            }
            if (maximumSize === 0) return true;
        }
        return false;
    }

    // Cloning and object URLs need a synchronous snapshot, not an empty base Blob.
    // Construction stays lazy; only this explicit protocol hook performs sync I/O.
    [blobBytesSymbol](): Uint8Array<ArrayBuffer> {
        if (this.#backing.kind === 'fd') {
            return this.#readBorrowedSync(this.#backing.fd);
        }
        const fd = fs.open(this.#backing.path, 'r');
        try {
            const stat = fs.fstat(fd);
            let positional = stat.isFile && Number.isSafeInteger(stat.size) && stat.size >= 0;
            let sizeKnown = false;
            if (positional) {
                const byte = new Uint8Array(1);
                try {
                    sizeKnown = stat.size === 0
                        ? fs.pread(fd, byte, 0) === 0
                        : fs.pread(fd, byte, stat.size - 1) === 1 && fs.pread(fd, byte, stat.size) === 0;
                } catch {
                    positional = false;
                }
            }

            let actualSize: number | undefined;
            if (!sizeKnown && positional && this.#needsSize()) {
                const buffer = new Uint8Array(BUN_FILE_CHUNK_SIZE);
                actualSize = 0;
                while (true) {
                    const count = fs.pread(fd, buffer, actualSize);
                    if (count <= 0) break;
                    actualSize += count;
                    if (!Number.isSafeInteger(actualSize)) {
                        throw new RangeError('Bun.file source is too large to address safely');
                    }
                }
            } else if (!sizeKnown && !positional && this.#needsSize()) {
                throw new TypeError('Cannot resolve a negative Bun.file slice on a non-seekable source');
            }

            const range = this.#resolveRange(sizeKnown ? stat.size : actualSize ?? Infinity);
            const chunks: Uint8Array<ArrayBuffer>[] = [];
            let position = positional ? range.start : 0;
            while (position < range.end) {
                const buffer = new Uint8Array(Math.min(BUN_FILE_CHUNK_SIZE, range.end - position));
                const count = positional ? fs.pread(fd, buffer, position) : fs.read(fd, buffer);
                if (count <= 0) break;
                const skip = Math.min(count, Math.max(0, range.start - position));
                position += count;
                if (skip < count) {
                    chunks.push(buffer.slice(skip, count));
                }
            }
            return concatChunks(chunks);
        } finally {
            fs.close(fd);
        }
    }

    [bunFileBodyStreamSymbol](): ReadableStream<Uint8Array<ArrayBuffer>> {
        if (this.#backing.kind === 'path') return this.stream();
        return borrowedBodyStream(this.#backing.fd);
    }

    #readBorrowedSync(fd: number): Uint8Array<ArrayBuffer> {
        const range = this.#resolveRange(Infinity);
        if (range.start > 0) {
            wrapSyncFs(() => fs.seek(fd, range.start, 0), 'read', `fd:${fd}`);
        }
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        let length = 0;
        const limit = range.end - range.start;
        while (length < limit) {
            const buffer = new Uint8Array(Math.min(BUN_FILE_CHUNK_SIZE, limit - length));
            const count = wrapSyncFs(
                () => fs.read(fd, buffer),
                'read',
                `fd:${fd}`,
            );
            if (count <= 0) break;
            const chunk = buffer.slice(0, count);
            chunks.push(chunk);
            length += count;
        }
        return concatChunks(chunks);
    }

    async bytes(): Promise<Uint8Array<ArrayBuffer>> {
        if (this.#backing.kind === 'fd') return this.#readBorrowedSync(this.#backing.fd);
        const reader = this.stream().getReader();
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        try {
            while (true) {
                const chunk = await reader.read();
                if (chunk.done) break;
                chunks.push(chunk.value);
            }
            return concatChunks(chunks);
        } catch (error) {
            await reader.cancel(error).catch(() => {});
            throw error;
        } finally {
            reader.releaseLock();
        }
    }

    async arrayBuffer(): Promise<ArrayBuffer> {
        return (await this.bytes()).buffer;
    }

    async text(): Promise<string> {
        const bytes = await this.bytes();
        if (bytes.byteLength > 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
            const length = Math.floor((bytes.byteLength - 2) / 2);
            const offset = bytes.byteOffset + 2;
            if (nativeLittleEndian && offset % 2 === 0) {
                return engine.decodeU16String(new Uint16Array(bytes.buffer, offset, length));
            }
            const units = new Uint16Array(length);
            for (let index = 0; index < length; index++) {
                units[index] = bytes[index * 2 + 2] | (bytes[index * 2 + 3] << 8);
            }
            return engine.decodeU16String(units);
        }
        return utf8Decode(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
            ? bytes.subarray(3)
            : bytes);
    }

    formData(): Promise<FormData> {
        // Response owns the runtime's MIME dispatch and multipart parser. A new
        // wrapper per call keeps path-backed files repeatable, unlike Body mixins.
        return new Response(this).formData();
    }

    async json<T = unknown>(): Promise<T> {
        return JSON.parse(await this.text()) as T;
    }

    stream(chunkSize?: number): ReadableStream<Uint8Array<ArrayBuffer>> {
        const backing = fileBackings.get(this);
        if (!backing) {
            return Reflect.apply(blobStream, this, arguments) as ReadableStream<Uint8Array<ArrayBuffer>>;
        }
        if (backing.kind === 'fd') return this.#descriptorStream ??= this.#borrowedStream();
        if (chunkSize !== undefined && chunkSize !== null && typeof chunkSize !== 'number') {
            throw Object.assign(new TypeError('chunkSize must be a number'), { code: 'ERR_INVALID_ARG_TYPE' });
        }
        const source = this;
        let opened: Awaited<ReturnType<typeof openReadableFile>> | undefined;
        let active: Promise<void> | undefined;
        let cancelled = false;
        let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined;

        const close = async (): Promise<void> => {
            await opened?.close();
        };

        return new ReadableStream<Uint8Array<ArrayBuffer>>({
            pull(controller) {
                active = (async () => {
                    try {
                        if (!reader) {
                            opened = await openReadableFile(backing.path);
                            const size = opened.sizeKnown
                                ? opened.stat.size
                                : source.#needsSize() ? await opened.measure(() => cancelled) : Infinity;
                            const range = source.#resolveRange(size);
                            reader = opened.stream(range.start, range.end).getReader();
                        }
                        const next = await reader.read();
                        if (cancelled) return;
                        if (next.done) controller.close();
                        else controller.enqueue(next.value);
                    } catch (error) {
                        await close();
                        if (!cancelled) controller.error(error);
                    }
                })();
                return active;
            },
            async cancel() {
                cancelled = true;
                await reader?.cancel().catch(() => {});
                await active;
                await close();
            },
        });
    }

    #borrowedStream(): ReadableStream<Uint8Array<ArrayBuffer>> {
        const fd = this.#backing.kind === 'fd' ? this.#backing.fd : -1;
        let range: FileRange | undefined;
        let position = 0;
        let cancelled = false;
        let fifoHandle: CModuleAsyncFS.FileHandle | undefined;
        let active: Promise<void> | undefined;

        const closeFifo = async (): Promise<void> => {
            const handle = fifoHandle;
            if (!handle) return;
            fifoHandle = undefined;
            await handle.close().catch(() => {});
        };

        return new ReadableStream<Uint8Array<ArrayBuffer>>({
            pull: async controller => {
                if (cancelled) return;
                try {
                    if (!range) {
                        const stat = wrapSyncFs(() => fs.fstat(fd), 'fstat', `fd:${fd}`);
                        range = this.#resolveRange(stat.isFIFO ? Infinity : stat.size);
                        if (stat.isFIFO) {
                            try {
                                fifoHandle = asyncfs.createFrom(fd);
                            } catch (error) {
                                throw normalizeErrnoError(error, 'fstat', `fd:${fd}`);
                            }
                        } else {
                            position = range.start;
                        }
                    }
                    if (fifoHandle) {
                        const handle = fifoHandle;
                        active = (async () => {
                            try {
                                while (!cancelled && position < range!.end) {
                                    const buffer = new Uint8Array(Math.min(BUN_FILE_CHUNK_SIZE, range!.end - position));
                                    const count = await handle.read(buffer);
                                    if (cancelled) return;
                                    if (count === null || count <= 0) break;
                                    const sourceStart = position;
                                    position += count;
                                    const from = Math.min(count, Math.max(0, range!.start - sourceStart));
                                    const to = Math.min(count, range!.end - sourceStart);
                                    if (to > from) {
                                        controller.enqueue(buffer.slice(from, to));
                                        return;
                                    }
                                }
                                await closeFifo();
                                if (!cancelled) controller.close();
                            } catch (error) {
                                await closeFifo();
                                if (!cancelled) controller.error(normalizeErrnoError(error, 'read', `fd:${fd}`));
                            }
                        })();
                        await active;
                        return;
                    }
                    if (position >= range.end) {
                        controller.close();
                        return;
                    }
                    const buffer = new Uint8Array(Math.min(BUN_FILE_CHUNK_SIZE, range.end - position));
                    const count = wrapSyncFs(() => fs.pread(fd, buffer, position), 'read', `fd:${fd}`);
                    if (count <= 0) {
                        controller.close();
                        return;
                    }
                    position += count;
                    controller.enqueue(buffer.slice(0, count));
                } catch (error) {
                    controller.error(error);
                }
            },
            async cancel() {
                cancelled = true;
                try {
                    fifoHandle?.cancelRead();
                } catch {
                    // The read may have reached EOF and closed its duplicate.
                }
                await active;
                await closeFifo();
            },
        });
    }

    exists(): Promise<boolean> {
        const backing = fileBackings.get(this);
        if (backing === undefined) {
            assertBlobReceiver(this);
            return Promise.resolve(true);
        }
        if (backing.kind === 'fd') {
            try {
                const stat = fs.fstat(backing.fd);
                return Promise.resolve(stat.isFile || stat.isFIFO);
            } catch {
                return Promise.resolve(false);
            }
        }
        return asyncfs.stat(backing.path).then(
            stat => stat.isFile || stat.isFIFO,
            () => false,
        );
    }

    stat(): Promise<BunFileStats> {
        if (this.#backing.kind === 'path') return nodeStat(this.#backing.path) as Promise<BunFileStats>;
        try {
            const fd = this.#backing.fd;
            return Promise.resolve(toNodeStat(wrapSyncFs(() => fs.fstat(fd), 'fstat', `fd:${fd}`)) as BunFileStats);
        } catch (error) {
            return Promise.reject(error);
        }
    }

    unlink(): Promise<void> {
        if (this.#backing.kind === 'path') return nodeUnlink(this.#backing.path);
        const error = Object.assign(
            new TypeError('Is not possible to unlink a file descriptor'),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );
        // Bun 1.4.4 resolves this Error value instead of rejecting it.
        return Promise.resolve(error as unknown as void);
    }

    delete(): Promise<void> {
        return this.unlink();
    }

    slice(begin?: number, end?: number, contentType?: string): BunFile;
    slice(begin?: number, contentType?: string): BunFile;
    slice(contentType?: string): BunFile;
    slice(beginOrType?: number | string, endOrType?: number | string, type: string | undefined = undefined): BunFile {
        if (!fileBackings.has(this)) {
            return Reflect.apply(blobSlice, this, arguments) as BunFile;
        }
        if (this.#isKnownEmptySlice()) return new BunFile(this.#backing, EMPTY_CONTENT_TYPE, this.#slices);
        let begin: number | undefined;
        let end: number | undefined;
        let contentType: string | undefined;
        if (typeof beginOrType === 'string') {
            contentType = beginOrType;
        } else {
            if (typeof beginOrType === 'number') begin = beginOrType;
            if (typeof endOrType === 'string') contentType = endOrType;
            else {
                if (typeof endOrType === 'number') end = endOrType;
                if (typeof type === 'string') contentType = type;
            }
        }
        if (this.#backing.kind === 'fd') {
            if (
                (begin !== undefined && Number.isFinite(begin) && begin < 0) ||
                (end !== undefined && Number.isFinite(end) && end < 0)
            ) {
                throw new TypeError('Negative slices of Bun.file(fd) are unsupported by this runtime');
            }
            if (begin === -Infinity) begin = 0;
            if (end === -Infinity) end = 0;
        }
        return new BunFile(
            this.#backing,
            resolveSliceContentType(this.#contentType, contentType),
            [...this.#slices, { begin: toInteger(begin ?? 0), end: end === undefined ? undefined : toInteger(end) }],
        );
    }

    /**
     * Serve-route protocol hook: describes this file as a static route target
     * (see serve-routes.ts). The existence probe is a synchronous stat so the
     * route table can decide 404 behavior at registration time.
     */
    [bunFileServeSymbol](): { path: string; exists: boolean; contentType: string; stream(): ReadableStream<Uint8Array<ArrayBuffer>> } {
        if (this.#backing.kind === 'fd') {
            throw new TypeError('Bun.file(fd) cannot be used as a static path route');
        }
        let exists = false;
        try {
            const stat = fs.stat(this.#backing.path);
            exists = stat.isFile === true || stat.isFIFO === true;
        } catch {
            exists = false;
        }
        return { path: this.#backing.path, exists, contentType: this.#contentType.value, stream: () => this.stream() };
    }

    async write(data: BunFileWriteInput, options?: { highWaterMark?: number }): Promise<number> {
        if (options != null && !isObject(options)) {
            throw new TypeError('Bun.file.write: options must be an object');
        }
        // Bun accepts but ignores unrecognized options on this method.
        const bodyInput = bodyInputOf(data);
        if (bodyInput?.kind === 'Request') {
            if (bodyInput.bodyUsed || bodyInput.body?.locked) {
                throw new TypeError('Bun.file.write: Request body is already used or locked');
            }
            if (bodyInput.body) {
                return this.#backing.kind === 'path'
                    ? writeStream(this.#backing.path, bodyInput.body, {})
                    : writeBorrowedStream(this.#backing.fd, bodyInput.body);
            }
            return write(this, '');
        }
        if (isReadableStream(data)) {
            return this.#backing.kind === 'path'
                ? writeStream(this.#backing.path, data, {})
                : writeBorrowedStream(this.#backing.fd, data);
        }
        if (data == null) throw new TypeError('Bun.file.write: missing input');
        if (typeof data !== 'string' && !arrayIsArray(data) && !arrayBufferIsView(data) && !isArrayBufferLike(data)
            && !isBlob(data) && bodyInput?.kind !== 'Response') {
            return write(this, stringifyWriteInput(data));
        }
        return write(this, data as BunWriteInput);
    }
}

const bunFileBytes = BunFile.prototype[blobBytesSymbol];

export function readBunFileBytes(value: BunFileLike): Uint8Array<ArrayBuffer> {
    if (!isBunFile(value)) throw new TypeError('Expected BunFile');
    return Reflect.apply(bunFileBytes, value, []);
}

for (const property of [
    'name', 'type', 'size', 'lastModified',
    'slice', 'stream', 'bytes', 'arrayBuffer', 'text', 'formData', 'json',
    'exists', 'stat', 'unlink', 'delete', 'write', 'writer',
] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(BunFile.prototype, property)!;
    Object.defineProperty(BunFile.prototype, property, {
        ...descriptor,
        enumerable: true,
        configurable: false,
    });
}

function destinationPath(value: unknown): string {
    if (isBunFile(value)) {
        const backing = fileBackings.get(value)!;
        if (backing.kind === 'fd') {
            throw new TypeError('Bun.file(fd) is not a path destination');
        }
        return backing.path;
    }
    return pathFromValue(value);
}

async function inputBytes(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
    if (typeof value === 'string') {
        return arrayBufferBackedBytes(engine.encodeString(sanitizeSurrogates(value)));
    }
    if (arrayBufferIsView(value) || isArrayBufferLike(value)) return toArrayBufferBytes(value);
    if (arrayIsArray(value)) {
        if (engine.isProxy(value)) {
            return arrayBufferBackedBytes(engine.encodeString(sanitizeSurrogates(stringifyWriteInput(value))));
        }
        const chunks: Uint8Array[] = [];
        const length = value.length;
        for (let index = 0; index < length; index++) {
            const part: unknown = value[index];
            if (part == null || isBunFile(part)) continue;
            let bytes: Uint8Array;
            if (arrayBufferIsView(part) || isArrayBufferLike(part)) {
                bytes = toArrayBufferBytes(part);
            } else {
                if (typeof part === 'symbol') throw new TypeError('Cannot convert a symbol to a string');
                bytes = (isObject(part) ? blobBytesOf(part) : undefined)
                    ?? engine.encodeString(sanitizeSurrogates(stringifyWriteInput(part)));
            }
            if (bytes.byteLength > 0) chunks.push(bytes);
        }
        return concatChunks(chunks);
    }
    if (isReadableStream(value)) {
        throw new TypeError('Bun.write: ReadableStream input is not supported by this runtime');
    }
    throw new TypeError('Bun.write: unsupported input type');
}

function normalizeWriteInput(value: unknown): unknown {
    if (typeof value !== 'object' || value === null || arrayIsArray(value)
        || arrayBufferIsView(value) || isArrayBufferLike(value)) return value;
    return stringifyWriteInput(value);
}

async function writeBytes(handle: CModuleAsyncFS.FileHandle, bytes: Uint8Array<ArrayBuffer>): Promise<number> {
    let written = 0;
    while (written < bytes.byteLength) {
        const chunk = bytes.subarray(written, written + BUN_FILE_CHUNK_SIZE);
        const count = await handle.write(chunk);
        if (count <= 0) throw new Error('Bun.write: filesystem write made no progress');
        written += count;
    }
    return written;
}

function writeBorrowedBytes(fd: number, bytes: Uint8Array<ArrayBuffer>): number {
    let written = 0;
    while (written < bytes.byteLength) {
        const count = wrapSyncFs(
            () => fs.write(fd, bytes.subarray(written, written + BUN_FILE_CHUNK_SIZE)),
            'write',
            `fd:${fd}`,
        );
        if (count <= 0) throw new Error('Bun.write: filesystem write made no progress');
        written += count;
    }
    return written;
}

async function writeBorrowedStream(fd: number, stream: ReadableStream): Promise<number> {
    const reader = stream.getReader();
    let written = 0;
    try {
        while (true) {
            const next = await reader.read();
            if (next.done) break;
            written += writeBorrowedBytes(fd, await inputBytes(next.value));
        }
        return written;
    } catch (error) {
        await reader.cancel(error).catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }
}

async function writeStream(
    destination: string | number,
    stream: ReadableStream,
    options: BunFileWriteOptions,
): Promise<number> {
    const reader = stream.getReader();
    let stage: CModuleAsyncFS.FileHandle | undefined;
    try {
        if (typeof destination === 'string' && options.createPath !== false) {
            await ensureDirectory(dirname(destination));
        }
        // Stage before truncating a path or writing an aliased descriptor so
        // input reads cannot be disrupted, while keeping memory bounded.
        stage = await asyncfs.mkstemp(join(os.tmpDir, `cno-bun-write-${os.pid}-XXXXXX`));
        let written = 0;
        while (true) {
            const next = await reader.read();
            if (next.done) break;
            const bytes = await inputBytes(next.value);
            written += await writeBytes(stage, bytes);
        }

        const target = typeof destination === 'string'
            ? await asyncfs.open(destination, 'w', options.mode)
            : destination;
        try {
            let position = 0;
            while (position < written) {
                const buffer = new Uint8Array(Math.min(BUN_FILE_CHUNK_SIZE, written - position));
                const count = await stage.read(buffer, position);
                if (count === null || count <= 0) throw new Error('Bun.write: staged input ended unexpectedly');
                if (typeof target === 'number') writeBorrowedBytes(target, buffer.subarray(0, count));
                else await writeBytes(target, buffer.subarray(0, count));
                position += count;
            }
        } finally {
            if (typeof target !== 'number') await target.close();
        }
        return written;
    } catch (error) {
        await reader.cancel(error).catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
        if (stage) {
            const stagePath = stage.path;
            await stage.close().catch(() => {});
            if (stagePath !== undefined) await asyncfs.unlink(stagePath).catch(() => {});
        }
    }
}

/**
 * Stream a Request body into a fixed stdio descriptor chunk by chunk. Unlike
 * file destinations there is no staging file or truncation: each read chunk is
 * written through immediately, and a mid-stream failure cancels the body.
 */
async function writeStdioStream(stdio: StdioFile, stream: ReadableStream): Promise<number> {
    const reader = stream.getReader();
    let written = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            written += await stdio.write(value as string | ArrayBufferView | ArrayBufferLike | Blob);
        }
        return written;
    } catch (error) {
        await reader.cancel(error).catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }
}

export async function write(
    destination: string | URL | number | BunFile | StdioFile,
    input: BunWriteInput,
    options?: BunFileWriteOptions,
): Promise<number> {
    const stdio = stdioDestination(destination);
    if (stdio) {
        const bodyInput = bodyInputOf(input);
        if (bodyInput?.kind === 'Request') {
            if (bodyInput.bodyUsed || bodyInput.body?.locked) {
                throw new TypeError('Bun.write: Request body is already used or locked');
            }
            // Bodyless Requests truncate files; for pipes they simply write nothing.
            if (!bodyInput.body) return 0;
            return writeStdioStream(stdio, bodyInput.body);
        }
        // mode/createPath are file-path concepts; Bun ignores them for pipes.
        if (bodyInput?.kind === 'Response' || isReadableStream(input)) {
            throw new TypeError('Bun.write: Response and ReadableStream input is not supported for stdio files');
        }
        if (arrayIsArray(input)) return stdio.write(await inputBytes(input));
        return stdio.write(input as string | ArrayBufferView | ArrayBufferLike | Blob);
    }
    const backing = isBunFile(destination) ? fileBackings.get(destination)! : undefined;
    let borrowedFd: number | undefined;
    if (typeof destination === 'number') {
        validateFd(destination);
        borrowedFd = destination;
    } else if (backing?.kind === 'fd') {
        borrowedFd = backing.fd;
    }
    if (borrowedFd !== undefined) {
        // mode/createPath are path concepts; Bun ignores them for a borrowed fd.
        const bodyInput = bodyInputOf(input);
        if (bodyInput) {
            if (bodyInput.bodyUsed || bodyInput.body?.locked) {
                throw new TypeError(`Bun.write: ${bodyInput.kind} body is already used or locked`);
            }
            return bodyInput.body ? writeBorrowedStream(borrowedFd, bodyInput.body) : 0;
        }
        if (isBlob(input)) {
            const source = isBunFile(input) ? fileBackings.get(input) : undefined;
            if (source?.kind === 'fd' && source.fd === borrowedFd) {
                return writeStream(borrowedFd, blobInputStream(input), {});
            }
            return writeBorrowedStream(borrowedFd, blobInputStream(input));
        }
        if (isReadableStream(input)) return writeBorrowedStream(borrowedFd, input);
        const bytes = await inputBytes(normalizeWriteInput(input));
        return writeBorrowedBytes(borrowedFd, bytes);
    }
    const path = destinationPath(destination);
    const parsed = validateWriteOptions(options);
    const bodyInput = bodyInputOf(input);
    if (bodyInput) {
        if (bodyInput.bodyUsed || bodyInput.body?.locked) {
            throw new TypeError(`Bun.write: ${bodyInput.kind} body is already used or locked`);
        }
        if (bodyInput.body) return writeStream(path, bodyInput.body, parsed);
    } else if (isBlob(input)) {
        return writeStream(path, blobInputStream(input), parsed);
    } else if (isReadableStream(input)) {
        return writeStream(path, input, parsed);
    }
    const bytes = bodyInput
        ? new Uint8Array(0)
        : await inputBytes(normalizeWriteInput(input));

    if (parsed.createPath !== false) await ensureDirectory(dirname(path));
    const handle = await asyncfs.open(path, 'w', parsed.mode);
    try {
        return await writeBytes(handle, bytes);
    } finally {
        await handle.close();
    }
}

export function file(
    path: string | URL | number | ArrayBufferLike | Uint8Array<ArrayBufferLike> | DataView<ArrayBufferLike>,
    options?: BlobPropertyBag,
): BunFile {
    const parsed = parseFileOptions(options);
    if (typeof path === 'number') {
        validateFd(path);
        return new BunFile({ kind: 'fd', fd: path }, resolveFileContentType(undefined, parsed.type));
    }
    if (isBunBytePath(path)) {
        const bytes = toArrayBufferBytes(path);
        if (bytes.byteLength === 0) {
            throw bytePathError("Invalid path buffer: can't be empty", 'ERR_INVALID_ARG_TYPE');
        }
        if (bytes.includes(0)) {
            throw bytePathError(
                "The argument 'path' must be a string, Uint8Array, or URL without null bytes.",
                'ERR_INVALID_ARG_VALUE',
            );
        }
        // Host filesystem paths are strings, so arbitrary non-UTF-8 names cannot round-trip.
        // Native validation keeps the fatal-decode semantics without TextDecoder.
        if (!algorithm.bytesIsUtf8(bytes)) {
            throw bytePathError(
                'Bun.file byte paths must contain valid UTF-8 in this runtime.',
                'ERR_INVALID_ARG_VALUE',
            );
        }
        const localPath = engine.decodeString(bytes);
        return new BunFile({ kind: 'path', path: localPath }, resolveFileContentType(localPath, parsed.type));
    }
    const localPath = pathFromValue(path);
    return new BunFile({ kind: 'path', path: localPath }, resolveFileContentType(localPath, parsed.type));
}
