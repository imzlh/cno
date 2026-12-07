/**
 * Node.js fs.promises API
 */


import { matchesErrnoCode } from '../../utils/errno';
import { wrapFsPromise as w, normalizeFsErrnoError as normalizeErrnoError } from './errno-fix';
import { concatChunks } from '../_internal/buffer';
import { withCode } from '../_internal/errors';
import { getTierLimits } from '../_internal/memory';
import { resolve } from '../path';
import { copyPath, validateCopyOptions, type CopyOptions } from './copy';
import { globPaths, type GlobOptions, type GlobResult } from './glob';
import {
    createReadStreamFromHandle,
    createWriteStreamFromHandle,
    type ReadStream,
    type ReadStreamOptions,
    type WriteStream,
    type WriteStreamOptions,
} from './streams';
import { createAsyncDir, createEagerAsyncDir, createFileHandle, decodeBuffer, encodePathResult, formatDirEntries, mkdirRecursive, modeToNumber, parseFlags, pathToString, randomHex, readDirEntries, readFileFromFdSync, readFileFromHandle, removeRecursive, retryOnBusy, splitPathOrFd, timePairToUnixMs, toNodeStat, toNodeStatFs, toUint8Array, validateOpendirOptions, validateReaddirOptions, validateCopyFileMode, makeAbortError, rmIsDirectoryError, lchmodEnosysError, writeAllHandle, writeAllSync, type Mode, type PathLike, type TimeLike } from './utils';

import type { Buffer as CnoBuffer } from '../buffer';
import type { Stats, BigIntStats, Dirent, Directory, StatsFs } from './utils';
 
const { readBufSize: READ_BUF_SIZE } = getTierLimits();

import { nsfs as fs, nsasfs as asfs, nsfswatch } from './syspath';

// File read/write

export async function readFile(path: PathLike | number, options?: { encoding?: BufferEncoding | null; flag?: string | number; signal?: AbortSignal } | BufferEncoding): Promise<string | Uint8Array> {
    const target = splitPathOrFd(path);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const flag = typeof options === 'object' ? options?.flag : undefined;
    const signal = typeof options === 'object' ? options?.signal : undefined;
    if (signal?.aborted) throw makeAbortError(signal);
    const buffer = 'fd' in target
        ? readFileFromFdSync(fs.read, target.fd, READ_BUF_SIZE)
        : flag === undefined
            ? await withAbort(w(asfs.readFile(target.path), 'readFile', target.path), signal)
            : await withAbort(readFileWithFlag(target.path, flag), signal);
    if (signal?.aborted) throw makeAbortError(signal);
    // Node's promises API returns a Buffer when no encoding is requested; an
    // undefined encoding lets decodeBuffer preserve that.
    return decodeBuffer(buffer, encoding);
}

async function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) throw makeAbortError(signal);
    return await new Promise<T>((resolve, reject) => {
        const onAbort = () => {
            cleanup();
            reject(makeAbortError(signal));
        };
        const cleanup = () => signal.removeEventListener('abort', onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => {
                cleanup();
                resolve(value);
            },
            err => {
                cleanup();
                reject(err);
            },
        );
    });
}

async function readFileWithFlag(path: string, flag: string | number): Promise<Uint8Array<ArrayBuffer>> {
    const handle = await w(asfs.open(path, parseFlags(flag)), 'readFile', path);
    try {
        return await readFileFromHandle(handle);
    } finally {
        await handle.close();
    }
}

function removeRecursiveWithRetries(path: string, { maxRetries, retryDelay }: { maxRetries?: number; retryDelay?: number } = {}): Promise<void> {
    return retryOnBusy(() => w(removeRecursive(path), 'rm', path), maxRetries, retryDelay);
}

/**
 * Collect an Iterable/AsyncIterable (including a Readable stream) of string/
 * Buffer chunks into one buffer. Returns null when `data` is not one. A string
 * is itself iterable, so it is excluded before the protocol check.
 */
async function drainIterableData(
    data: unknown,
    encoding: BufferEncoding | null | undefined,
    signal: AbortSignal | undefined,
): Promise<Uint8Array<ArrayBuffer> | null> {
    if (typeof data === 'string' || data === null || data === undefined) return null;
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return null;
    if (typeof data !== 'object' && typeof data !== 'function') return null;
    const holder = data as { [Symbol.asyncIterator]?: unknown; [Symbol.iterator]?: unknown };
    const isAsync = typeof holder[Symbol.asyncIterator] === 'function';
    if (!isAsync && typeof holder[Symbol.iterator] !== 'function') return null;

    const parts: Uint8Array[] = [];
    for await (const chunk of data as AsyncIterable<unknown>) {
        if (signal?.aborted) throw makeAbortError(signal);
        parts.push(toUint8Array(chunk as string | Uint8Array | ArrayBuffer, encoding));
    }
    return concatChunks(parts);
}

export async function writeFile(path: PathLike | number, data: string | Uint8Array | ArrayBuffer, options?: { encoding?: BufferEncoding | null; mode?: Mode; flag?: string | number; signal?: AbortSignal } | BufferEncoding | number): Promise<void> {
    const target = splitPathOrFd(path);
    const mode = typeof options === 'object' ? modeToNumber(options?.mode) : typeof options === 'number' ? options : undefined;
    const flag = typeof options === 'object' && options?.flag !== undefined ? parseFlags(options.flag) : 'w';
    const encoding = typeof options === 'string' ? options : typeof options === 'object' ? options?.encoding : undefined;
    // Node honours `signal` here.
    const signal = typeof options === 'object' ? options?.signal : undefined;
    if (signal?.aborted) throw makeAbortError(signal);
    // Node also accepts an Iterable / AsyncIterable / stream and streams its chunks.
    const chunks = await drainIterableData(data, encoding, signal);
    const buffer = chunks ?? toUint8Array(data, encoding);
    if ('fd' in target) {
        // Node: write from current offset; do not ftruncate the fd.
        writeAllSync(target.fd, buffer);
        return;
    }

    const handle = await w(asfs.open(target.path, flag, mode), 'writeFile', target.path);
    try {
        if (signal?.aborted) throw makeAbortError(signal);
        await w(writeAllHandle(handle, buffer), 'writeFile', target.path);
    } finally {
        await handle.close();
    }
}

export async function appendFile(path: PathLike | number, data: string | Uint8Array | ArrayBuffer, options?: { encoding?: BufferEncoding | null; mode?: Mode; flag?: string | number } | BufferEncoding | number): Promise<void> {
    const target = splitPathOrFd(path);
    const mode = typeof options === 'object' ? modeToNumber(options?.mode) : typeof options === 'number' ? options : undefined;
    const flag = typeof options === 'object' && options?.flag !== undefined ? parseFlags(options.flag) : 'a';
    const encoding = typeof options === 'string' ? options : typeof options === 'object' ? options?.encoding : undefined;
    const buffer = toUint8Array(data, encoding);
    if ('fd' in target) {
        writeAllSync(target.fd, buffer);
        return;
    }

    const handle = await w(asfs.open(target.path, flag, mode), 'appendFile', target.path);
    try {
        await w(writeAllHandle(handle, buffer), 'appendFile', target.path);
    } finally {
        await handle.close();
    }
}

// File status

export async function access(path: PathLike, mode?: number): Promise<void> {
    // asyncfs has no access(); bridge sync fs.access (mode-aware) via microtask.
    const pathStr = pathToString(path);
    const m = mode ?? fs.F_OK;
    try {
        fs.access(pathStr, m);
    } catch (e) {
        throw normalizeErrnoError(e, 'access', pathStr);
    }
}

export async function stat(path: PathLike, options?: { bigint?: boolean }): Promise<Stats | BigIntStats> {
    const pathStr = pathToString(path);
    const st = await w(asfs.stat(pathStr), 'stat', pathStr);
    return toNodeStat(st, options);
}

export async function lstat(path: PathLike, options?: { bigint?: boolean }): Promise<Stats | BigIntStats> {
    const pathStr = pathToString(path);
    const st = await w(asfs.lstat(pathStr), 'lstat', pathStr);
    return toNodeStat(st, options);
}

// Directory operations

export async function mkdir(path: PathLike, options?: { mode?: number; recursive?: boolean } | number): Promise<string | undefined> {
    const pathStr = pathToString(path);
    const mode = typeof options === 'number' ? options : options?.mode;
    const recursive = typeof options === 'object' ? options?.recursive : false;

    if (recursive) {
        // Node returns the first created directory, or undefined if all existed.
        return await w(mkdirRecursive(pathStr, mode), 'mkdir', pathStr);
    }

    await w(asfs.mkdir(pathStr, mode), 'mkdir', pathStr);
    return undefined;
}

export async function rmdir(path: PathLike, options?: { recursive?: boolean; maxRetries?: number; retryDelay?: number }): Promise<void> {
    const pathStr = pathToString(path);

    if (options?.recursive) {
        await removeRecursiveWithRetries(pathStr, options);
    } else {
        await w(asfs.rmdir(pathStr), 'rmdir', pathStr);
    }
}

export async function rm(path: PathLike, options?: { force?: boolean; recursive?: boolean; maxRetries?: number; retryDelay?: number }): Promise<void> {
    const pathStr = pathToString(path);
    let stats: CModuleAsyncFS.StatResult;
    try {
        stats = await w(asfs.lstat(pathStr), 'lstat', pathStr);
    } catch (err) {
        if (options?.force && matchesErrnoCode(err, 'ENOENT')) return;
        throw err;
    }

    // Symlink-to-dir is not a directory for rm — always unlink the link.
    if (stats.isDirectory && !stats.isSymbolicLink) {
        if (!options?.recursive) throw rmIsDirectoryError(pathStr);
        await removeRecursiveWithRetries(pathStr, options);
    } else {
        await w(asfs.unlink(pathStr), 'rm', pathStr);
    }
}

export async function readdir(path: PathLike, options?: { encoding?: BufferEncoding | 'buffer'; withFileTypes?: boolean; recursive?: boolean } | BufferEncoding): Promise<Array<string | CnoBuffer> | Dirent<string | CnoBuffer>[]> {
    validateReaddirOptions(options);
    const pathStr = pathToString(path);
    const withFileTypes = typeof options === 'object' ? options?.withFileTypes : false;
    // Unlike readdirSync, fsp.readdir does not type-check `recursive`.
    const recursive = typeof options === 'object' ? Boolean(options?.recursive) : false;

    try {
        // Node's two gates diverge here only: plain names descend into junctions
        // and directory symlinks, withFileTypes does not (see
        // docs/node-internals.md#fs-walk-gates).
        const entries = await readDirEntries(pathStr, recursive, '', withFileTypes ? 'strict' : 'follow');
        return formatDirEntries(entries, path, options, withFileTypes, 'binary');
    } catch (err) {
        throw normalizeErrnoError(err, 'readdir', pathStr);
    }
}

export async function opendir(path: PathLike, options?: { encoding?: BufferEncoding; bufferSize?: number; recursive?: boolean }): Promise<Directory> {
    validateOpendirOptions(options);
    const pathStr = pathToString(path);
    // opendir does not type-check `recursive`.
    if (options?.recursive) {
        // Strict gate: opendir never descends into a junction or directory symlink.
        const entries = await w(readDirEntries(pathStr, true, '', 'strict'), 'opendir', pathStr);
        return createEagerAsyncDir(pathStr, entries);
    }
    const dirHandle = await w(asfs.readDir(pathStr), 'opendir', pathStr);
    return createAsyncDir(pathStr, dirHandle);
}

// File operations

export async function unlink(path: PathLike): Promise<void> {
    const pathStr = pathToString(path);
    await w(asfs.unlink(pathStr), 'unlink', pathStr);
}

export async function rename(oldPath: PathLike, newPath: PathLike): Promise<void> {
    const oldStr = pathToString(oldPath);
    const newStr = pathToString(newPath);
    await w(asfs.rename(oldStr, newStr), 'rename', oldStr, newStr);
}

export async function copyFile(src: PathLike, dest: PathLike, mode?: number): Promise<void> {
    const srcStr = pathToString(src);
    const destStr = pathToString(dest);
    const flags = validateCopyFileMode(mode);
    try {
        await asfs.copyFile(srcStr, destStr, flags);
    } catch (error) {
        throw normalizeErrnoError(error, 'copyFile', srcStr, destStr);
    }
}

export async function truncate(path: PathLike, len?: number): Promise<void> {
    const pathStr = pathToString(path);
    // Node opens first and reports a failure of that step as syscall 'open'.
    const handle = await w(asfs.open(pathStr, 'r+'), 'open', pathStr);
    try {
        // Must be wrapped: the ftruncate step fails for a directory target, and an
        // unwrapped rejection escapes with `code` as the raw UV number.
        await w(handle.truncate(len ?? 0), 'ftruncate', pathStr);
    } finally {
        await handle.close();
    }
}

// Link operations

export async function link(existingPath: PathLike, newPath: PathLike): Promise<void> {
    const existingStr = pathToString(existingPath);
    await w(asfs.link(existingStr, pathToString(newPath)), 'link', existingStr);
}

export async function symlink(target: PathLike, path: PathLike, type?: 'file' | 'dir' | 'junction'): Promise<void> {
    // Windows: DIR=1, JUNCTION=2, FILE=0 (no flags). SymlinkType enum lacks FILE,
    // so we use 0 for file symlinks which is the correct Windows API value.
    const symlinkType: CModuleAsyncFS.SymlinkType = type === 'dir' ? asfs.FS_SYMLINK_DIR : type === 'junction' ? asfs.FS_SYMLINK_JUNCTION : 0;
    const pathStr = pathToString(path);
    await w(asfs.symlink(pathToString(target), pathStr, symlinkType), 'symlink', pathStr);
}

export async function readlink(path: PathLike, options?: { encoding?: BufferEncoding | 'buffer' } | BufferEncoding): Promise<string | CnoBuffer> {
    const pathStr = pathToString(path);
    const result = await w(asfs.readLink(pathStr), 'readlink', pathStr);
    return encodePathResult(result, options);
}

export async function realpath(pathLike: PathLike, options?: { encoding?: BufferEncoding | 'buffer' } | BufferEncoding): Promise<string | CnoBuffer> {
    const pathStr = pathToString(pathLike);
    const resolved = await w(asfs.realPath(pathStr), 'realpathNative', pathStr);
    return encodePathResult(resolved, options);
}

Reflect.set(realpath, 'native', function (pathLike: PathLike, options?: { encoding?: BufferEncoding | 'buffer' } | BufferEncoding) {
    const pathStr = pathToString(pathLike);
    return w(asfs.realPath(pathStr), 'realpathNative', pathStr).then(resolved => encodePathResult(resolved, options));
});

// Permission operations

export async function chmod(path: PathLike, mode: Mode): Promise<void> {
    const pathStr = pathToString(path);
    await w(asfs.chmod(pathStr, modeToNumber(mode)), 'chmod', pathStr);
}

export async function chown(path: PathLike, uid: number, gid: number): Promise<void> {
    const pathStr = pathToString(path);
    await w(asfs.chown(pathStr, uid, gid), 'chown', pathStr);
}

export async function lchown(path: PathLike, uid: number, gid: number): Promise<void> {
    const pathStr = pathToString(path);
    await w(asfs.lchown(pathStr, uid, gid), 'lchown', pathStr);
}

// Time operations

export async function utimes(path: PathLike, atime: TimeLike, mtime: TimeLike): Promise<void> {
    const pathStr = pathToString(path);
    await w(asfs.utime(pathStr, ...timePairToUnixMs(atime, mtime)), 'utimes', pathStr);
}

export async function lutimes(path: PathLike, atime: TimeLike, mtime: TimeLike): Promise<void> {
    const pathStr = pathToString(path);
    await w(asfs.lutime(pathStr, ...timePairToUnixMs(atime, mtime)), 'lutimes', pathStr);
}

// statfs

export async function statfs(path: PathLike, options?: { bigint?: boolean }): Promise<StatsFs> {
    const pathStr = pathToString(path);
    const result = await w(asfs.statFs(pathStr), 'statfs', pathStr);
    return toNodeStatFs(result, options);
}

// Open file

/**
 * Node's FileHandle carries four stream/iterator members that cannot live in
 * utils.ts (streams.ts imports it, so building a ReadStream there would close an
 * import cycle). A handle stream owns the handle and closes it on 'close';
 * `readableWebStream` leaves it open by default and refuses a second call.
 */
type ReadLinesResult = AsyncIterableIterator<string> & { close(): void };
interface FileHandleStreams {
    createReadStream(options?: ReadStreamOptions): ReadStream;
    createWriteStream(options?: WriteStreamOptions): WriteStream;
    readableWebStream(options?: { autoClose?: boolean }): ReadableStream<Uint8Array>;
    readLines(options?: Record<string, unknown>): ReadLinesResult;
}

type OpenFileHandle = ReturnType<typeof createFileHandle> & FileHandleStreams;

function attachHandleStreams(handle: ReturnType<typeof createFileHandle>): OpenFileHandle {
    let webStreamTaken = false;
    const h = Object.assign(handle, {
        createReadStream(options?: ReadStreamOptions) {
            return createReadStreamFromHandle(handle, { highWaterMark: 64 * 1024, ...options });
        },
        createWriteStream(options?: WriteStreamOptions) {
            return createWriteStreamFromHandle(handle, options);
        },
        readableWebStream(options: { autoClose?: boolean } = {}): ReadableStream<Uint8Array> {
            if (webStreamTaken) {
                throw withCode(new Error('The FileHandle is already being read'), 'ERR_INVALID_STATE');
            }
            webStreamTaken = true;
            if (options === null || typeof options !== 'object' || Array.isArray(options)) {
                throw withCode(new TypeError('The "options" argument must be of type object.'), 'ERR_INVALID_ARG_TYPE');
            }
            const { autoClose = false } = options;
            if (typeof autoClose !== 'boolean') {
                throw withCode(new TypeError('The "options.autoClose" property must be of type boolean.'), 'ERR_INVALID_ARG_TYPE');
            }
            let cancelled = false;
            return new ReadableStream<Uint8Array>({
                async pull(controller) {
                    const buffer = new Uint8Array(64 * 1024);
                    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
                    if (cancelled) return;
                    if (!bytesRead) {
                        controller.close();
                        if (autoClose) await handle.close();
                        return;
                    }
                    controller.enqueue(buffer.subarray(0, bytesRead));
                },
                cancel() {
                    cancelled = true;
                    if (autoClose) return handle.close();
                },
            });
        },
    });

    return Object.assign(h, {
        readLines(options?: Record<string, unknown>) {
            const stream = h.createReadStream(options);
            const iterator = async function* lines(): AsyncGenerator<string> {
                let pending = '';
                for await (const chunk of stream as unknown as AsyncIterable<Uint8Array | string>) {
                    pending += typeof chunk === 'string' ? chunk : decodeBuffer(toUint8Array(chunk), 'utf8');
                    let index: number;
                    // Node's readline strips a trailing \r so CRLF files yield clean lines.
                    while ((index = pending.indexOf('\n')) !== -1) {
                        const line = pending.slice(0, index);
                        pending = pending.slice(index + 1);
                        yield line.endsWith('\r') ? line.slice(0, -1) : line;
                    }
                }
                if (pending.length > 0) yield pending.endsWith('\r') ? pending.slice(0, -1) : pending;
            };
            const it = iterator();
            return {
                [Symbol.asyncIterator]() { return it; },
                next: () => it.next(),
                return: (value?: unknown) => it.return(value as never),
                throw: (err?: unknown) => it.throw(err),
                close: () => { stream.destroy(); },
            };
        },
    });
}

export async function open(path: PathLike, flags?: string | number, mode?: Mode): Promise<OpenFileHandle> {
    const flag = parseFlags(flags);
    const modeNum = modeToNumber(mode);
    const pathStr = pathToString(path);
    const handle = await w(asfs.open(pathStr, flag, modeNum), 'open', pathStr);
    return attachHandleStreams(createFileHandle(handle.fileno(), handle));
}

// Missing exports

export async function lchmod(path: PathLike, mode: Mode): Promise<void> {
    // Linux has no lchmod; Node throws ENOSYS on symlinks.
    const pathStr = pathToString(path);
    const st = await w(asfs.lstat(pathStr), 'lstat', pathStr);
    if (st.isSymbolicLink) {
        throw lchmodEnosysError(pathStr);
    }
    await chmod(path, mode);
}

export async function mkdtemp(prefix: string, options?: { encoding?: BufferEncoding | 'buffer' | null } | BufferEncoding): Promise<string | CnoBuffer> {
    const dirPath = prefix + randomHex();
    const result = encodePathResult(dirPath, options);
    await w(asfs.mkdir(dirPath), 'mkdtemp', dirPath);
    return result;
}

export async function mkdtempDisposable(prefix: string, options?: { encoding?: BufferEncoding | 'buffer' | null } | BufferEncoding): Promise<{
    path: string | CnoBuffer;
    remove: () => Promise<void>;
    [Symbol.asyncDispose]: () => Promise<void>;
}> {
    const dirPath = prefix + randomHex();
    const result = encodePathResult(dirPath, options);
    await w(asfs.mkdir(dirPath), 'mkdir', dirPath);
    const fullPath = resolve(dirPath);
    const remove = async () => {
        try {
            await removeRecursive(fullPath);
        } catch (error) {
            if (!matchesErrnoCode(error, 'ENOENT')) throw normalizeErrnoError(error, 'rm', fullPath);
        }
    };
    return {
        path: result,
        remove,
        [Symbol.asyncDispose]() { return remove(); },
    };
}

export function watch(path: PathLike, options?: { persistent?: boolean; recursive?: boolean; encoding?: BufferEncoding; signal?: AbortSignal }): AsyncIterableIterator<{ eventType: string; filename: string | null }> {
    const pathStr = pathToString(path);
    const signal = options?.signal;

    let watcher: CModuleFSWatch.FsWatcher | null = null;
    let queue: Array<{ eventType: string; filename: string | null }> = [];
    let resolveNext: ((value: IteratorResult<{ eventType: string; filename: string | null }>) => void) | null = null;
    let closed = false;

    const pushEvent = (event: { eventType: string; filename: string | null }) => {
        if (closed) return;
        if (resolveNext) {
            const r = resolveNext;
            resolveNext = null;
            r({ done: false, value: event });
        } else {
            queue.push(event);
        }
    };

    const onAbort = (): void => { void close(); };

    const close = async () => {
        if (closed) return;
        closed = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        if (watcher) {
            watcher.close();
            watcher = null;
        }
        if (resolveNext) {
            resolveNext({ done: true, value: undefined });
            resolveNext = null;
        }
    };

    try {
        watcher = nsfswatch.watch(pathStr, (filename, event) => {
            pushEvent({ eventType: event, filename });
        }, !!options?.recursive);
    } catch {
        void close();
    }

    if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) close();
    }

    return {
        [Symbol.asyncIterator]() {
            return this;
        },
        async next() {
            if (closed) return { done: true, value: undefined };
            if (queue.length > 0) {
                const value = queue.shift();
                if (value !== undefined) return { done: false, value };
            }
            return new Promise((resolve) => {
                resolveNext = resolve;
            });
        },
        async return() {
            await close();
            return { done: true, value: undefined };
        },
    } as AsyncIterableIterator<{ eventType: string; filename: string | null }>;
}

export async function cp(source: PathLike, destination: PathLike, options?: CopyOptions): Promise<void> {
    const resolvedOptions = validateCopyOptions(options);
    const sourcePath = pathToString(source);
    const destinationPath = pathToString(destination);
    await copyPath(sourcePath, destinationPath, resolvedOptions);
}

export async function* glob(
    pattern: string | readonly string[],
    options?: GlobOptions,
): AsyncIterableIterator<GlobResult> {
    for (const result of await globPaths(pattern, options)) yield result;
}

// Export constants
export { constants } from './constants';
