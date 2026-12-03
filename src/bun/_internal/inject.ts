import { getCtsBridge } from '../../node/_internal/cts-bridge';
import type { ModuleLoaderBridge } from '../../node/_internal/module-loader';

class LoaderError extends Error {
    constructor(message: string, readonly code: string) {
        super(message);
    }
}

// Lazy loader for Bun namespace
let loading = false;
Object.defineProperty(globalThis, 'Bun', {
    configurable: true,
    enumerable: true,
    get() {
        if (loading)
            throw new LoaderError('Bun global initialization is already in progress', 'ERR_BUN_GLOBAL_INITIALIZING');
        loading = true;
        try {
            const load = require;
            const bun = load('bun:index');
            const bridge = getCtsBridge() as unknown as ModuleLoaderBridge | undefined;
            const module = bridge?.getModule(load.resolve('bun:index'));
            if (!module?.loaded) {
                throw new LoaderError('Bun global initialization is already in progress', 'ERR_BUN_GLOBAL_INITIALIZING');
            }
            Object.defineProperty(globalThis, 'Bun', {
                value: bun,
                writable: false,
                configurable: false,
                enumerable: true,
            });
            return bun;
        } finally {
            loading = false;
        }
    },
});
