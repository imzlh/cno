import { posixPathApi, win32PathApi } from './_shared';

declare const __CNO_EMBEDDED__: boolean | undefined;

export const {
    sep, delimiter, _makeLong, basename, dirname, extname, format, isAbsolute, join,
    matchesGlob, normalize, parse, relative, resolve, toNamespacedPath,
} = win32PathApi;
export const posix = posixPathApi;
export const win32 = win32PathApi;

if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = win32PathApi;
export default win32PathApi;
