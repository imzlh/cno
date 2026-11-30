import { malloc } from "../utils/malloc";
import { toDenoStat, toUnixTime } from "./02_fs";
import { wrapFSns, wrapFSErr, wrapDenoError } from "../utils/wrap";
import { errors } from "./01_errors";
import { isWindows } from "../utils/platform";
import { toFsPath } from "../utils/path";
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

export function optionsToMode(options: Deno.OpenOptions): CModuleFS.OpenFlags {
    const {
        read = false,
        write = false,
        append = false,
        truncate = false,
        create = false,
        createNew = false
    } = options;

    if (truncate && !write) throw new Error("'truncate' option requires 'write' to be true");
    if ((create || createNew) && !(write || append))
        throw new Error("'create' or 'createNew' options require 'write' or 'append' to be true");
    if (!(read || write || append)) throw new Error("'options' requires at least one option to be true");

    let flags = read && (write || append) ? fs.OPEN_RDWR
        : (write || append) ? fs.OPEN_WRONLY
        : fs.OPEN_RDONLY;
    if (append) flags |= fs.OPEN_APPEND;
    if (create || createNew) flags |= fs.OPEN_CREAT;
    if (createNew) flags |= fs.OPEN_EXCL;
    if (truncate) flags |= fs.OPEN_TRUNC;
    return flags;
}

const seekPosition = (size: number, current: number, offset: number | bigint, whence: Deno.SeekMode): number => {
    const off = Number(offset);
    let target: number;
    if (whence === Deno.SeekMode.Start) target = off;
    else if (whence === Deno.SeekMode.Current) target = current + off;
    else if (whence === Deno.SeekMode.End) target = size + off;
    else throw new TypeError("Invalid seek mode");

    /* Deno rejects a seek that would place the cursor before byte zero */
    if (target < 0) throw new Error("Cannot seek before the beginning of the file");
    return target;
};

function assertUint8Array(value: unknown): asserts value is Uint8Array<ArrayBuffer> {
    if (!(value instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
}

export class FsFile implements Deno.FsFile {
    readable: ReadableStream<Uint8Array<ArrayBuffer>>;
    writable: WritableStream<Uint8Array<ArrayBufferLike>>;
    fpointer = 0;
    private $handle: CModuleAsyncFS.FileHandle;
    private $append: boolean;
    private $read: boolean;
    private $write: boolean;
    private $tty: CModuleStreams.TTY | undefined;
    private $characterDevice: boolean;
    private $closed = false;

    constructor(
        $handle?: CModuleAsyncFS.FileHandle,
        $append = false,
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
        this.$append = $append;
        this.$read = $read;
        this.$write = $write;
        this.$tty = $tty;
        this.$characterDevice = $characterDevice;
        this.readable = new ReadableStream({
            pull: async (controller) => {
                try {
                    this.assertReadable();
                    const buf = malloc(controller);
                    const n = this.$tty
                        ? await this.$tty.read(buf)
                        : this.$characterDevice
                            ? fs.read($handle.fileno(), buf)
                            : await $handle.read(buf, this.fpointer);
                    if (n === null || n === 0) {
                        controller.close();
                        this.$closeQuiet();
                        return;
                    }
                    controller.enqueue(buf.slice(0, n));
                    this.fpointer += n;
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
                    const offset = this.$tty || this.$characterDevice ? undefined : await this.writeOffset();
                    if (this.$characterDevice && chunk.byteLength === 0) {
                        writeCharacterDevice($handle.fileno(), chunk);
                    }
                    let written = 0;
                    while (written < chunk.length) {
                        const n = this.$tty
                            ? await this.$tty.write(chunk.subarray(written))
                            : this.$characterDevice
                                ? writeCharacterDevice($handle.fileno(), chunk.subarray(written))
                                : await $handle.write(chunk.subarray(written), offset! + written);
                        written += n;
                    }
                    this.fpointer = (offset ?? this.fpointer) + written;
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

    private async writeOffset(): Promise<number> {
        this.assertOpen();
        if (!this.$append) return this.fpointer;
        return (await this.$handle.stat()).size;
    }

    private writeOffsetSync(): number {
        this.assertOpen();
        if (!this.$append) return this.fpointer;
        return fs.fstat(this.$handle.fileno()).size;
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
        const offset = this.$tty || this.$characterDevice ? undefined : await this.writeOffset();
        // asyncfs deliberately rejects non-regular descriptors because a
        // worker-pool read/write can block past runtime teardown. Character
        // device writes are still valid Deno FsFile operations; keep them on
        // the synchronous native path so devices such as /dev/full report
        // their real errno instead of asyncfs returning ENOTSUP.
        const n = data.byteLength === 0
            ? (this.$tty
                ? (isWindows ? fs.write(this.$handle.fileno(), data) : this.$tty.writeSync(data))
                : this.$characterDevice
                    ? writeCharacterDevice(this.$handle.fileno(), data)
                    : fs.pwrite(this.$handle.fileno(), data, offset!))
            : (this.$tty
                ? await this.$tty.write(data)
                : this.$characterDevice
                    ? writeCharacterDevice(this.$handle.fileno(), data)
                    : await this.$handle.write(data, offset!));
        this.fpointer = (offset ?? this.fpointer) + n;
        return n;
    }

    @wrapDenoError
    writeSync(p: Uint8Array): number {
        assertUint8Array(p);
        this.assertWritable();
        const fno = this.$handle.fileno();
        const offset = this.$tty || this.$characterDevice ? undefined : this.writeOffsetSync();
        const n = this.$tty
            ? (isWindows ? fs.write(fno, p) : this.$tty.writeSync(p))
            : this.$characterDevice
                ? writeCharacterDevice(fno, p)
                : fs.pwrite(fno, p, offset!);
        this.fpointer = (offset ?? this.fpointer) + n;
        return n;
    }

    @wrapDenoError
    async read(p: Uint8Array<ArrayBuffer>): Promise<number | null> {
        assertUint8Array(p);
        if (p.byteLength === 0) return 0;
        this.assertReadable();
        const n = this.$tty
            ? await this.$tty.read(p)
            : this.$characterDevice
                ? fs.read(this.$handle.fileno(), p)
                : await this.$handle.read(p, this.fpointer);
        if (n === null || n === 0) return null;
        this.fpointer += n;
        return n;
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
        } else if (this.$characterDevice) {
            n = fs.read(fno, p);
        } else {
            try {
                n = fs.pread(fno, p, this.fpointer);
            } catch (e) {
                // Windows reports read-past-EOF as UV_ENOENT, which cannot be a
                // live fd: treat it as EOF (null), as real Deno does.
                if (!hasErrno(e, error.errno.ENOENT)) throw e;
                return null;
            }
        }
        if (n === null || n === 0) return null;
        this.fpointer += n;
        return n;
    }

    @wrapDenoError
    truncate(len?: number): Promise<void> {
        this.assertWritable();
        return this.$handle.truncate(Math.max(0, len ?? 0));
    }

    @wrapDenoError
    truncateSync(len?: number): void {
        this.assertWritable();
        fs.ftruncate(this.$handle.fileno(), Math.max(0, len ?? 0));
    }

    @wrapDenoError
    async stat(): Promise<Deno.FileInfo> {
        this.assertOpen();
        return toDenoStat(await this.$handle.stat());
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
        // The file size is only needed to resolve SeekMode.End.
        const size = whence === Deno.SeekMode.End ? (await this.$handle.stat()).size : 0;
        this.fpointer = seekPosition(size, this.fpointer, offset, whence);
        return this.fpointer;
    }

    @wrapDenoError
    seekSync(offset: number | bigint, whence: Deno.SeekMode): number {
        this.assertOpen();
        const size = whence === Deno.SeekMode.End ? fs.fstat(this.$handle.fileno()).size : 0;
        this.fpointer = seekPosition(size, this.fpointer, offset, whence);
        return this.fpointer;
    }

    @wrapDenoError
    sync(): Promise<void> {
        this.assertOpen();
        return this.$handle.sync();
    }

    @wrapDenoError
    syncData(): Promise<void> {
        this.assertOpen();
        return this.$handle.sync(true);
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
    lock(exclusive?: boolean): Promise<void> {
        return Promise.resolve().then(() => this.lockSync(exclusive));
    }

    @wrapDenoError
    lockSync(exclusive?: boolean): void {
        this.assertOpen();
        const fd = this.$handle.fileno();
        fs.flock(fd, exclusive ? (fs.LOCK_EX | fs.LOCK_NB) : (fs.LOCK_SH | fs.LOCK_NB));
    }

    @wrapDenoError
    unlock(): Promise<void> {
        return Promise.resolve().then(() => this.unlockSync());
    }

    @wrapDenoError
    unlockSync(): void {
        this.assertOpen();
        const fd = this.$handle.fileno();
        fs.flock(fd, fs.LOCK_UN);
    }

    @wrapDenoError
    async tryLock(exclusive?: boolean): Promise<boolean> {
        return this.tryLockSync(exclusive);
    }

    @wrapDenoError
    tryLockSync(exclusive?: boolean): boolean {
        this.assertOpen();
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
        await this.$handle.utimeNs(atimeSeconds, atimeNanoseconds, mtimeSeconds, mtimeNanoseconds);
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
        try {
            this.$tty?.close();
        } finally {
            this.$handle.close();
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

function openFsFile(
    path: string | URL,
    options?: Deno.OpenOptions,
): FsFile {
    const flag = options ? optionsToMode(options) : 'r';
    const pathStr = toFsPath(path);
    const mode = options?.mode;
    const fno = fs.open(pathStr, flag, mode);
    const read = !options || options.read === true;
    let tty: CModuleStreams.TTY | undefined;
    let characterDevice = false;
    let ttyFd: number | undefined;
    let handle: CModuleAsyncFS.FileHandle | undefined;
    try {
        if (os.guessHandle(fno) === 'tty') {
            ttyFd = fs.open(pathStr, flag, mode);
            tty = new streams.TTY(ttyFd, read);
            if (!isWindows && tty.fileno !== ttyFd) {
                fs.close(ttyFd);
                ttyFd = undefined;
            }
        } else {
            characterDevice = !!fs.fstat(fno).isCharacterDevice;
        }
        // Deno.open owns the descriptor it just opened, so transfer it instead
        // of leaving a second, borrowed handle to the same file open.
        handle = asfs.createFrom(fno, pathStr, { closeOnClose: true });
        return new FsFile(
            handle,
            !!options?.append,
            read,
            !!options?.write || !!options?.append,
            fsFileToken,
            tty,
            characterDevice,
        );
    } catch (e) {
        try { tty?.close(); } catch {}
        if (!tty && ttyFd !== undefined) {
            try { fs.close(ttyFd); } catch {}
        }
        if (handle) {
            // Ownership transferred to the handle; close through it.
            try { handle.close(); } catch {}
        } else {
            try { fs.close(fno); } catch {}
        }
        throw e;
    }
}

Object.assign(Deno, wrapFSns({
    async open(path, opt) {
        return openFsFile(path, opt);
    },

    openSync(path, opt) {
        return openFsFile(path, opt);
    },

    create(path) {
        return Deno.open(path, { read: true, write: true, create: true, truncate: true });
    },

    createSync(path) {
        return Deno.openSync(path, { read: true, write: true, create: true, truncate: true });
    },
}))

Object.assign(Deno, { FsFile });
