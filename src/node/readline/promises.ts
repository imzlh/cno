import {
    Interface as BaseInterface,
    clearLine,
    clearScreenDown,
    cursorTo,
    moveCursor,
    type ReadLineOptions,
} from './mod';
import { createAbortError } from '../_internal/errors';

export type PromisesInterface = BaseInterface & {
    question(query: string, options?: { signal?: AbortSignal }): Promise<string>;
};

export function createInterface(options: ReadLineOptions | NodeJS.ReadableStream): PromisesInterface {
    const rl = new BaseInterface(options) as PromisesInterface;
    const registerQuestion = BaseInterface.prototype._question.bind(rl);

    rl.question = (query: string, options?: { signal?: AbortSignal }): Promise<string> => {
        if (options?.signal?.aborted) {
            return Promise.reject(createAbortError(options.signal.reason));
        }
        return new Promise<string>((resolve, reject) => {
            let settled = false;
            let disposeQuestion: (() => void) | undefined;
            const onAbort = (): void => finish(() => reject(createAbortError(options?.signal?.reason)));
            const finish = (fn: () => void): void => {
                if (settled) return;
                settled = true;
                let cleanupError: unknown;
                try {
                    options?.signal?.removeEventListener('abort', onAbort);
                } catch (error) {
                    cleanupError = error;
                }
                const dispose = disposeQuestion;
                disposeQuestion = undefined;
                if (dispose) {
                    try {
                        dispose();
                    } catch (error) {
                        cleanupError ??= error;
                    }
                }
                if (cleanupError !== undefined) reject(cleanupError);
                else fn();
            };
            try {
                if (options?.signal) {
                    options.signal.addEventListener('abort', onAbort, { once: true });
                }
                disposeQuestion = registerQuestion(query, (answer: string) => finish(() => resolve(answer)));
                if (settled) disposeQuestion();
            } catch (error) {
                finish(() => reject(error));
            }
        });
    };

    return rl;
}

export const Interface = function Interface(this: unknown, options: ReadLineOptions | NodeJS.ReadableStream) {
    return createInterface(options);
} as unknown as {
    new (options: ReadLineOptions | NodeJS.ReadableStream): PromisesInterface;
    prototype: PromisesInterface;
};

Interface.prototype = BaseInterface.prototype as PromisesInterface;

/** Node's staged cursor helper: mutations buffer until commit(). */
export class Readline {
    private _stream: NodeJS.WritableStream;
    private _autoCommit: boolean;
    private _pending: string[] = [];

    constructor(stream: NodeJS.WritableStream, options?: { autoCommit?: boolean }) {
        this._stream = stream;
        this._autoCommit = options?.autoCommit ?? false;
    }

    private _stage(build: (sink: NodeJS.WritableStream) => void): this {
        if (this._autoCommit) {
            build(this._stream);
            return this;
        }
        build({ write: (chunk: string) => { this._pending.push(String(chunk)); return true; } } as NodeJS.WritableStream);
        return this;
    }

    clearLine(dir: -1 | 0 | 1): this {
        return this._stage(s => clearLine(s, dir));
    }

    clearScreenDown(): this {
        return this._stage(s => clearScreenDown(s));
    }

    cursorTo(x: number, y?: number): this {
        return this._stage(s => cursorTo(s, x, y));
    }

    moveCursor(dx: number, dy: number): this {
        return this._stage(s => moveCursor(s, dx, dy));
    }

    rollback(): this {
        this._pending = [];
        return this;
    }

    async commit(): Promise<void> {
        const data = this._pending.join('');
        this._pending = [];
        if (!data) return;
        await new Promise<void>((resolve, reject) => {
            try {
                this._stream.write(data, (err?: Error | null) => (err ? reject(err) : resolve()));
            } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }
}
