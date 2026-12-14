/**
 * Node.js child_process module - exec / execFile / fork and the output collector.
 */

import { Buffer } from '../buffer';
import { asError } from '../_internal/errors';
import { clearTimeout, setTimeout } from '../timers';
import { stdioChunkBytes } from './_shared';
import { normalizeSpawnArgs } from './command';
import { spawn } from './spawn';
import { validateKillSignal, validateMaxBuffer, validateTimeout } from './validate';
import type {
    ChildProcess,
    ExecCallback,
    ExecFileOptions,
    ExecOptions,
    SpawnOptions,
    StdioEntry,
} from './types';

const os = import.meta.use('os');

// exec

export function exec(command: string, callback?: ExecCallback): ChildProcess;
export function exec(command: string, options: ExecOptions, callback?: ExecCallback): ChildProcess;
export function exec(command: string, optionsOrCallback?: ExecOptions | ExecCallback, callback?: ExecCallback): ChildProcess {
    const options = typeof optionsOrCallback === 'function' ? {} : { ...optionsOrCallback };
    if (typeof options.shell !== 'string') options.shell = true;
    return execFile(command, [], options, typeof optionsOrCallback === 'function' ? optionsOrCallback : callback);
}

type OutputChunk = string | Uint8Array;

function outputEncoding(encoding?: BufferEncoding | 'buffer' | null): BufferEncoding | undefined {
    if (encoding === 'buffer' || encoding === null) return;
    const requested = encoding ?? 'utf8';
    return Buffer.isEncoding(requested) ? requested : undefined;
}

// Helper: collect stdout/stderr from a child process and invoke callback
function collectOutput(
    child: ChildProcess,
    cb: ExecCallback | undefined,
    cmd: string,
    options: ExecFileOptions,
    killSignal: CModuleSignals.Signal | undefined,
    timeout?: number,
): void {
    const encoding = outputEncoding(options.encoding);
    const stdoutChunks: OutputChunk[] = [];
    const stderrChunks: OutputChunk[] = [];
    const maxBuffer = options.maxBuffer ?? 1024 * 1024;
    let stdoutLength = 0;
    let stderrLength = 0;
    let maxBufferError: Error | null = null;
    let killRequested = false;
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const pushChunk = (chunks: OutputChunk[], chunk: unknown, streamName: 'stdout' | 'stderr') => {
        if (maxBufferError) return;
        const data = encoding && typeof chunk === 'string' ? chunk : stdioChunkBytes(chunk);
        const length = typeof data === 'string' ? Buffer.byteLength(data, encoding) : data.byteLength;
        const currentLength = streamName === 'stdout' ? stdoutLength : stderrLength;
        const allowed = maxBuffer - currentLength;
        if (allowed <= 0 || length > allowed) {
            if (allowed > 0) {
                chunks.push(typeof data === 'string' ? data.slice(0, allowed) : data.subarray(0, allowed));
            }
            const err = Object.assign(new Error(`${streamName} maxBuffer length exceeded`), {
                code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            });
            maxBufferError = err;
            stopChild();
            return;
        }
        chunks.push(data);
        if (streamName === 'stdout') stdoutLength += length;
        else stderrLength += length;
    };

    const finish = (error: Error | null, code: number | null = null, signal: string | null = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        timeoutId = undefined;
        if (!cb) return;
        const stdout = convertCollectedOutput(stdoutChunks, encoding);
        const stderr = convertCollectedOutput(stderrChunks, encoding);
        let finalError = error ?? maxBufferError;
        if (!finalError && (code !== 0 || signal !== null)) {
            finalError = Object.assign(new Error(`Command failed: ${cmd}\n${String(stderr)}`), {
                code, killed: child.killed || killRequested, signal,
            });
        }
        cb(finalError && Object.assign(finalError, { cmd, timedOut: child.timedOut }), stdout, stderr);
    };

    const destroyOutput = () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
    };

    const stopChild = () => {
        destroyOutput();
        killRequested = true;
        try {
            return child.kill(killSignal);
        } catch (error) {
            finish(asError(error));
            return false;
        }
    };

    if (encoding) {
        child.stdout?.setEncoding(encoding);
        child.stderr?.setEncoding(encoding);
    }
    child.stdout?.on('data', (chunk) => pushChunk(stdoutChunks, chunk, 'stdout'));
    child.stderr?.on('data', (chunk) => pushChunk(stderrChunks, chunk, 'stderr'));

    child.on('error', (err) => {
        destroyOutput();
        finish(asError(err));
    });
    child.on('close', (code, signal) => {
        finish(null, typeof code === 'number' ? code : null, typeof signal === 'string' ? signal : null);
    });

    if (timeout !== undefined && timeout > 0) {
        timeoutId = setTimeout(() => {
            timeoutId = undefined;
            child.timedOut = stopChild();
        }, timeout);
    }
}

// Node's exec/execFile fall back to a raw Buffer for an encoding Buffer does not
// know (measured on v24.18: `encoding:'bogus'` yields a Buffer, it does not
// throw), so mirror that instead of letting the decode throw out of the 'close'
// handler and strand the callback.
function convertCollectedOutput(chunks: OutputChunk[], encoding?: BufferEncoding): string | Buffer {
    if (encoding) return chunks.join('');
    return Buffer.concat(chunks as Uint8Array[]);
}

// execFile

export function execFile(file: string): ChildProcess;
export function execFile(file: string, options: ExecFileOptions): ChildProcess;
export function execFile(file: string, callback?: ExecCallback): ChildProcess;
export function execFile(file: string, args: string[]): ChildProcess;
export function execFile(file: string, args: string[], callback: ExecCallback): ChildProcess;
export function execFile(file: string, args: string[], options: ExecFileOptions, callback?: ExecCallback): ChildProcess;
export function execFile(
    file: string,
    argsOrOptionsOrCallback?: string[] | ExecFileOptions | ExecCallback,
    optionsOrCallback?: ExecFileOptions | ExecCallback,
    callback?: ExecCallback
): ChildProcess {
    let args: string[] = [];
    let opts: ExecFileOptions = {};
    let cb: ExecCallback | undefined;

    if (Array.isArray(argsOrOptionsOrCallback)) {
        args = argsOrOptionsOrCallback;
        if (typeof optionsOrCallback === 'function') {
            cb = optionsOrCallback;
        } else if (optionsOrCallback) {
            opts = optionsOrCallback;
            cb = callback;
        }
    } else if (typeof argsOrOptionsOrCallback === 'function') {
        cb = argsOrOptionsOrCallback;
    } else if (argsOrOptionsOrCallback) {
        opts = argsOrOptionsOrCallback;
        if (typeof optionsOrCallback === 'function') {
            cb = optionsOrCallback;
        }
    }

    const { timeout, killSignal, ...spawnOptions } = opts;
    validateTimeout(timeout);
    validateMaxBuffer(spawnOptions.maxBuffer);
    const terminationSignal = validateKillSignal(killSignal);
    spawnOptions.stdio = 'pipe';
    const child = spawn(file, args, spawnOptions);

    // Node's cmd for execFile is `file args...` (space-joined, unquoted).
    collectOutput(child, cb, [file, ...args].join(' '), spawnOptions, terminationSignal, timeout);

    return child;
}

// fork

export function fork(modulePath: string, args?: string[] | SpawnOptions, options?: SpawnOptions): ChildProcess {
    const [forkArgs, forkOptions] = normalizeSpawnArgs(args, options);
    const execArgv = forkOptions.execArgv ?? process.execArgv;
    const configuredStdio = forkOptions.stdio;
    const forkStdio: StdioEntry[] = configuredStdio === undefined
        ? (forkOptions.silent ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['inherit', 'inherit', 'inherit', 'ipc'])
        : (Array.isArray(configuredStdio) ? configuredStdio : [configuredStdio, configuredStdio, configuredStdio, 'ipc']);
    if (!forkStdio.includes('ipc')) {
        // Node's code for this is ERR_CHILD_PROCESS_IPC_REQUIRED; callers branch on
        // it, and a codeless TypeError is indistinguishable from a bug in their own
        // argument handling.
        throw Object.assign(
            new TypeError("Forked processes must have an IPC channel, missing value 'ipc' in options.stdio"),
            { code: 'ERR_CHILD_PROCESS_IPC_REQUIRED' },
        );
    }
    const { execArgv: _execArgv, execPath: _execPath, silent: _silent, ...spawnOptions } = forkOptions;
    return spawn(forkOptions.execPath ?? os.exePath, [...execArgv, modulePath, ...forkArgs], {
        ...spawnOptions,
        stdio: forkStdio,
    });
}
