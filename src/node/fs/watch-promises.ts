import { Buffer } from '../buffer';
import { addAbortListener } from '../events';
import { addNumericSeparator, describeReceived, withCode } from '../_internal/errors';
import { validateAbortSignal } from '../util/dgram-validate';
import { normalizeFsErrnoError } from './errno-fix';
import { decodeBuffer, makeAbortError, pathToString, type PathLike } from './utils';
import { nsfswatch } from './syspath';

const engine = import.meta.use('engine');

interface WatchEvent {
    eventType: string;
    filename: string | null;
}

interface WatchOptions {
    persistent?: boolean;
    recursive?: boolean;
    encoding?: BufferEncoding;
    signal?: AbortSignal;
    maxQueue?: number;
    overflow?: 'ignore' | 'error';
}

function validateOptions(options: unknown): asserts options is WatchOptions {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
        throw withCode(
            new TypeError(`The "options" argument must be of type object. Received ${describeReceived(options)}`),
            'ERR_INVALID_ARG_TYPE',
        );
    }
}

function validateBoolean(value: unknown, name: string): void {
    if (typeof value !== 'boolean') {
        throw withCode(
            new TypeError(`The "${name}" property must be of type boolean. Received ${describeReceived(value)}`),
            'ERR_INVALID_ARG_TYPE',
        );
    }
}

function validateQueueSize(value: unknown): void {
    if (typeof value !== 'number') {
        throw withCode(
            new TypeError(`The "options.maxQueue" property must be of type number. Received ${describeReceived(value)}`),
            'ERR_INVALID_ARG_TYPE',
        );
    }
    if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
        const range = Number.isInteger(value)
            ? `>= ${Number.MIN_SAFE_INTEGER} && <= ${Number.MAX_SAFE_INTEGER}`
            : 'an integer';
        const received = Number.isInteger(value) ? addNumericSeparator(String(value)) : String(value);
        throw withCode(
            new RangeError(`The value of "options.maxQueue" is out of range. It must be ${range}. Received ${received}`),
            'ERR_OUT_OF_RANGE',
        );
    }
}

function watchError(error: unknown, path: string): Error {
    const normalized = normalizeFsErrnoError(error, 'watch', path);
    if ('path' in normalized) Reflect.set(normalized, 'filename', path);
    return normalized;
}

export async function* watch(path: PathLike, options: WatchOptions = {}): AsyncIterableIterator<WatchEvent> {
    validateOptions(options);
    if (options.recursive != null) validateBoolean(options.recursive, 'options.recursive');
    const pathStr = pathToString(path);
    if (pathStr.includes('\0')) {
        const received = pathStr.replaceAll('\0', '\\x00');
        throw withCode(
            new TypeError(`The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received '${received}'`),
            'ERR_INVALID_ARG_VALUE',
        );
    }
    const { persistent = true, recursive = false, encoding = 'utf8', maxQueue = 2048, overflow = 'ignore', signal } = options;
    validateBoolean(persistent, 'options.persistent');
    validateBoolean(recursive, 'options.recursive');
    validateQueueSize(maxQueue);
    if (overflow !== 'ignore' && overflow !== 'error') {
        throw withCode(
            new TypeError(`The property 'options.overflow' must be one of: 'ignore', 'error'. Received '${String(overflow)}'`),
            'ERR_INVALID_ARG_VALUE',
        );
    }
    validateAbortSignal(signal, 'options.signal');
    if (encoding && !Buffer.isEncoding(encoding)) {
        throw withCode(
            new TypeError(`The argument 'encoding' is invalid encoding. Received '${String(encoding)}'`),
            'ERR_INVALID_ARG_VALUE',
        );
    }
    if (signal?.aborted) throw makeAbortError(signal);

    let pending = Promise.withResolvers<void>();
    const queue: Array<WatchEvent | Error> = [];
    let watcher: CModuleFSWatch.FsWatcher | undefined;
    let abortListener: ReturnType<typeof addAbortListener> | undefined;
    let failed = false;
    const onAbort = (): void => {
        watcher?.close();
        pending.resolve();
    };
    const onError = (error: unknown): void => {
        if (failed) return;
        failed = true;
        queue.push(watchError(error, pathStr));
        watcher?.close();
        pending.resolve();
    };

    try {
        if (signal) abortListener = addAbortListener(signal, onAbort);
        try {
            watcher = nsfswatch.watch(pathStr, (filename, eventType) => {
                if (failed) return;
                if (queue.length < maxQueue) {
                    const decoded = filename === null || !encoding || encoding === 'utf8' || encoding === 'utf-8'
                        ? filename
                        : decodeBuffer(engine.encodeString(filename), encoding);
                    queue.push({ eventType, filename: decoded });
                } else if (overflow === 'error') {
                    queue.length = 0;
                    failed = true;
                    queue.push(withCode(new Error(`fs.watch() queued more than ${maxQueue} events`), 'ERR_FS_WATCH_QUEUE_OVERFLOW'));
                    watcher?.close();
                } else {
                    process.emitWarning('fs.watch maxQueue exceeded');
                    return;
                }
                pending.resolve();
            }, recursive, onError);
            if (!persistent) watcher.unref();
        } catch (error) {
            throw watchError(error, pathStr);
        }

        while (!signal?.aborted) {
            await pending.promise;
            while (queue.length > 0) {
                const item = queue.shift()!;
                if (item instanceof Error) throw item;
                yield item;
            }
            pending = Promise.withResolvers<void>();
        }
        if (signal?.aborted) throw makeAbortError(signal);
    } finally {
        abortListener?.remove();
        watcher?.close();
    }
}
