import path from '../path';
import type { ModuleLoaderBridge, ModuleLoaderHost, ModuleLoaderLocation } from './module-loader';

const os = import.meta.use('os');

export function createModuleLoaderHost(): ModuleLoaderHost {
    const windows = path.sep === '\\';
    const normalizeKey = (key: string): string => key.replace(/\\/g, '/');
    const toHostPath = (key: string): string => windows ? key.replace(/\//g, '\\') : key;
    return {
        get defaultParent() { return path.join(os.cwd, '__cno_require__.js'); },
        moduleIdentities: new WeakMap<object, string>(),
        toHostPath,
        createCacheView: (bridge: Partial<ModuleLoaderBridge>) => new Proxy(Object.create(null) as Record<string, unknown>, {
            get: (_target, key) => {
                if (typeof key === 'string') return bridge.cache?.get(normalizeKey(key));
            },
            has: (_target, key) => typeof key === 'string' && (bridge.cache?.has(normalizeKey(key)) ?? false),
            set: (_target, key, value) => {
                if (typeof key === 'string') bridge.cache?.set(normalizeKey(key), value);
                return true;
            },
            deleteProperty: (_target, key) => {
                if (typeof key === 'string') bridge.cache?.delete(normalizeKey(key));
                return true;
            },
            ownKeys: () => [...(bridge.cache?.keys() ?? [])].map(toHostPath),
            getOwnPropertyDescriptor: (_target, key) => {
                const cache = bridge.cache;
                if (typeof key !== 'string' || !cache?.has(normalizeKey(key))) return undefined;
                return { value: cache.get(normalizeKey(key)), enumerable: true, writable: true, configurable: true };
            },
        }),
        resolve(specifier, parent, paths, next): ModuleLoaderLocation {
            if (paths === undefined || specifier.startsWith('.') || path.isAbsolute(specifier) ||
                /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)) return next(parent);
            if (!Array.isArray(paths)) {
                throw Object.assign(new TypeError('The "options.paths" property must be an array'), { code: 'ERR_INVALID_ARG_TYPE' });
            }
            let lastError: unknown;
            for (const directory of paths) {
                if (typeof directory !== 'string') {
                    throw Object.assign(new TypeError('The "options.paths" entries must be strings'), { code: 'ERR_INVALID_ARG_TYPE' });
                }
                try {
                    return next(path.join(path.resolve(directory), '__cno_require__.js'));
                } catch (error) {
                    const code = error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
                    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND' && code !== 'ENOENT') throw error;
                    lastError = error;
                }
            }
            throw lastError ?? Object.assign(new Error(`Cannot find module '${specifier}'`), { code: 'MODULE_NOT_FOUND' });
        },
    };
}
