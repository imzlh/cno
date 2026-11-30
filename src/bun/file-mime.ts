import { basename } from '../utils/path';
import { MIME_NAMES, MIME_LENGTH_OFFSETS } from './file-mime-data';

export interface FileContentType {
    readonly value: string;
    readonly inheritable: boolean;
}

export const EMPTY_CONTENT_TYPE: FileContentType = Object.freeze({ value: '', inheritable: false });

const INFERRED_CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze(Object.assign(
    Object.create(null) as Record<string, string>,
    {
        avif: 'image/avif',
        bmp: 'image/x-ms-bmp',
        cjs: 'text/javascript;charset=utf-8',
        css: 'text/css;charset=utf-8',
        csv: 'text/csv',
        cts: 'text/javascript;charset=utf-8',
        eot: 'application/vnd.ms-fontobject',
        gif: 'image/gif',
        gz: 'application/gzip',
        htm: 'text/html;charset=utf-8',
        html: 'text/html;charset=utf-8',
        ico: 'image/x-icon',
        jpeg: 'image/jpeg',
        jpg: 'image/jpeg',
        js: 'text/javascript;charset=utf-8',
        json: 'application/json;charset=utf-8',
        jsx: 'text/javascript;charset=utf-8',
        map: 'application/json;charset=utf-8',
        md: 'text/markdown',
        mjs: 'text/javascript;charset=utf-8',
        mp3: 'audio/mpeg',
        mp4: 'video/mp4',
        mts: 'text/javascript;charset=utf-8',
        otf: 'font/otf',
        pdf: 'application/pdf',
        png: 'image/png',
        svg: 'image/svg+xml',
        tar: 'application/x-tar',
        ts: 'text/javascript;charset=utf-8',
        tsx: 'text/javascript;charset=utf-8',
        ttf: 'font/ttf',
        txt: 'text/plain;charset=utf-8',
        wasm: 'application/wasm',
        wav: 'audio/x-wav',
        webm: 'video/webm',
        webmanifest: 'application/manifest+json',
        webp: 'image/webp',
        woff: 'font/woff',
        woff2: 'font/woff2',
        xml: 'application/xml',
        yaml: 'text/yaml',
        yml: 'text/yaml',
        zip: 'application/zip',
    },
));

function parseContentType(value: string | undefined): FileContentType {
    if (value === undefined || value === '' || /[^\x20-\x7e]/.test(value)) return EMPTY_CONTENT_TYPE;
    const length = value.length;
    const end = MIME_LENGTH_OFFSETS[length + 1];
    if (end !== undefined) {
        for (let offset = MIME_LENGTH_OFFSETS[length]; offset < end; offset += length + 1) {
            if (!MIME_NAMES.startsWith(value, offset)) continue;
            let canonical = value;
            switch (value) {
                case 'application/webassembly':
                    canonical = 'application/wasm';
                    break;
                case 'application/javascript':
                case 'text/javascript':
                case 'text/jsx':
                    canonical = 'text/javascript;charset=utf-8';
                    break;
                case 'application/json':
                case 'text/css':
                case 'text/html':
                case 'text/plain':
                    canonical = `${value};charset=utf-8`;
                    break;
                case 'application/x-www-form-urlencoded':
                    canonical = 'application/x-www-form-urlencoded;charset=UTF-8';
                    break;
            }
            return { value: canonical, inheritable: true };
        }
    }
    return { value: value.toLowerCase(), inheritable: false };
}

export function resolveFileContentType(path: string | undefined, type: string | undefined): FileContentType {
    const explicit = parseContentType(type);
    if (explicit.value !== '') return explicit;
    const name = path === undefined ? '' : basename(path).toLowerCase();
    const extension = name.lastIndexOf('.') >= 0 ? name.slice(name.lastIndexOf('.') + 1) : '';
    return { value: INFERRED_CONTENT_TYPES[extension] ?? 'application/octet-stream', inheritable: true };
}

export function resolveSliceContentType(parent: FileContentType, type: string | undefined): FileContentType {
    const candidate = parseContentType(type);
    return candidate.value === '' && parent.inheritable ? parent : candidate;
}
