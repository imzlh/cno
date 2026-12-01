/**
 * fs module internal utility functions
 */

import path from '../path';
const { join } = path;
import { fileURLToPath } from '../url';
import { Buffer } from '../buffer';
import { arrayBufferBackedBytes, base64ToBytes, concatChunks, hexToBytes } from '../_internal/buffer';
import { withCode } from '../_internal/errors';

import { nsfs, nsasfs, sysPath } from './syspath';
export const fs = nsfs;
export const engine = import.meta.use('engine');
export const asfs = nsasfs;
export const nativeCrypto = import.meta.use('crypto');
const algorithm = import.meta.use('algorithm');
export const text = import.meta.use('text');
const dateGetTime = Date.prototype.getTime;

// Shared type definitions (used across _promises.ts, callbacks.ts, sync.ts, async.ts)

export type PathLike = string | URL | Buffer;
export type TimeLike = string | number | Date;
export type Mode = number | string;
export interface StatFsOptions { bigint?: boolean; }

export function modeToNumber(mode: Mode): number;
export function modeToNumber(mode?: Mode): number | undefined;
export function modeToNumber(mode?: Mode): number | undefined {
    if (typeof mode === 'string') {
        return parseInt(mode, 8);
    }
    return mode;
}

/** Every accepted form collapses to seconds; a Date contributes ms/1000. */
export function timeToUnixSeconds(time: TimeLike): number {
    if (typeof time === 'string') {
        const seconds = Number(time);
        if (!Number.isNaN(seconds)) return seconds;
    }
    if (typeof time === 'number' && Number.isFinite(time)) {
        // Node maps a negative timestamp to "now".
        return time < 0 ? Date.now() / 1000 : time;
    }
    if (engine.isDate(time)) return Reflect.apply(dateGetTime, time, []) / 1000;
    // Node uses the literal name "time" here regardless of the parameter.
    throw withCode(new TypeError('The "time" argument must be an instance of Date or an Time in seconds.'), 'ERR_INVALID_ARG_TYPE');
}

/** Milliseconds, for the asyncfs `utime`/`lutime`/`FileHandle.utime` bindings. */
export function timePairToUnixMs(atime: TimeLike, mtime: TimeLike): [number, number] {
    const atimeSeconds = timeToUnixSeconds(atime);
    const mtimeSeconds = timeToUnixSeconds(mtime);
    const atimeMs = atimeSeconds * 1000;
    const mtimeMs = mtimeSeconds * 1000;
    if ((Number.isFinite(atimeSeconds) && !Number.isFinite(atimeMs)) ||
        (Number.isFinite(mtimeSeconds) && !Number.isFinite(mtimeMs))) {
        throw new RangeError('atime or mtime is outside the platform timestamp range');
    }
    return [atimeMs, mtimeMs];
}

export function errorFromUnknown(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

export function rmIsDirectoryError(path: string): NodeJS.ErrnoException {
    const error = new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`) as NodeJS.ErrnoException;
    error.code = 'ERR_FS_EISDIR';
    error.errno = 21;
    error.syscall = 'rm';
    error.path = path;
    return error;
}

/** libuv has no lchmod on Linux; Node matches by throwing ENOSYS for links. */
export function lchmodEnosysError(pathStr: string): NodeJS.ErrnoException {
    const error = new Error(`ENOSYS: function not implemented, lchmod '${pathStr}'`) as NodeJS.ErrnoException;
    error.code = 'ENOSYS';
    error.syscall = 'lchmod';
    error.path = pathStr;
    return error;
}

export function dirClosedError(): NodeJS.ErrnoException {
    const error = new Error('Directory handle was closed') as NodeJS.ErrnoException;
    error.code = 'ERR_DIR_CLOSED';
    return error;
}

/** write(2) may be partial; Node's writeFile/appendFile write every byte. */
export function writeAllSync(fd: number, bytes: Uint8Array): void {
    let written = 0;
    while (written < bytes.length) {
        const n = fs.write(fd, bytes.subarray(written));
        if (n <= 0) break;
        written += n;
    }
}

/** Async counterpart of writeAllSync for asyncfs file handles. */
export async function writeAllHandle(
    handle: CModuleAsyncFS.FileHandle,
    bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
    let written = 0;
    while (written < bytes.length) {
        const n = await handle.write(bytes.subarray(written));
        if (n <= 0) break;
        written += n;
    }
}

/** Zero-size pseudo-files still need reading; a concurrent shrink ends at EOF. */
export async function readFileFromHandle(
    handle: CModuleAsyncFS.FileHandle,
): Promise<Uint8Array<ArrayBuffer>> {
    const st = await handle.stat();
    const chunks: Uint8Array[] = [];
    let remaining = st.size > 0 ? st.size : Infinity;
    while (remaining > 0) {
        const buffer = new Uint8Array(Math.min(64 * 1024, remaining));
        const n = await handle.read(buffer);
        if (n === null || n <= 0) break;
        chunks.push(buffer.subarray(0, n));
        remaining -= n;
    }
    return concatChunks(chunks);
}

/**
 * Read a file synchronously from a file descriptor in chunks, returning the concatenated result.
 */
export function readFileFromFdSync(
    readFn: (fd: number, buf: Uint8Array) => number,
    fd: number,
    bufSize: number,
): Uint8Array<ArrayBuffer> {
    const chunks: Uint8Array[] = [];
    const buf = new Uint8Array(bufSize);
    for (;;) {
        const n = readFn(fd, buf);
        if (n <= 0) break;
        chunks.push(buf.slice(0, n));
    }
    return concatChunks(chunks);
}

// Data conversion

export function toUint8Array(data: string | Uint8Array | ArrayBuffer, encoding?: BufferEncoding | null): Uint8Array<ArrayBuffer> {
    if (typeof data === 'string') {
        const normalized = String(encoding ?? 'utf8').toLowerCase();
        switch (normalized) {
            case 'utf8':
            case 'utf-8':
                return arrayBufferBackedBytes(engine.encodeString(data));
            case 'utf16le':
            case 'utf-16le':
            case 'ucs2':
            case 'ucs-2': {
                const u16 = engine.encodeU16String(data);
                return arrayBufferBackedBytes(new Uint8Array(u16.buffer, u16.byteOffset, u16.byteLength));
            }
            case 'latin1':
            case 'binary':
                return arrayBufferBackedBytes(algorithm.latin1EncodeLoose(data));
            case 'ascii':
                return arrayBufferBackedBytes(algorithm.asciiEncodeLoose(data));
            case 'hex':
                return arrayBufferBackedBytes(hexToBytes(data));
            case 'base64':
            case 'base64url':
                return arrayBufferBackedBytes(base64ToBytes(data));
            default:
                return arrayBufferBackedBytes(new text.Encoder(encoding ?? 'utf8').encode(data));
        }
    }
    if (data instanceof ArrayBuffer) {
        return new Uint8Array(data);
    }
    // Reject anything that is not a string, ArrayBuffer or view: a zero-length fallback
    // would silently truncate the target to an empty file.
    if (!ArrayBuffer.isView(data)) {
        throw Object.assign(
            new TypeError(
                'The "data" argument must be of type string or an instance of '
                + `Buffer, TypedArray, or DataView. Received ${inspectArgType(data)}`,
            ),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );
    }
    return arrayBufferBackedBytes(data);
}

/** Node-style "Received ..." fragment for an ERR_INVALID_ARG_TYPE message. */
function inspectArgType(value: unknown): string {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    const t = typeof value;
    if (t === 'number' || t === 'boolean' || t === 'bigint') return `type ${t} (${String(value)})`;
    if (t === 'symbol' || t === 'function') return `type ${t}`;
    const name = (value as object).constructor?.name;
    return name ? `an instance of ${name}` : 'type object';
}

/** Raw bytes over the view's own window; `new Uint8Array(dataView)` would be length 0. */
export function byteViewOf(buffer: ArrayBufferView | ArrayBuffer): Uint8Array {
    if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
    if (!ArrayBuffer.isView(buffer)) {
        throw new TypeError('The "buffer" argument must be an instance of Buffer, TypedArray, or DataView.');
    }
    return buffer instanceof Uint8Array
        ? buffer
        : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/** Node's read/write `(buffer[, offset[, length[, position]]])` and `(buffer, options)` forms. */
export function normalizeRwArgs(
    buffer: ArrayBufferView | ArrayBuffer,
    offsetOrOptions?: unknown,
    length?: unknown,
    position?: unknown,
): { bytes: Uint8Array; window: Uint8Array; position: number | null } {
    const bytes = byteViewOf(buffer);
    let off: unknown = offsetOrOptions, len: unknown = length, pos: unknown = position;
    if (offsetOrOptions !== null && typeof offsetOrOptions === 'object') {
        const o = offsetOrOptions as { offset?: unknown; length?: unknown; position?: unknown };
        off = o.offset; len = o.length; pos = o.position;
    }
    // Node resets BOTH offset and length when offset is not an integer (incl. null),
    // so `writeSync(fd, buf, null, 4)` writes the whole buffer, not 4 bytes.
    let start = 0, count = bytes.byteLength;
    if (typeof off === 'number' && Number.isInteger(off)) {
        start = off;
        count = len === null || len === undefined ? bytes.byteLength - start : Number(len);
    }
    return {
        bytes,
        window: bytes.subarray(start, start + count),
        position: pos === null || pos === undefined ? null : Number(pos),
    };
}

export function decodeBuffer(buffer: Uint8Array<ArrayBuffer>, encoding: BufferEncoding): string;
export function decodeBuffer(buffer: Uint8Array<ArrayBuffer>, encoding?: 'buffer' | null): Buffer;
export function decodeBuffer(buffer: Uint8Array<ArrayBuffer>, encoding?: BufferEncoding | 'buffer' | null): string | Buffer;
export function decodeBuffer(buffer: Uint8Array<ArrayBuffer>, encoding?: BufferEncoding | 'buffer' | null): string | Buffer {
    if (!encoding || encoding === 'buffer') return Buffer.from(buffer);
    const normalized = String(encoding).toLowerCase();
    switch (normalized) {
        case 'utf8':
        case 'utf-8':
            return engine.decodeString(buffer);
        case 'utf16le':
        case 'utf-16le':
        case 'ucs2':
        case 'ucs-2': {
            const len = buffer.byteLength & ~1;
            if (len === 0) return '';
            if ((buffer.byteOffset & 1) === 0) {
                return engine.decodeU16String(new Uint16Array(buffer.buffer, buffer.byteOffset, len >>> 1));
            }
            const copy = new Uint8Array(len);
            copy.set(buffer.subarray(0, len));
            return engine.decodeU16String(copy.buffer);
        }
        case 'latin1':
        case 'binary':
            return algorithm.latin1DecodeLoose(buffer);
        case 'ascii':
            return algorithm.asciiDecodeLoose(buffer);
        case 'hex':
            return nativeCrypto.hexEncode(buffer);
        case 'base64':
            return nativeCrypto.base64Encode(buffer);
        case 'base64url':
            return algorithm.base64UrlEncode(buffer);
        default:
            return new text.Decoder(encoding).decode(buffer);
    }
}

export function encodePathResult(
    pathStr: string,
    options?: { encoding?: BufferEncoding | 'buffer' | null } | BufferEncoding | 'buffer' | null,
): string | Buffer {
    const encoding = typeof options === 'string' ? options : options?.encoding;
    if (encoding == null) return pathStr;
    const bytes = arrayBufferBackedBytes(engine.encodeString(pathStr));
    if (encoding === 'buffer') return Buffer.from(bytes);
    return decodeBuffer(bytes, encoding);
}

const VALID_ENCODINGS = new Set([
    'utf8',
    'utf-8',
    'utf16le',
    'utf-16le',
    'ucs2',
    'ucs-2',
    'latin1',
    'binary',
    'ascii',
    'hex',
    'base64',
    'base64url',
    'buffer',
]);

export function validateEncodingOption(encoding: unknown): void {
    if (encoding === undefined || encoding === null) return;
    if (typeof encoding !== 'string' || !VALID_ENCODINGS.has(encoding.toLowerCase())) {
        throw withCode(
            new TypeError(`The argument '${String(encoding)}' is invalid encoding. Received 'encoding'`),
            'ERR_INVALID_ARG_VALUE',
        );
    }
}

/** `validateRecursive` opt-in: only readdirSync and callback readdir reject a non-boolean. */
export function validateReaddirOptions(options: unknown, validateRecursive = false): void {
    if (options === undefined || options === null) return;
    if (typeof options === 'string') {
        validateEncodingOption(options);
        return;
    }
    if (typeof options !== 'object') throw new TypeError('The "options" argument must be of type string or object');
    validateEncodingOption(Reflect.get(options, 'encoding'));
    if (!validateRecursive) return;
    const recursive = Reflect.get(options, 'recursive');
    if (recursive === undefined || recursive === null || typeof recursive === 'boolean') return;
    throw withCode(
        new TypeError(`The "options.recursive" property must be of type boolean. Received ${describeArg(recursive)}`),
        'ERR_INVALID_ARG_TYPE',
    );
}

export function validateOpendirOptions(options: unknown): void {
    if (options === undefined || options === null) return;
    if (typeof options !== 'object') throw new TypeError('The "options" argument must be of type object');
    const encoding = Reflect.get(options, 'encoding');
    const bufferSize = Reflect.get(options, 'bufferSize');
    validateEncodingOption(encoding);
    if (bufferSize === undefined) return;
    if (typeof bufferSize !== 'number') {
        throw new TypeError('The "options.bufferSize" argument must be of type number');
    }
    if (!Number.isInteger(bufferSize) || bufferSize < 1 || bufferSize > 0xffffffff) {
        throw new RangeError('The value of "options.bufferSize" is out of range');
    }
}

/** Node's inspect-ish rendering of a rejected value for its arg-type messages. */
function describeArg(v: unknown): string {
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    const t = typeof v;
    if (t === 'string') return `type string ('${v as string}')`;
    if (t === 'object') return `an instance of ${(v as object)?.constructor?.name ?? 'Object'}`;
    if (t === 'function') return 'function';
    return `type ${t} (${String(v)})`;
}

/**
 * Without this a bogus fd reaches the CRT, whose `_VALIDATE_*` assertion writes to stderr,
 * and `fstatSync(undefined)` / `writeSync(1.5)` succeed instead of throwing.
 */
export function validateFd(fd: number): void {
    if (typeof fd !== 'number') {
        throw withCode(new TypeError(`The "fd" argument must be of type number. Received ${describeArg(fd)}`), 'ERR_INVALID_ARG_TYPE');
    }
    if (!Number.isInteger(fd)) {
        throw withCode(
            new RangeError(`The value of "fd" is out of range. It must be an integer. Received ${String(fd)}`),
            'ERR_OUT_OF_RANGE',
        );
    }
    if (fd < 0 || fd > 0x7fffffff) {
        throw withCode(
            new RangeError(`The value of "fd" is out of range. It must be >= 0 && <= 2147483647. Received ${String(fd)}`),
            'ERR_OUT_OF_RANGE',
        );
    }
}

/** Node's own AbortError shape (`code` 'ABORT_ERR', reason on `.cause`), not the DOMException. */
class AbortError extends Error {
    code = 'ABORT_ERR';
    constructor(cause?: unknown) {
        super('The operation was aborted');
        this.name = 'AbortError';
        if (cause !== undefined) Reflect.set(this, 'cause', cause);
    }
}

export function makeAbortError(signal: AbortSignal): NodeJS.ErrnoException & AbortError {
    return new AbortError(signal.reason);
}

export function validateCopyFileMode(mode?: unknown): number {
    if (mode == null) return 0;
    if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < -2147483648 || mode > 2147483647) {
        throw Object.assign(new TypeError('mode must be int32 or null/undefined'), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    return mode;
}

// Stats conversion

type StatValue = number | bigint;

/** POSIX file-type mask; the host may not export S_IFMT on CModuleFS. */
const S_IFMT_BITS = fs.S_IFMT ?? 0o170000;

type NativeStats = CModuleFS.Stats | CModuleAsyncFS.StatResult;

class StatsBase<T extends StatValue> {
    dev: T;
    ino: T;
    mode: T;
    nlink: T;
    uid: T;
    gid: T;
    rdev: T;
    size: T;
    blksize: T;
    blocks: T;
    atimeMs: T;
    mtimeMs: T;
    ctimeMs: T;
    birthtimeMs: T;
    atime: Date;
    mtime: Date;
    ctime: Date;
    birthtime: Date;
    declare readonly atimeInstant: unknown;
    declare readonly mtimeInstant: unknown;
    declare readonly ctimeInstant: unknown;
    declare readonly birthtimeInstant: unknown;
    // declare: no runtime field emitted, so the constructor's non-enumerable
    // defineProperty is not clobbered by a class-field definition.
    private declare readonly stat: Partial<CModuleFS.Stats>;
    private declare readonly rawMode: number;

    constructor(stat?: NativeStats, bigint = false) {
        const statInfo: Partial<CModuleFS.Stats> = stat ?? {};
        const convert = (value: number): T =>
            (bigint ? BigInt(value) : value) as T;
        // Node never exposes internals as own enumerable keys (Object.keys/spread).
        Object.defineProperty(this, 'stat', { value: statInfo, enumerable: false });
        Object.defineProperty(this, 'rawMode', { value: statInfo.mode ?? 0, enumerable: false });
        this.dev = convert(statInfo.dev ?? 0);
        this.ino = convert(statInfo.ino ?? 0);
        this.mode = convert(statInfo.mode ?? 0);
        this.nlink = convert(statInfo.nlink ?? 0);
        this.uid = convert(statInfo.uid ?? 0);
        this.gid = convert(statInfo.gid ?? 0);
        this.rdev = convert(statInfo.rdev ?? 0);
        this.size = convert(statInfo.size ?? 0);
        this.blksize = convert(statInfo.blksize ?? 0);
        this.blocks = convert(statInfo.blocks ?? 0);
        this.atimeMs = convert(statInfo.atim?.getTime() ?? 0);
        this.mtimeMs = convert(statInfo.mtim?.getTime() ?? 0);
        this.ctimeMs = convert(statInfo.ctim?.getTime() ?? 0);
        this.birthtimeMs = convert(statInfo.birthtim?.getTime() ?? 0);
        this.atime = statInfo.atim ?? new Date(0);
        this.mtime = statInfo.mtim ?? new Date(0);
        this.ctime = statInfo.ctim ?? new Date(0);
        this.birthtime = statInfo.birthtim ?? new Date(0);
    }

    // asyncfs stats carry no is* booleans, so fall back to mode bits like Node.
    private isType(flag: boolean | undefined, ifmt: number): boolean {
        if (flag !== undefined) return flag === true;
        return this.rawMode !== 0 && (this.rawMode & S_IFMT_BITS) === ifmt;
    }

    isFile(): boolean { return this.isType(this.stat.isFile, 0o100000); }
    isDirectory(): boolean { return this.isType(this.stat.isDirectory, 0o040000); }
    isBlockDevice(): boolean { return this.isType(this.stat.isBlockDevice, 0o060000); }
    isCharacterDevice(): boolean { return this.isType(this.stat.isCharacterDevice, 0o020000); }
    isSymbolicLink(): boolean { return this.isType(this.stat.isSymbolicLink, 0o120000); }
    isFIFO(): boolean { return this.isType(this.stat.isFIFO, 0o010000); }
    isSocket(): boolean { return this.isType(this.stat.isSocket, 0o140000); }
}

export class Stats extends StatsBase<number> {
    constructor(stat?: NativeStats) {
        super(stat, false);
    }
}

/** Node returns a distinct BigIntStats class carrying extra *Ns fields. */
export class BigIntStats extends StatsBase<bigint> {
    atimeNs: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    birthtimeNs: bigint;

    constructor(stat?: NativeStats) {
        super(stat, true);
        // Native stats are Date-backed (ms), so ns is ms scaled — not OS-exact.
        const ns = (v: bigint) => v * 1000000n;
        this.atimeNs = ns(this.atimeMs);
        this.mtimeNs = ns(this.mtimeMs);
        this.ctimeNs = ns(this.ctimeMs);
        this.birthtimeNs = ns(this.birthtimeMs);
    }
}

export function toNodeStat(stat: NativeStats, options: { bigint: true }): BigIntStats;
export function toNodeStat(stat: NativeStats, options?: { bigint?: false }): Stats;
export function toNodeStat(stat: NativeStats, options?: { bigint?: boolean }): Stats | BigIntStats;
export function toNodeStat(stat: NativeStats, options?: { bigint?: boolean }): Stats | BigIntStats {
    return options?.bigint === true ? new BigIntStats(stat) : new Stats(stat);
}

type StatFsInput = CModuleFS.StatFsResult | CModuleAsyncFS.StatFsResult;
class StatFsBase<T extends StatValue> {
    type: T;
    bsize: T;
    frsize: T;
    blocks: T;
    bfree: T;
    bavail: T;
    files: T;
    ffree: T;

    constructor(stat: StatFsInput, bigint = false) {
        const convert = (value: number): T =>
            (bigint ? BigInt(value) : value) as T;
        this.type = convert(stat.type);
        this.bsize = convert(stat.bsize);
        this.frsize = convert(stat.frsize);
        this.blocks = convert(stat.blocks);
        this.bfree = convert(stat.bfree);
        this.bavail = convert(stat.bavail);
        this.files = convert(stat.files);
        this.ffree = convert(stat.ffree);
    }
}

export class StatFs extends StatFsBase<number> {
    constructor(stat: StatFsInput) {
        super(stat, false);
    }
}

export class BigIntStatFs extends StatFsBase<bigint> {
    constructor(stat: StatFsInput) {
        super(stat, true);
    }
}

Object.defineProperty(BigIntStatFs, 'name', { value: 'StatFs' });

export type StatsFs = StatFs | BigIntStatFs;

export function toNodeStatFs(stat: StatFsInput, options: { bigint: true }): BigIntStatFs;
export function toNodeStatFs(stat: StatFsInput, options?: { bigint?: false }): StatFs;
export function toNodeStatFs(stat: StatFsInput, options?: { bigint?: boolean }): StatsFs;
export function toNodeStatFs(stat: StatFsInput, options?: StatFsOptions): StatsFs {
    return options?.bigint === true ? new BigIntStatFs(stat) : new StatFs(stat);
}

// Dirent conversion — parentPath is the directory containing `name` (Node 20.12+).

/**
 * Dir walk entry. `name` is the leaf basename (Dirent.name).
 * `relativePath` is relative to the readdir root (string readdir names).
 * `parentPath` is the absolute directory containing the leaf.
 */
export interface DirEntryWithParent {
    name: string;
    relativePath: string;
    parentPath: string;
    isFile: boolean;
    isDirectory: boolean;
    isSymbolicLink: boolean;
    isBlockDevice?: boolean;
    isCharacterDevice?: boolean;
    isFIFO?: boolean;
    isSocket?: boolean;
}

type DirentInfo = Pick<DirEntryWithParent,
    'isFile' | 'isDirectory' | 'isSymbolicLink' | 'isBlockDevice' |
    'isCharacterDevice' | 'isFIFO' | 'isSocket'>;

function direntType(info: DirentInfo): number {
    if (info.isFile) return 1;
    if (info.isDirectory) return 2;
    if (info.isSymbolicLink) return 3;
    if (info.isFIFO) return 4;
    if (info.isSocket) return 5;
    if (info.isCharacterDevice) return 6;
    if (info.isBlockDevice) return 7;
    return 0;
}

export class Dirent<Name extends string | Buffer = string> {
    readonly name: Name;
    readonly parentPath: string;
    readonly #type: number;

    constructor(name: Name, type: number, parentPath: string) {
        this.name = name;
        this.#type = type;
        this.parentPath = parentPath;
    }

    isFile(): boolean { return this.#type === 1; }
    isDirectory(): boolean { return this.#type === 2; }
    isSymbolicLink(): boolean { return this.#type === 3; }
    isFIFO(): boolean { return this.#type === 4; }
    isSocket(): boolean { return this.#type === 5; }
    isCharacterDevice(): boolean { return this.#type === 6; }
    isBlockDevice(): boolean { return this.#type === 7; }
}

export function toNodeDirent<Name extends string | Buffer>(
    name: Name,
    stat: Pick<CModuleFS.Stats, 'isFile' | 'isDirectory' | 'isSymbolicLink' | 'isBlockDevice' | 'isCharacterDevice' | 'isFIFO' | 'isSocket'>
        | Pick<CModuleFS.DirEnt, 'isFile' | 'isDirectory' | 'isSymbolicLink' | 'isBlockDevice' | 'isCharacterDevice' | 'isFIFO' | 'isSocket'>
        | DirEntryWithParent,
    parentPath: string,
): Dirent<Name> {
    return new Dirent(name, direntType(stat), parentPath);
}

export function toNodeDirentAsync(
    ent: CModuleAsyncFS.DirEnt | CModuleAsyncFS.StatResult | DirEntryWithParent,
    parentPath: string,
): Dirent<string>;
export function toNodeDirentAsync<Name extends string | Buffer>(
    ent: CModuleAsyncFS.DirEnt | CModuleAsyncFS.StatResult | DirEntryWithParent,
    parentPath: string,
    name: Name,
): Dirent<Name>;
export function toNodeDirentAsync(
    ent: CModuleAsyncFS.DirEnt | CModuleAsyncFS.StatResult | DirEntryWithParent,
    parentPath: string,
    name?: string | Buffer,
): Dirent<string | Buffer> {
    const entryName = name ?? ('name' in ent ? ent.name : '');
    return new Dirent(entryName, direntType(ent), parentPath);
}

export function formatDirEntries(
    entries: DirEntryWithParent[],
    path: PathLike,
    options: Parameters<typeof encodePathResult>[1],
    withFileTypes: boolean | undefined,
    parentPathEncoding: 'buffer' | 'binary' = 'buffer',
): Array<string | Buffer> | Dirent<string | Buffer>[] {
    if (!withFileTypes) return entries.map(entry => encodePathResult(entry.relativePath, options));
    return entries.map(entry => {
        const dirent = toNodeDirent(encodePathResult(entry.name, options), entry, entry.parentPath);
        if (path instanceof Uint8Array) {
            Reflect.set(dirent, 'parentPath', encodePathResult(entry.parentPath, parentPathEncoding));
        }
        return dirent;
    });
}

/** Walk gate for a recursive listing; both must exist because they disagree (docs/node-internals.md#fs-walk-gates). */
export type LinkWalkPolicy = 'follow' | 'strict';

/** A dirent whose type the platform did not report (POSIX `DT_UNKNOWN`). */
function direntTypeUnknown(entry: DirentInfo): boolean {
    return !entry.isFile && !entry.isDirectory && !entry.isSymbolicLink &&
        entry.isBlockDevice !== true && entry.isCharacterDevice !== true &&
        entry.isFIFO !== true && entry.isSocket !== true;
}

/**
 * Does the `'follow'` gate need to resolve this entry to classify it?
 * Real directories and real files are already decided by the dirent, for free.
 */
export function needsResolve(entry: DirentInfo): boolean {
    return entry.isSymbolicLink || direntTypeUnknown(entry);
}

/** A resolve failure means "not a directory", never an abort (broken links are listed, not descended). */
export function isDirectorySync(absPath: string): boolean {
    try {
        return fs.stat(absPath).isDirectory;
    } catch {
        return false;
    }
}

export async function isDirectory(absPath: string): Promise<boolean> {
    try {
        return (await asfs.stat(absPath)).isDirectory;
    } catch {
        return false;
    }
}

export function toWalkEntry(
    entry: Pick<CModuleFS.DirEnt, 'name' | 'isFile' | 'isDirectory' | 'isSymbolicLink' | 'isBlockDevice' | 'isCharacterDevice' | 'isFIFO' | 'isSocket'>,
    relativePath: string,
    parentPath: string,
): DirEntryWithParent {
    return {
        name: entry.name,
        relativePath,
        parentPath,
        isFile: entry.isFile,
        isDirectory: entry.isDirectory,
        isSymbolicLink: entry.isSymbolicLink,
        isBlockDevice: entry.isBlockDevice,
        isCharacterDevice: entry.isCharacterDevice,
        isFIFO: entry.isFIFO,
        isSocket: entry.isSocket,
    };
}

/**
 * Fast path: `join` normalizes, which is wasted work for the plain ASCII names a directory
 * listing yields; anything else takes the real `join` so every normalisation rule still applies.
 */
export function joinWalk(dir: string, name: string): string {
    const len = name.length;
    if (len === 0 || dir.length === 0) return join(dir, name);
    for (let i = 0; i < len; i++) {
        const code = name.charCodeAt(i);
        if (code < 32 || code > 126 || code === 47 || code === 92 || code === 46 || code === 58) {
            return join(dir, name);
        }
    }
    // The walk feeds each directory through the same namespacing as any other
    // fs path argument, so `dir` is never re-resolved here — only the leaf is
    // appended. A flat level starts from the caller's string (prepareWalkRoot
    // did the URL/leading-slash work once) and is passed to the binding
    // pre-namespaced, so the syscall wrapper's per-level `resolve` is skipped.
    const last = dir.charCodeAt(dir.length - 1);
    if (last === 47 || (isWindows && last === 92)) return dir + name;
    return isWindows ? `${dir}\\${name}` : `${dir}/${name}`;
}
export let walkNeedsSysDir = false;
const isWindows = process.platform === 'win32';

/** `pathToString` has no observable effect here; only its two rewrites matter. */
export function prepareWalkRoot(pathStr: string): string {
    if (isWindows) {
        if (/^file:\/\//i.test(pathStr)) return join(fileURLToPath(pathStr), '.');
        if (/^\/[A-Za-z]{1,2}:[\\/]/.test(pathStr)) return sysPath(pathStr.slice(1));
        return pathStr;
    }
    return /^file:\/\//i.test(pathStr) ? join(fileURLToPath(pathStr), '.') : pathStr;
}

export function walkReadDir(dir: string): CModuleFS.DirEnt[] {
    return walkNeedsSysDir || dir.startsWith('\\\\') ? fs.readdir(dir, true) : fs.readdir(sysPath(dir), true);
}

/**
 * Breadth-first: Node's recursive readdir emits every entry of a level before the next,
 * so a depth-first walk would reorder results.
 */
export * from './utils-dir';
