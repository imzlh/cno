/**
 * fs module internal helpers split out of utils.ts. Keep this file under
 * ~30KB: the Sucrase fallback transform is super-linear in file size, and a
 * single 53KB utils.ts made every --no-oxc graph spin for minutes.
 */

import {
    Dirent,
    asfs,
    decodeBuffer,
    dirClosedError,
    engine,
    errorFromUnknown,
    fs,
    isDirectory,
    isDirectorySync,
    joinWalk,
    makeAbortError,
    modeToNumber,
    nativeCrypto,
    needsResolve,
    normalizeRwArgs,
    prepareWalkRoot,
    timePairToUnixMs,
    toNodeDirent,
    toNodeStat,
    toUint8Array,
    toWalkEntry,
    type DirEntryWithParent,
    type LinkWalkPolicy,
    type Mode,
    type PathLike,
    type TimeLike,
    walkReadDir,
} from './utils';
import { fileURLToPath } from '../url';
import { Buffer } from '../buffer';
import path from '../path';
import { arrayBufferBackedBytes, concatChunks } from '../_internal/buffer';
import { normalizeErrnoError } from '../_internal/errno';
import { withCode } from '../_internal/errors';
import { validateAbortSignal } from '../util/dgram-validate';
import { errorCode, matchesErrnoCode } from '../../utils/errno';
import { wrapSync } from './errno-fix';
import { sysPath } from './syspath';

const timers = import.meta.use('timers');

const { join } = path;

export function readDirEntriesSync(
    pathStr: string,
    recursive = false,
    prefix = '',
    policy: LinkWalkPolicy = 'follow',
): DirEntryWithParent[] {
    const out: DirEntryWithParent[] = [];
    const pending: string[] = [prefix];
    const root = prepareWalkRoot(pathStr);

    while (pending.length > 0) {
        const rel = pending.shift() as string;
        const absDir = rel ? joinWalk(root, rel) : root;
        for (const entry of walkReadDir(absDir)) {
            const relativePath = rel ? joinWalk(rel, entry.name) : entry.name;
            out.push(toWalkEntry(entry, relativePath, absDir));
            if (!recursive) continue;
            const descend = entry.isDirectory
                ? true
                : policy === 'follow' && needsResolve(entry) && isDirectorySync(joinWalk(absDir, entry.name));
            if (descend) pending.push(relativePath);
        }
    }
    return out;
}

export async function readDirEntries(
    pathStr: string,
    recursive = false,
    prefix = '',
    policy: LinkWalkPolicy = 'follow',
): Promise<DirEntryWithParent[]> {
    const out: DirEntryWithParent[] = [];
    const pending: string[] = [prefix];
    const root = prepareWalkRoot(pathStr);

    while (pending.length > 0) {
        const rel = pending.shift() as string;
        const absDir = rel ? joinWalk(root, rel) : root;

        // Drain and close the handle before any stat, so the resolve step never straddles it.
        const level: DirEntryWithParent[] = [];
        const dirHandle = await asfs.readDir(sysPath(absDir));
        try {
            for await (const entry of dirHandle) {
                const relativePath = rel ? joinWalk(rel, entry.name) : entry.name;
                level.push(toWalkEntry(entry, relativePath, absDir));
            }
        } finally {
            await dirHandle.close();
        }

        for (const entry of level) {
            out.push(entry);
            if (!recursive) continue;
            const descend = entry.isDirectory
                ? true
                : policy === 'follow' && needsResolve(entry) && await isDirectory(joinWalk(absDir, entry.name));
            if (descend) pending.push(entry.relativePath);
        }
    }
    return out;
}

export interface Directory {
    path: string;
    read(callback: (err: NodeJS.ErrnoException | null, dirent: Dirent | null) => void): void;
    read(): Promise<Dirent | null>;
    readSync(): Dirent | null;
    close(callback: (err: NodeJS.ErrnoException | null) => void): void;
    close(): Promise<void>;
    closeSync(): void;
    [Symbol.asyncDispose](): Promise<void>;
    [Symbol.dispose](): void;
    [Symbol.asyncIterator](): AsyncIterableIterator<Dirent>;
}

export class Dir implements Directory {
    path: string;
    private entries: DirEntryWithParent[];
    private index = 0;
    private closed = false;
    private closePromise: Promise<void> | null = null;

    constructor(path: PathLike, recursive = false) {
        const pathStr = pathToString(path);
        this.path = pathStr;
        // `opendir` uses the strict gate and never walks a junction or directory symlink.
        this.entries = wrapSync(
            () => readDirEntriesSync(pathStr, recursive, '', 'strict'),
            'opendir',
            pathStr,
        );
    }

    read(callback: (err: NodeJS.ErrnoException | null, dirent: Dirent | null) => void): void;
    read(): Promise<Dirent | null>;
    read(callback?: (err: NodeJS.ErrnoException | null, dirent: Dirent | null) => void): Promise<Dirent | null> | void {
        if (callback) {
            queueMicrotask(() => {
                let entry: Dirent | null;
                try {
                    entry = this.readSync();
                } catch (err) {
                    callback(errorFromUnknown(err), null);
                    return;
                }
                callback(null, entry);
            });
            return;
        }
        return Promise.resolve().then(() => this.readSync());
    }

    readSync(): Dirent | null {
        if (this.closed) throw dirClosedError();
        if (this.index >= this.entries.length) return null;
        const entry = this.entries[this.index++];
        // parentPath is the containing directory, which for a recursive walk is
        // a descendant of this.path rather than this.path itself.
        return toNodeDirent(entry.name, entry, entry.parentPath);
    }

    close(callback: (err: NodeJS.ErrnoException | null) => void): void;
    close(): Promise<void>;
    close(callback?: (err: NodeJS.ErrnoException | null) => void): Promise<void> | void {
        let promise: Promise<void>;
        if (this.closed || this.closePromise) {
            promise = Promise.reject(dirClosedError());
        } else {
            promise = Promise.resolve().then(() => {
                if (!this.closed) this.closeSync();
            });
            this.closePromise = promise;
        }
        if (!callback) return promise;
        promise.then(
            () => callback(null),
            error => callback(errorFromUnknown(error)),
        );
    }

    closeSync(): void {
        if (this.closed) throw dirClosedError();
        this.closed = true;
        this.entries = [];
        this.closePromise ??= Promise.resolve();
    }

    [Symbol.asyncIterator](): AsyncIterableIterator<Dirent> {
        return directoryIterator(this);
    }

    [Symbol.asyncDispose](): Promise<void> {
        return this.closePromise ?? this.close();
    }

    [Symbol.dispose](): void {
        if (!this.closed && !this.closePromise) this.closeSync();
    }
}

function directoryIterator(dir: Pick<Directory, 'read' | 'close'>): AsyncIterableIterator<Dirent> {
    return {
        async next() {
            const entry = await dir.read();
            if (entry === null) return { done: true, value: undefined };
            return { done: false, value: entry };
        },
        async return() {
            try { await dir.close(); } catch { /* already closed */ }
            return { done: true, value: undefined };
        },
    } as AsyncIterableIterator<Dirent>;
}

function createAsyncDirectory(
    pathStr: string,
    next: (closed: boolean) => Promise<Dirent | null>,
    closeHandle: () => Promise<void>,
    closeHandleSync: () => void,
): Directory {
    let closed = false;
    let closePromise: Promise<void> | null = null;

    function read(): Promise<Dirent | null>;
    function read(callback: (err: NodeJS.ErrnoException | null, dirent: Dirent | null) => void): void;
    function read(callback?: (err: NodeJS.ErrnoException | null, dirent: Dirent | null) => void): Promise<Dirent | null> | void {
        if (!callback) return next(closed);
        next(closed).then(
            value => callback(null, value),
            error => callback(errorFromUnknown(error), null),
        );
    }
    function closeHandleOnce(): Promise<void> {
        if (closed) return Promise.reject(dirClosedError());
        closed = true;
        closePromise = closeHandle();
        return closePromise;
    }
    function close(): Promise<void>;
    function close(callback: (err: NodeJS.ErrnoException | null) => void): void;
    function close(callback?: (err: NodeJS.ErrnoException | null) => void): Promise<void> | void {
        if (!callback) return closeHandleOnce();
        closeHandleOnce().then(
            () => callback(null),
            error => callback(errorFromUnknown(error)),
        );
    }

    const dir: Directory = {
        path: pathStr,
        read,
        readSync(): Dirent | null {
            throw new Error('readSync is not supported in async opendir');
        },
        close,
        closeSync(): void {
            if (closed) throw dirClosedError();
            try {
                closeHandleSync();
            } catch (error) {
                if (matchesErrnoCode(error, 'EBUSY')) {
                    throw withCode(new Error('Cannot do synchronous work on directory handle with concurrent asynchronous operations'), 'ERR_DIR_CONCURRENT_OPERATION');
                }
                throw error;
            }
            closed = true;
            closePromise = Promise.resolve();
        },
        [Symbol.asyncDispose](): Promise<void> {
            return closePromise ?? closeHandleOnce();
        },
        [Symbol.dispose](): void {
            if (!closed) this.closeSync();
        },
        [Symbol.asyncIterator](): AsyncIterableIterator<Dirent> {
            return directoryIterator(dir);
        },
    };
    return dir;
}

// Flag parsing

/**
 * Whitespace validation is load-bearing (docs/node-internals.md#fs-open-flags).
 */
const VALID_OPEN_FLAGS = new Set([
    'r', 'rs', 'sr', 'r+', 'rs+', 'sr+',
    'w', 'wx', 'xw', 'w+', 'wx+', 'xw+',
    'a', 'ax', 'xa', 'a+', 'ax+', 'xa+', 'as', 'as+',
]);

export function parseFlags(flag?: string | number): CModuleFS.OpenFlags | string {
    if (flag === undefined || flag === null) return 'r';
    // Numeric flags are O_* bitmasks and are passed through untouched.
    if (typeof flag === 'number') return flag;
    if (typeof flag === 'string' && VALID_OPEN_FLAGS.has(flag)) {
        return flag as CModuleFS.OpenFlags;
    }
    throw Object.assign(
        new TypeError(`The value of "flags" is invalid. Received ${JSON.stringify(flag)}`),
        { code: 'ERR_INVALID_ARG_VALUE' },
    );
}

// Path handling

export function pathToString(path: string | URL | Uint8Array): string {
    if (typeof path === 'string') {
        // process file URL
        if (/^file:\/\//i.test(path)) {
            const localPath = fileURLToPath(path);
            return localPath;
        }
        // process Windows absolute path
        if (process.platform === 'win32' && /^\/[A-Za-z]{1,2}:[\\/]/.test(path)) {
            return path.slice(1);
        }
        return path;
    }
    if (path == null) {
        throw Object.assign(
            new TypeError('The "path" argument must be of type string or an instance of Buffer or URL.'),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );
    }
    if (path instanceof Uint8Array) {
        return engine.decodeString(arrayBufferBackedBytes(path));
    }
    if (path instanceof URL) {
        return fileURLToPath(path);
    }
    throw Object.assign(
        new TypeError('The "path" argument must be of type string or an instance of Buffer or URL.'),
        { code: 'ERR_INVALID_ARG_TYPE' },
    );
}

export function splitPathOrFd(path: PathLike | number): { fd: number } | { path: string } {
    if (typeof path === 'number') return { fd: path };
    return { path: pathToString(path) };
}

// Recursive deletion — use lstat so symlink-to-dir unlinks the link only.

/**
 * Remove a symlink. Windows cannot DeleteFile() a directory symlink or
 * junction — that needs RemoveDirectory() — and which one applies is not
 * knowable from lstat alone, so try the file path first and fall back.
 */
function unlinkLinkSync(targetPath: string): void {
    try {
        fs.unlink(targetPath);
    } catch (e) {
        try {
            fs.rmdir(targetPath);
        } catch {
            throw e;
        }
    }
}

export function removeRecursiveSync(targetPath: string): void {
    const stats = fs.lstat(targetPath);

    if (stats.isDirectory && !stats.isSymbolicLink) {
        const items = fs.readdir(targetPath);
        for (const item of items) {
            removeRecursiveSync(join(targetPath, item));
        }
        fs.rmdir(targetPath);
    } else if (stats.isSymbolicLink) {
        unlinkLinkSync(targetPath);
    } else {
        fs.unlink(targetPath);
    }
}

/** Node's rimraf retry codes (`internal/fs/rimraf` `retryErrorCodes`). */
const RETRY_ERROR_CODES = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);

/**
 * Async rm only: Node's rmSync accepts the retry options and ignores them.
 * `fn` must produce string `code`s already (raw asyncfs errors carry a numeric errno).
 */
export async function retryOnBusy(
    fn: () => Promise<void>,
    maxRetries?: number,
    retryDelay?: number,
): Promise<void> {
    const limit = typeof maxRetries === 'number' && maxRetries > 0 ? maxRetries : 0;
    const delayUnit = typeof retryDelay === 'number' ? retryDelay : 100;

    for (let attempt = 0; ; attempt++) {
        try {
            await fn();
            return;
        } catch (e) {
            const code = errorCode(e);
            if (attempt >= limit || typeof code !== 'string' || !RETRY_ERROR_CODES.has(code)) throw e;
            // Node: retries++ happens before the multiply, so the first wait is
            // 1*retryDelay, not 0.
            const delay = (attempt + 1) * delayUnit;
            if (delay > 0) await new Promise<void>(res => { timers.setTimeout(res, delay); });
        }
    }
}

async function unlinkLinkAsync(targetPath: string): Promise<void> {
    try {
        await asfs.unlink(targetPath);
    } catch (e) {
        try {
            await asfs.rmdir(targetPath);
        } catch {
            throw e;
        }
    }
}

export async function removeRecursive(targetPath: string): Promise<void> {
    const stats = await asfs.lstat(targetPath);

    if (stats.isDirectory && !stats.isSymbolicLink) {
        const dirHandle = await asfs.readDir(targetPath);
        try {
            for await (const entry of dirHandle) {
                await removeRecursive(join(targetPath, entry.name));
            }
        } finally {
            await dirHandle.close();
        }
        await asfs.rmdir(targetPath);
    } else if (stats.isSymbolicLink) {
        await unlinkLinkAsync(targetPath);
    } else {
        await asfs.unlink(targetPath);
    }
}

// Recursive directory creation

function splitMkdirPath(pathStr: string): { root: string; parts: string[] } {
    const windows = process.platform === 'win32';
    const normalized = windows ? pathStr.replace(/\\/g, '/') : pathStr;
    const split = (rest: string): string[] => rest.split('/').filter(Boolean);

    if (windows) {
        const verbatim = normalized.match(/^\/\/([?.])\//);
        if (verbatim) {
            const prefix = verbatim[0];
            const body = normalized.slice(prefix.length);
            const unc = body.match(/^UNC\/[^/]+\/[^/]+/i);
            if (unc) return { root: `${prefix}${unc[0]}/`, parts: split(body.slice(unc[0].length)) };
            const drive = body.match(/^[A-Za-z]:(?:\/|$)/);
            if (drive) return { root: `${prefix}${drive[0].replace(/\/?$/, '/')}`, parts: split(body.slice(drive[0].length)) };
            return { root: normalized, parts: [] };
        }

        const unc = normalized.match(/^\/\/[^/]+\/[^/]+/);
        if (unc) return { root: `${unc[0]}/`, parts: split(normalized.slice(unc[0].length)) };

        const drive = normalized.match(/^[A-Za-z]:(?:\/|$)/);
        if (drive) return { root: `${drive[0].replace(/\/?$/, '/')}`, parts: split(normalized.slice(drive[0].length)) };

        const driveRelative = normalized.match(/^[A-Za-z]:/);
        if (driveRelative) return { root: driveRelative[0], parts: split(normalized.slice(driveRelative[0].length)) };
    }

    if (normalized.startsWith('/')) return { root: '/', parts: split(normalized.slice(1)) };
    return { root: '', parts: split(normalized) };
}

function appendMkdirPart(base: string, part: string): string {
    if (!base) return part;
    if (process.platform === 'win32' && /^[A-Za-z]:$/.test(base)) return `${base}${part}`;
    if (base.endsWith('/')) return `${base}${part}`;
    return `${base}/${part}`;
}

function* mkdirPathParents(pathStr: string): Generator<string> {
    const normalized = path.normalize(pathStr);
    const { root, parts } = splitMkdirPath(normalized);
    let current = root;
    for (const part of parts) {
        if (part === '.') continue;
        current = appendMkdirPart(current, part);
        if (part !== '..') yield current;
    }
}

function enotdirError(current: string): NodeJS.ErrnoException {
    const err = new Error(`ENOTDIR: not a directory, mkdir '${current}'`) as NodeJS.ErrnoException;
    err.code = 'ENOTDIR';
    err.syscall = 'mkdir';
    err.path = current;
    return err;
}

/**
 * Returns the first directory actually created, or undefined when all existed.
 * Node returns the namespaced form (`\\?\D:\a\b`), hence the `sysPath` conversion below.
 */
export function mkdirRecursiveSync(pathStr: string, mode?: number): string | undefined {
    let firstCreated: string | undefined;

    for (const current of mkdirPathParents(pathStr)) {
        if (fs.exists(current)) {
            if (!fs.stat(current).isDirectory) throw enotdirError(current);
            continue;
        }
        try {
            fs.mkdir(current, mode);
            if (firstCreated === undefined) firstCreated = current;
        } catch (e) {
            // Concurrent create: ok only if the path is now a directory.
            if (!isDirectorySync(current)) throw e;
        }
    }
    return firstCreated === undefined ? undefined : sysPath(firstCreated);
}

export async function mkdirRecursive(pathStr: string, mode?: number): Promise<string | undefined> {
    let firstCreated: string | undefined;

    for (const current of mkdirPathParents(pathStr)) {
        try {
            const stat = await asfs.stat(current);
            if (!stat.isDirectory) throw enotdirError(current);
            continue;
        } catch (e) {
            if (matchesErrnoCode(e, 'ENOTDIR')) throw e;
        }
        try {
            await asfs.mkdir(current, mode);
            if (firstCreated === undefined) firstCreated = current;
        } catch (e) {
            if (!(await isDirectory(current))) throw e;
        }
    }
    return firstCreated === undefined ? undefined : sysPath(firstCreated);
}

/** Exists so `handle.constructor.name` is 'FileHandle' and `instanceof` works. */
class FileHandle {}

export function createFileHandle(fd: number, handle: CModuleAsyncFS.FileHandle) {
    let closed = false;
    let references = 1;
    let closeRequested = false;
    let resolveClose!: () => void;
    let rejectClose!: (error: unknown) => void;
    const closePromise = new Promise<void>((resolve, reject) => {
        resolveClose = resolve;
        rejectClose = reject;
    });

    function release(): void {
        if (--references !== 0) return;
        closed = true;
        fileHandle.fd = -1;
        try {
            void handle.close().then(resolveClose, error => {
                rejectClose(normalizeErrnoError(error, 'close'));
            });
        } catch (error) {
            rejectClose(normalizeErrnoError(error, 'close'));
        }
    }

    function runOperation<T>(syscall: string, operation: () => Promise<T>): Promise<T> {
        if (closed) {
            const error = new Error('EBADF: bad file descriptor') as NodeJS.ErrnoException;
            error.code = 'EBADF';
            error.syscall = syscall;
            return Promise.reject(error);
        }
        // Reserve before an async function's Promise INIT hook can re-enter.
        references++;
        return executeOperation(operation);
    }

    async function executeOperation<T>(operation: () => Promise<T>): Promise<T> {
        try {
            return await operation();
        } finally {
            release();
        }
    }

    /**
     * Native calls must stay wrapped: an unwrapped rejection carries the raw UV number as
     * `code`, which fails every string `err.code` comparison.
     */
    async function native<T>(syscall: string, op: () => Promise<T>): Promise<T> {
        try {
            return await op();
        } catch (e) {
            throw normalizeErrnoError(e, syscall);
        }
    }

    async function writeAll(data: Uint8Array<ArrayBuffer>, position?: number | null, signal?: AbortSignal): Promise<number> {
        let total = 0;
        let currentPosition = position;
        while (total < data.length) {
            if (signal?.aborted) throw makeAbortError(signal);
            const chunk = data.subarray(total);
            const written = await native('write', () => handle.write(chunk, currentPosition ?? undefined));
            if (written <= 0) break;
            total += written;
            if (currentPosition != null) currentPosition += written;
        }
        return total;
    }

    function writeFile(
        data: string | Uint8Array | ArrayBuffer,
        options?: { encoding?: BufferEncoding | null; signal?: AbortSignal } | BufferEncoding,
    ): Promise<void> {
        return runOperation('writeFile', async () => {
            const encoding = typeof options === 'string' ? options : options?.encoding;
            const signal = typeof options === 'object' && options !== null ? options.signal : undefined;
            validateAbortSignal(signal, 'options.signal');
            if (signal?.aborted) throw makeAbortError(signal);
            await writeAll(toUint8Array(data, encoding), undefined, signal);
        });
    }

    const fileHandle = {
        fd,
        __proto__: FileHandle.prototype,
        read(
            bufferOrOptions?: ArrayBufferView | { buffer?: ArrayBufferView; offset?: number; length?: number; position?: number | null },
            offset?: number,
            length?: number,
            position?: number | null,
        ) {
            return runOperation('read', async () => {
                // Default reads return a Buffer, including its text toString().
                let target: ArrayBufferView;
                let opts: unknown = offset, len: unknown = length, pos: unknown = position;
                if (bufferOrOptions === undefined || bufferOrOptions === null) {
                    target = Buffer.alloc(16384);
                } else if (ArrayBuffer.isView(bufferOrOptions)) {
                    target = bufferOrOptions;
                } else {
                    const o = bufferOrOptions;
                    target = o.buffer ?? Buffer.alloc(16384);
                    opts = o.offset; len = o.length; pos = o.position;
                }
                const norm = normalizeRwArgs(target, opts, len, pos);
                const window = arrayBufferBackedBytes(norm.window);
                // Native null means offset 0; undefined preserves the current offset.
                const result = await native('read', () => handle.read(window, norm.position ?? undefined));
                return { bytesRead: result ?? 0, buffer: target };
            });
        },
        write(buffer: ArrayBufferView | string, offsetOrPosition?: unknown, lengthOrEncoding?: unknown, position?: number | null) {
            return runOperation('write', async () => {
                if (typeof buffer === 'string') {
                    const encoding = typeof lengthOrEncoding === 'string' ? (lengthOrEncoding as BufferEncoding) : undefined;
                    const data = toUint8Array(buffer, encoding);
                    const at = offsetOrPosition === null || offsetOrPosition === undefined ? null : Number(offsetOrPosition);
                    const bytesWritten = await native('write', () => handle.write(data, at ?? undefined));
                    return { bytesWritten, buffer };
                }
                const norm = normalizeRwArgs(buffer, offsetOrPosition, lengthOrEncoding, position);
                const bytes = arrayBufferBackedBytes(norm.window);
                const bytesWritten = await native('write', () => handle.write(bytes, norm.position ?? undefined));
                return { bytesWritten, buffer };
            });
        },
        close() {
            if (closed) return Promise.resolve();
            if (!closeRequested) {
                closeRequested = true;
                release();
            }
            return closePromise;
        },
        stat(options?: { bigint?: boolean }) {
            return runOperation('fstat', async () => toNodeStat(await native('fstat', () => handle.stat()), options));
        },
        sync() { return runOperation('fsync', async () => { await native('fsync', () => handle.sync()); }); },
        datasync() { return runOperation('fdatasync', async () => { await native('fdatasync', () => handle.sync(true)); }); },
        truncate(len?: number) {
            return runOperation('ftruncate', async () => { await native('ftruncate', () => handle.truncate(len ?? 0)); });
        },
        chmod(mode: Mode) {
            return runOperation('fchmod', async () => { await native('fchmod', () => handle.chmod(modeToNumber(mode))); });
        },
        chown(uid: number, gid: number) {
            return runOperation('fchown', async () => { await native('fchown', () => handle.chown(uid, gid)); });
        },
        utimes(atime: TimeLike, mtime: TimeLike) {
            return runOperation('futimes', async () => { await native('futimes', () => handle.utime(...timePairToUnixMs(atime, mtime))); });
        },
        appendFile: writeFile,
        readFile(options?: { encoding?: BufferEncoding | null; signal?: AbortSignal } | BufferEncoding) {
            return runOperation('readFile', async () => {
                const signal = typeof options === 'object' && options !== null ? options.signal : undefined;
                if (signal?.aborted) throw makeAbortError(signal);
                const st = await native('fstat', () => handle.stat());
                const chunks: Uint8Array[] = [];
                let remaining = st.size > 0 ? st.size : Number.POSITIVE_INFINITY;
                while (remaining > 0) {
                    if (signal?.aborted) throw makeAbortError(signal);
                    const size = Number.isFinite(remaining) ? Math.min(64 * 1024, remaining) : 64 * 1024;
                    const buf = new Uint8Array(size);
                    const n = await native('read', () => handle.read(buf));
                    if (n === null || n === 0) break;
                    chunks.push(buf.slice(0, n));
                    remaining -= n;
                }
                return decodeBuffer(concatChunks(chunks), typeof options === 'string' ? options : options?.encoding);
            });
        },
        writeFile,
        readv(buffers: readonly ArrayBufferView[], position?: number | null) {
            return runOperation('readv', async () => {
                if (!Array.isArray(buffers)) throw new TypeError('The "buffers" argument must be an Array');
                let bytesRead = 0;
                let currentPosition = position;
                for (const buffer of buffers) {
                    if (!ArrayBuffer.isView(buffer)) throw new TypeError('The "buffers" argument must be an ArrayBufferView[]');
                    const chunk = arrayBufferBackedBytes(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
                    if (chunk.byteLength === 0) continue;
                    const read = await native('readv', () => handle.read(chunk, currentPosition ?? undefined));
                    const count = read ?? 0;
                    bytesRead += count;
                    if (currentPosition != null) currentPosition += count;
                    if (count < chunk.byteLength) break;
                }
                return { bytesRead, buffers };
            });
        },
        writev(buffers: readonly ArrayBufferView[], position?: number | null) {
            return runOperation('writev', async () => {
                if (!Array.isArray(buffers)) throw new TypeError('The "buffers" argument must be an Array');
                let bytesWritten = 0;
                let currentPosition = position;
                for (const buffer of buffers) {
                    if (!ArrayBuffer.isView(buffer)) throw new TypeError('The "buffers" argument must be an ArrayBufferView[]');
                    const chunk = arrayBufferBackedBytes(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
                    const written = await writeAll(chunk, currentPosition);
                    bytesWritten += written;
                    if (currentPosition != null) currentPosition += written;
                }
                return { bytesWritten, buffers };
            });
        },
        [Symbol.asyncDispose]() { return this.close(); },
    };
    return fileHandle;
}

// Shared fs helpers

/** Generate a random hex string for mkdtemp (6 bytes = 12 hex chars) */
export function randomHex(): string {
    const bytes = new Uint8Array(6);
    nativeCrypto.randomFill(bytes);
    return nativeCrypto.hexEncode(bytes);
}

/** Create an async Dir object from a CModuleAsyncFS directory iterator */
export function createAsyncDir(
    pathStr: string,
    dirHandle: CModuleAsyncFS.DirHandle,
): Directory {
    let exhausted = false;

    async function readNext(closed: boolean): Promise<Dirent | null> {
        if (closed) throw dirClosedError();
        // Sticky: a second post-exhaustion native `next()` yields undefined, not null.
        if (exhausted) return null;
        const result = await dirHandle.next();
        if (result === undefined || result.done) {
            exhausted = true;
            return null;
        }
        const entry = result.value;
        return toNodeDirent(entry.name, entry, pathStr);
    }
    return createAsyncDirectory(pathStr, readNext,
        () => Promise.resolve().then(() => dirHandle.close()),
        () => dirHandle.closeSync(),
    );
}

/** `dir.path` stays the root while each `Dirent.parentPath` is its real container. */
export function createEagerAsyncDir(
    pathStr: string,
    entries: DirEntryWithParent[],
): Directory {
    let index = 0;

    async function readNext(closed: boolean): Promise<Dirent | null> {
        if (closed) throw dirClosedError();
        if (index >= entries.length) return null;
        const entry = entries[index++];
        const parentPath = entry.parentPath;
        return toNodeDirent(entry.name, entry, parentPath);
    }
    return createAsyncDirectory(pathStr, readNext, () => {
        entries = [];
        return Promise.resolve();
    }, () => {
        entries = [];
    });
}
