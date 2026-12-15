import { malloc } from "../utils/malloc";
import { toDenoStat, toUnixTime } from "./02_fs";
import { wrapFSns, wrapFSErr, wrapDenoError } from "../utils/wrap";
import { errors } from "./01_errors";
import { isWindows } from "../utils/platform";
import { isAbsolutePath, resolveFsPath, toFsPath } from "../utils/path";
import { hasErrno } from "../utils/errno";

const fs = import.meta.use('fs');
const asfs = import.meta.use('asyncfs');
const error = import.meta.use('error');
const os = import.meta.use('os');
const streams = import.meta.use('streams');
const fsFileToken = Symbol('Deno.FsFile');
const characterDeviceWriteProbe = new Uint8Array(1);

function writeCharacterDevice(fd: number, data: Uint8Array): number {
    if (data.byteLength === 0) {
        fs.write(fd, characterDeviceWriteProbe);
        return 0;
    }
    return fs.write(fd, data);
}

interface OpenFileOptions {
    filename: string;
    flags: number;
    mode?: number;
    read: boolean;
    write: boolean;
}

function parseOpenOptions(path: string | URL, options?: Deno.OpenOptions): OpenFileOptions {
    const {
        read = !options,
        write = false,
        append = false,
        truncate = false,
        create = false,
        createNew = false
    } = options ?? {};
    const writeAccess = !!(write || append);

    if (truncate && !write) throw new Error("'truncate' option requires 'write' to be true");
    if ((create || createNew) && !writeAccess)
        throw new Error("'create' or 'createNew' options require 'write' or 'append' to be true");
    if (!(read || writeAccess)) throw new Error("'options' requires at least one option to be true");

    let flags = read && writeAccess ? fs.OPEN_RDWR
        : writeAccess ? fs.OPEN_WRONLY
        : fs.OPEN_RDONLY;
    if (append) flags |= fs.OPEN_APPEND;
    if (create || createNew) flags |= fs.OPEN_CREAT;
    if (createNew) flags |= fs.OPEN_EXCL;
    if (truncate) flags |= fs.OPEN_TRUNC;
    const inputPath = toFsPath(path);
    const windowsRootRelative = isWindows && /^[/\\](?![/\\])/.test(inputPath);
    let filename = inputPath;
    if (windowsRootRelative || inputPath && !isAbsolutePath(inputPath) && isWindows && /^[A-Za-z]:/.test(inputPath)) {
        filename = resolveFsPath(inputPath, os.cwd);
    } else if (inputPath && !isAbsolutePath(inputPath)) {
        filename = `${os.cwd}${/[\\/]$/.test(os.cwd) ? '' : isWindows ? '\\' : '/'}${inputPath}`;
    }
    return { filename, flags, mode: options?.mode, read: read === true, write: writeAccess };
}

function assertUint8Array(value: unknown): asserts value is Uint8Array<ArrayBuffer> {
    if (!(value instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
}

interface FileOperation {
    done: boolean;
    resume?: () => void;
}

export class FsFile implements Deno.FsFile {
    readable: ReadableStream<Uint8Array<ArrayBuffer>>;
    writable: WritableStream<Uint8Array<ArrayBufferLike>>;
    private $handle: CModuleAsyncFS.FileHandle;
    private $read: boolean;
    private $write: boolean;
    private $tty: CModuleStreams.TTY | undefined;
    private $characterDevice: boolean;
    private $closed = false;
    private $queue?: FileOperation;

    constructor(
        $handle?: CModuleAsyncFS.FileHandle,
        $read = true,
        $write = false,
        token?: symbol,
        $tty?: CModuleStreams.TTY,
        $characterDevice = false,
    ) {
        if (token !== fsFileToken || !$handle) {
            throw new TypeError("'Deno.FsFile' cannot be constructed, use 'Deno.open()' or 'Deno.openSync()' instead");
        }
        this.$handle = $handle;
        this.$read = $read;
        this.$write = $write;
        this.$tty = $tty;
        this.$characterDevice = $characterDevice;
        this.readable = new ReadableStream({
            pull: async (controller) => {
                try {
                    this.assertReadable();
                    const buf = malloc(controller);
                    const n = await this.runOperation(() => this.readInto(buf));
                    if (n === null || n === 0) {
                        controller.close();
                        this.$closeQuiet();
                        return;
                    }
                    controller.enqueue(buf.slice(0, n));
                } catch (e) {
                    controller.error(wrapFSErr(e));
                }
            },
            cancel: () => this.$closeQuiet(),
            type: "bytes"
        });
        this.writable = new WritableStream<Uint8Array<ArrayBuffer>>({
            write: async (chunk) => {
                try {
                    this.assertWritable();
                    await this.runOperation(async () => {
                        let written = await this.writeFrom(chunk);
                        while (written < chunk.byteLength) {
                            const count = await this.writeFrom(chunk.subarray(written));
                            if (count === 0) throw new errors.WriteZero('Failed to write the whole buffer');
                            written += count;
                        }
                    });
                } catch (e) {
                    throw wrapFSErr(e);
                }
            },
            close: () => this.$closeQuiet(),
            abort: () => this.$closeQuiet(),
        });
    }

    private assertOpen(): void {
        if (this.$closed) throw new errors.BadResource('File closed');
    }

    private assertReadable(): void {
        this.assertOpen();
        if (!this.$read) throw new errors.PermissionDenied('File not opened for reading');
    }

    private assertWritable(): void {
        this.assertOpen();
        if (!this.$write) throw new errors.PermissionDenied('File not opened for writing');
    }

    private async runOperation<T>(operation: () => T | Promise<T>): Promise<T> {
        this.assertOpen();
        const previous = this.$queue;
        const current: FileOperation = { done: false };
        this.$queue = current;
        try {
            if (previous && !previous.done) {
                await new Promise<void>((resolve) => {
                    if (previous.done) resolve();
                    else previous.resume = resolve;
                });
            }
            return await operation();
        } finally {
            current.done = true;
            if (this.$queue === current) this.$queue = undefined;
            const closeHandles = this.$closed && !this.$queue;
            current.resume?.();
            if (closeHandles) this.$releaseHandles();
        }
    }

    private async readInto(data: Uint8Array<ArrayBuffer>): Promise<number | null> {
        if (this.$closed) throw new errors.Interrupted('File closed');
        const count = this.$tty
            ? await this.$tty.read(data)
            : await this.$handle.read(data);
        if (this.$closed) throw new errors.Interrupted('File closed');
        return count === 0 ? null : count;
    }

    private async writeFrom(data: Uint8Array<ArrayBuffer>): Promise<number> {
        if (this.$tty) {
            return data.byteLength === 0
                ? (isWindows ? fs.write(this.$handle.fileno(), data) : this.$tty.writeSync(data))
                : await this.$tty.write(data);
        }
        if (this.$characterDevice) return writeCharacterDevice(this.$handle.fileno(), data);
        return data.byteLength === 0
            ? fs.write(this.$handle.fileno(), data)
            : await this.$handle.write(data);
    }

    private seekOffset(offset: number | bigint, whence: Deno.SeekMode): number {
        if (whence !== Deno.SeekMode.Start && whence !== Deno.SeekMode.Current && whence !== Deno.SeekMode.End) {
            throw new TypeError(`Invalid seek mode: ${whence}`);
        }
        try {
            return fs.seek(this.$handle.fileno(), offset, whence);
        } catch (cause) {
            if (hasErrno(cause, error.errno.EINVAL)) throw new TypeError((cause as Error).message);
            throw cause;
        }
    }

    private readTtySync(p: Uint8Array): number | null {
        if (isWindows) {
            const n = fs.read(this.$handle.fileno(), p);
            return n === 0 ? null : n;
        }
        const tty = this.$tty!;
        let restore = false;
        try {
            tty.setBlocking(true);
            restore = true;
            return tty.readSync(p);
        } finally {
            if (restore) {
                try { tty.setBlocking(false); } catch {}
            }
        }
    }

    @wrapDenoError
    async write(data: Uint8Array<ArrayBuffer>) {
        assertUint8Array(data);
        this.assertWritable();
        return await this.runOperation(() => this.writeFrom(data));
    }

    @wrapDenoError
    writeSync(p: Uint8Array): number {
        assertUint8Array(p);
        this.assertWritable();
        const fno = this.$handle.fileno();
        return this.$tty
            ? (isWindows ? fs.write(fno, p) : this.$tty.writeSync(p))
            : this.$characterDevice
                ? writeCharacterDevice(fno, p)
                : fs.write(fno, p);
    }

    @wrapDenoError
    async read(p: Uint8Array<ArrayBuffer>): Promise<number | null> {
        assertUint8Array(p);
        if (p.byteLength === 0) return 0;
        this.assertReadable();
        return await this.runOperation(() => this.readInto(p));
    }

    @wrapDenoError
    readSync(p: Uint8Array): number | null {
        assertUint8Array(p);
        if (p.byteLength === 0) return 0;
        this.assertReadable();
        const fno = this.$handle.fileno();
        let n: number | null;
        if (this.$tty) {
            n = this.readTtySync(p);
        } else {
            n = fs.read(fno, p);
        }
        if (n === null || n === 0) return null;
        return n;
    }

    @wrapDenoError
    truncate(len?: number): Promise<void> {
        this.assertWritable();
        const length = Math.max(0, len ?? 0);
        return this.runOperation(() => this.$handle.truncate(length));
    }

    @wrapDenoError
    truncateSync(len?: number): void {
        this.assertWritable();
        fs.ftruncate(this.$handle.fileno(), Math.max(0, len ?? 0));
    }

    @wrapDenoError
    async stat(): Promise<Deno.FileInfo> {
        this.assertOpen();
        return toDenoStat(await this.runOperation(() => this.$handle.stat()));
    }

    @wrapDenoError
    statSync(): Deno.FileInfo {
        this.assertOpen();
        const stat = fs.fstat(this.$handle.fileno());
        return toDenoStat(stat);
    }

    @wrapDenoError
    async seek(offset: number | bigint, whence: Deno.SeekMode): Promise<number> {
        this.assertOpen();
        return await this.runOperation(() => this.seekOffset(offset, whence));
    }

    @wrapDenoError
    seekSync(offset: number | bigint, whence: Deno.SeekMode): number {
        this.assertOpen();
        return this.seekOffset(offset, whence);
    }

    @wrapDenoError
    sync(): Promise<void> {
        this.assertOpen();
        return this.runOperation(() => this.$handle.sync());
    }

    @wrapDenoError
    syncData(): Promise<void> {
        this.assertOpen();
        return this.runOperation(() => this.$handle.sync(true));
    }

    @wrapDenoError
    syncSync(): void {
        this.assertOpen();
        fs.fsync(this.$handle.fileno());
    }

    @wrapDenoError
    syncDataSync(): void {
        this.assertOpen();
        fs.fdatasync(this.$handle.fileno());
    }

    @wrapDenoError
    async lock(exclusive?: boolean): Promise<void> {
        this.assertOpen();
        await this.runOperation(() => {
            fs.flock(this.$handle.fileno(), exclusive ? (fs.LOCK_EX | fs.LOCK_NB) : (fs.LOCK_SH | fs.LOCK_NB));
        });
    }

    @wrapDenoError
    lockSync(exclusive?: boolean): void {
        this.assertOpen();
        const fd = this.$handle.fileno();
        fs.flock(fd, exclusive ? (fs.LOCK_EX | fs.LOCK_NB) : (fs.LOCK_SH | fs.LOCK_NB));
    }

    @wrapDenoError
    async unlock(): Promise<void> {
        this.assertOpen();
        await this.runOperation(() => { fs.flock(this.$handle.fileno(), fs.LOCK_UN); });
    }

    @wrapDenoError
    unlockSync(): void {
        this.assertOpen();
        const fd = this.$handle.fileno();
        fs.flock(fd, fs.LOCK_UN);
    }

    @wrapDenoError
    async tryLock(exclusive?: boolean): Promise<boolean> {
        this.assertOpen();
        return await this.runOperation(() => this.tryLockFile(exclusive));
    }

    @wrapDenoError
    tryLockSync(exclusive?: boolean): boolean {
        this.assertOpen();
        return this.tryLockFile(exclusive);
    }

    private tryLockFile(exclusive?: boolean): boolean {
        const fd = this.$handle.fileno();
        try {
            fs.flock(fd, exclusive ? (fs.LOCK_EX | fs.LOCK_NB) : (fs.LOCK_SH | fs.LOCK_NB));
            return true;
        } catch (e) {
            if (hasErrno(e, error.errno.EAGAIN)) {
                return false;
            }
            throw e;
        }
    }

    @wrapDenoError
    async utime(atime: number | Date, mtime: number | Date): Promise<void> {
        const [atimeSeconds, atimeNanoseconds] = toUnixTime(atime);
        const [mtimeSeconds, mtimeNanoseconds] = toUnixTime(mtime);
        this.assertOpen();
        await this.runOperation(() => this.$handle.utimeNs(atimeSeconds, atimeNanoseconds, mtimeSeconds, mtimeNanoseconds));
    }

    @wrapDenoError
    utimeSync(atime: number | Date, mtime: number | Date): void {
        const [atimeSeconds, atimeNanoseconds] = toUnixTime(atime);
        const [mtimeSeconds, mtimeNanoseconds] = toUnixTime(mtime);
        this.assertOpen();
        fs.futimesNs(this.$handle.fileno(), atimeSeconds, atimeNanoseconds, mtimeSeconds, mtimeNanoseconds);
    }

    isTerminal(): boolean {
        return !this.$closed && this.$tty !== undefined;
    }

    @wrapDenoError
    setRaw(mode: boolean, options?: Deno.SetRawOptions): void {
        this.assertOpen();
        if (!this.$tty) throw new errors.NotSupported();
        this.$tty.setRaw(mode, options === undefined ? false : !!options.cbreak);
    }

    @wrapDenoError
    close(): void {
        if (this.$closed) throw new errors.BadResource('File closed');
        this.$closeHandles();
    }

    private $closeHandles(): void {
        this.$closed = true;
        this.$handle.cancelRead();
        this.$tty?.cancelRead();
        if (!this.$queue) this.$releaseHandles();
    }

    private $releaseHandles(): void {
        try {
            this.$tty?.close();
        } finally {
            fs.close(this.$handle.detach());
        }
    }

    /** Idempotent close for internal teardown (stream cancel/close/abort, EOF). */
    private $closeQuiet(): void {
        if (this.$closed) return;
        this.$closeHandles();
    }

    [Symbol.dispose]() {
        // Dispose inside the block must not throw
        this.$closeQuiet();
    }
}

export { FsFile as FSFile };

function ownDescriptor(fd: number, filename: string): CModuleAsyncFS.FileHandle {
    try {
        return asfs.createFrom(fd, filename, { closeOnClose: true });
    } catch (cause) {
        try { fs.close(fd); } catch {}
        throw cause;
    }
}

function initFsFile(handle: CModuleAsyncFS.FileHandle, read: boolean, write: boolean): FsFile {
    let tty: CModuleStreams.TTY | undefined;
    let ttyFd: number | undefined;
    let characterDevice = false;
    try {
        const fd = handle.fileno();
        if (os.guessHandle(fd) === 'tty') {
            // Reopening /dev/ptmx by path would allocate a different terminal.
            ttyFd = asfs.createFrom(fd, handle.path).detach();
            tty = new streams.TTY(ttyFd, read);
            if (!isWindows && tty.fileno !== ttyFd) {
                fs.close(ttyFd);
            }
        } else {
            characterDevice = !!fs.fstat(fd).isCharacterDevice;
        }
        return new FsFile(handle, read, write, fsFileToken, tty, characterDevice);
    } catch (cause) {
        try {
            if (tty) tty.close();
            else if (ttyFd !== undefined) fs.close(ttyFd);
        } catch {}
        try { fs.close(handle.detach()); } catch {}
        throw cause;
    }
}

Object.assign(Deno, wrapFSns({
    async open(path, options) {
        const { filename, flags, mode, read, write } = parseOpenOptions(path, options);
        return initFsFile(await asfs.open(filename, flags, mode), read, write);
    },

    openSync(path, options) {
        const { filename, flags, mode, read, write } = parseOpenOptions(path, options);
        const fd = fs.open(filename, flags, mode);
        return initFsFile(ownDescriptor(fd, filename), read, write);
    },

    create(path) {
        return Deno.open(path, { read: true, write: true, create: true, truncate: true });
    },

    createSync(path) {
        return Deno.openSync(path, { read: true, write: true, create: true, truncate: true });
    },
}))

Object.assign(Deno, { FsFile });
