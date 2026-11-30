import { appendPathPart, isAbsolutePath, join, resolvePath } from '../../utils/path';
import { isWindows } from '../../utils/platform';
import type { WhichOptions } from 'bun';

const fs = import.meta.use('fs');
const os = import.meta.use('os');

export type { WhichOptions };

function toStringValue(value: unknown): string {
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a symbol to a string');
    return String(value);
}

function getEnv(name: string): string | undefined {
    try {
        return os.getenv(name) ?? undefined;
    } catch {
        return undefined;
    }
}

function currentDirectory(): string {
    return os.cwd;
}

function isExecutableFile(path: string): boolean {
    try {
        if (!fs.stat(path).isFile) return false;
        fs.access(path, fs.X_OK);
        return true;
    } catch {
        return false;
    }
}

function windowsCandidates(command: string): string[] {
    const exts = (getEnv('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((ext) => ext.trim())
        .filter(Boolean);
    const lower = command.toLowerCase();
    if (exts.some((ext) => lower.endsWith(ext.toLowerCase()))) return [command];
    return exts.map((ext) => command + ext);
}

/**
 * Resolve a command name to the path of an executable file, or null.
 * Mirrors Bun.which: names containing a path separator are resolved against
 * `cwd` and not searched in PATH; empty PATH entries are skipped so the current
 * directory is never searched implicitly.
 */
export const which = (command: string, options: WhichOptions = {}): string | null => {
    command = command == null ? '' : toStringValue(command);

    const optionObject = options !== null && (typeof options === 'object' || typeof options === 'function')
        ? options
        : {};
    // Bun reads and converts both option fields once, in this order, before
    // checking the command or touching the filesystem.
    const pathOption = optionObject.PATH;
    const searchPath = pathOption == null
        ? getEnv('PATH') ?? getEnv('Path') ?? ''
        : toStringValue(pathOption);
    const cwdOption = optionObject.cwd;
    const processCwd = currentDirectory();
    const cwdValue = cwdOption == null ? processCwd : toStringValue(cwdOption);
    const cwd = isWindows ? resolvePath(cwdValue, processCwd) : cwdValue;

    if (command.length === 0) return null;

    const names = isWindows ? windowsCandidates(command) : [command];
    const hasSeparator = command.includes('/') || (isWindows && command.includes('\\'));

    if (hasSeparator) {
        for (const name of names) {
            let candidate = name;
            if (!isAbsolutePath(name)) {
                if (!cwd) return null;
                candidate = isWindows
                    ? resolvePath(name, cwd)
                    : `${cwd.replace(/\/+$/, '')}/${name.startsWith('./') ? name.slice(2) : name}`;
            }
            if (isExecutableFile(candidate)) return candidate;
        }
        return null;
    }

    const delimiter = isWindows ? ';' : ':';
    const dirs = searchPath
        .split(delimiter)
        .filter((dir) => dir.length > 0)
        .map((dir) => {
            if (isAbsolutePath(dir)) return dir;
            if (isWindows) return resolvePath(dir, cwd);
            if (!isAbsolutePath(cwd)) return dir;
            return `${cwd.replace(/\/+$/, '')}/${dir}`;
        });
    for (const dir of dirs) {
        for (const name of names) {
            // Preserve symlink traversal through `..` until the filesystem resolves it.
            const candidate = isWindows ? join(dir, name) : appendPathPart(dir, name);
            if (isExecutableFile(candidate)) return candidate;
        }
    }
    return null;
};
