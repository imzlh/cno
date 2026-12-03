import { posixPathApi, win32PathApi } from './_shared';

declare const __CNO_EMBEDDED__: boolean | undefined;

const os = import.meta.use('os');

const platformPath = os.platform === 'windows' || os.platform === 'win32'
    ? win32PathApi
    : posixPathApi;

export const {
    sep, delimiter, _makeLong, basename, dirname, extname, format, isAbsolute, join,
    matchesGlob, normalize, parse, relative, resolve, toNamespacedPath,
} = platformPath;

export const posix = posixPathApi;
export const win32 = win32PathApi;

// Node exports the platform flavour object itself (with .posix/.win32 already
// cross-linked on it), so `path === path.win32` holds on Windows. Rebuilding a
// fresh literal here would break that identity check for no benefit.
// No cast: `platformPath` is already a fully-typed PathApi, and casting to
// `typeof import('node:path')` referenced types this project does not ship.
if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = platformPath;
export default platformPath;
