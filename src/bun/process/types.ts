import type * as BunTypes from 'bun';

export type BunSignal = NodeJS.Signals | number;
export type BunReadableMode = BunTypes.Spawn.Readable;
export type BunWritableMode = BunTypes.Spawn.Writable;

export type BunProcessResourceUsage = BunTypes.ResourceUsage;
export type BunSpawnOptions<
    In extends BunWritableMode = BunWritableMode,
    Out extends BunReadableMode = BunReadableMode,
    Err extends BunReadableMode = BunReadableMode,
> = BunTypes.Spawn.SpawnOptions<In, Out, Err>;
export type BunSubprocess<
    In extends BunWritableMode = BunWritableMode,
    Out extends BunReadableMode = BunReadableMode,
    Err extends BunReadableMode = BunReadableMode,
> = BunTypes.Subprocess<In, Out, Err>;
export type BunSyncSubprocess<
    Out extends BunReadableMode = BunReadableMode,
    Err extends BunReadableMode = BunReadableMode,
> = BunTypes.SyncSubprocess<Out, Err>;
export type BunSpawnFunction = typeof BunTypes.spawn;
export type BunSpawnSyncFunction = typeof BunTypes.spawnSync;

export type ReadableMode = 'pipe' | 'inherit' | 'ignore' | number;
export type WritableMode = ReadableMode | StaticInput;

export type StaticInput =
    | string
    | ArrayBuffer
    | SharedArrayBuffer
    | ArrayBufferView
    | Blob
    | Request
    | Response
    | ReadableStream<Uint8Array>;

export interface ParsedSpawnOptions {
    command: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin: WritableMode;
    stdout: ReadableMode;
    stderr: ReadableMode;
    detached?: boolean;
    uid?: number;
    gid?: number;
    argv0?: string;
    windowsHide?: boolean;
    windowsVerbatimArguments?: boolean;
    onExit?: BunSpawnOptions['onExit'];
    signal?: AbortSignal;
    lazy: boolean;
    timeout?: number;
    killSignal?: BunSignal;
    maxBuffer?: number;
}

export interface ParsedSpawnSyncOptions {
    command: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin: WritableMode;
    stdout: ReadableMode;
    stderr: ReadableMode;
    detached?: boolean;
    uid?: number;
    gid?: number;
    windowsHide?: boolean;
    windowsVerbatimArguments?: boolean;
}
