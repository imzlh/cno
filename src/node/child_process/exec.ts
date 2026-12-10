/**
 * Node.js child_process module - exec / execFile / fork and the output collector.
 */

import { Buffer } from '../buffer';
import { clearTimeout, setTimeout } from '../timers';
import { stdioChunkBytes } from './_shared';
import { normalizeSpawnArgs } from './command';
import { spawn } from './spawn';
import { validateMaxBuffer, validateTimeout } from './validate';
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
    let opts: ExecOptions = {};
    let cb: ExecCallback | undefined;

    if (typeof optionsOrCallback === 'function') {
        cb = optionsOrCallback;
    } else if (optionsOrCallback) {
        opts = optionsOrCallback;
        cb = callback;
    }

    const { timeout, ...spawnOptions } = opts;
    validateTimeout(timeout);
    validateMaxBuffer(opts.maxBuffer);

    // Node's exec always runs through a shell; spawn owns the invocation layout
    // (including the Windows quote workaround), so just delegate.
    const child = spawn(command, [], {
        ...spawnOptions,
        shell: opts.shell ?? true,
        stdio: 'pipe',
    });

    collectOutput(child, cb, command, opts, timeout);

    return child;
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
    cb: ((err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void) | undefined,
    cmd: string,
    options: ExecOptions | ExecFileOptions = {},
    timeout?: number,
): void {
    const encoding = outputEncoding(options.encoding);
    const stdoutChunks: OutputChunk[] = [];
    const stderrChunks: OutputChunk[] = [];
    const maxBuffer = options.maxBuffer ?? 1024 * 1024;
    let stdoutLength = 0;
    let stderrLength = 0;
    let maxBufferError: Error | null = null;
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

    // Node's exec/execFile failure error: `Command failed: <cmd>\n<stderr>` with
    // code = exit status (absent when signalled), plus killed/signal/cmd.
    // Packages branch on err.code, so this shape is load-bearing.
    const makeExitError = (code: number | null, signal: string | null, stderr: string | Buffer): Error => {
        const err = new Error(`Command failed: ${cmd}\n${String(stderr)}`);
        // Node sets code to the exit status, or null when the child was signalled.
        Reflect.set(err, 'code', code);
        Reflect.set(err, 'killed', child.killed);
        Reflect.set(err, 'signal', signal);
        Reflect.set(err, 'cmd', cmd);
        return err;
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
        if (finalError) {
            // Node decorates a pre-existing failure (spawn error, maxBuffer) with
            // `cmd` ONLY — measured on v24.18: an ENOENT callback error has keys
            // [errno,code,syscall,path,spawnargs,cmd] and a maxBuffer error has
            // [code,cmd], neither carrying killed/signal. killed/signal appear
            // only on the exit-status error built by makeExitError below.
            if (!Reflect.has(finalError, 'cmd')) Reflect.set(finalError, 'cmd', cmd);
        } else if (code !== 0 || signal !== null) {
            finalError = makeExitError(code, signal, stderr);
        }
        cb(finalError, stdout, stderr);
    };

    const destroyOutput = () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
    };

    const stopChild = () => {
        destroyOutput();
        try {
            child.kill(options.killSignal);
        } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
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
        finish(err instanceof Error ? err : new Error(String(err)));
    });
    child.on('close', (code, signal) => {
        finish(null, typeof code === 'number' ? code : null, typeof signal === 'string' ? signal : null);
    });

    if (timeout !== undefined && timeout > 0) {
        timeoutId = setTimeout(() => {
            timeoutId = undefined;
            stopChild();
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
export function execFile(file: string, args: string[], options: ExecFileOptions): ChildProcess;
export function execFile(file: string, args: string[], callback: ExecCallback): ChildProcess;
export function execFile(file: string, args: string[], options: ExecFileOptions, callback: ExecCallback): ChildProcess;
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

    const { timeout, ...spawnOptions } = opts;
    validateTimeout(timeout);
    validateMaxBuffer(opts.maxBuffer);

    const child = spawn(file, args, {
        ...spawnOptions,
        stdio: 'pipe',
    });

    // Node's cmd for execFile is `file args...` (space-joined, unquoted).
    collectOutput(child, cb, [file, ...args].join(' '), opts, timeout);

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
