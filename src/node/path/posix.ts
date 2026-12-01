import { posixPathApi, win32PathApi } from './_shared';

export const {
    sep, delimiter, _makeLong, basename, dirname, extname, format, isAbsolute, join,
    matchesGlob, normalize, parse, relative, resolve, toNamespacedPath,
} = posixPathApi;
export const posix = posixPathApi;
export const win32 = win32PathApi;

export default posixPathApi;
