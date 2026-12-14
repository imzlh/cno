import { isPipelineOptions, runPipeline, watchFinished, type CompletionOptions } from './lifecycle';
import type { Stream } from './mod';

export function pipeline(...streams: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const tail = streams[streams.length - 1];
        const options = isPipelineOptions(tail) ? tail : undefined;
        if (options) streams.pop();
        runPipeline(streams, (error, value) => error ? reject(error) : resolve(value), options ?? {});
    });
}

export function finished(
    stream: Stream | globalThis.ReadableStream | globalThis.WritableStream,
    options?: CompletionOptions,
): Promise<void> {
    return new Promise((resolve, reject) => {
        watchFinished(stream, options, error => error === undefined ? resolve() : reject(error));
    });
}
