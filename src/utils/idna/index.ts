import { decode as punycodeDecode, encode as punycodeEncode } from './punycode';
import { mappingTable } from './mapping-table';
import regexes from './regexes';
import { MappingStatus } from './status';

type MappingEntry = [number | [number, number], number, string?];

export interface ConversionResult {
    readonly domain: string;
    readonly error: boolean;
}

export enum BidiScope {
    Domain,
    Label,
}

function mappingFor(codePoint: number): MappingEntry | undefined {
    let low = 0;
    let high = mappingTable.length - 1;

    while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const entry = mappingTable[middle]!;
        const range = entry[0];
        const first = Array.isArray(range) ? range[0] : range;
        const last = Array.isArray(range) ? range[1] : range;

        if (first <= codePoint && last >= codePoint) return entry;
        if (first > codePoint) high = middle - 1;
        else low = middle + 1;
    }

    return undefined;
}

function mapDomain(domain: string): string {
    let mapped = '';
    for (const character of domain) {
        const entry = mappingFor(character.codePointAt(0)!);
        if (!entry) return `${mapped}${character}`;
        const status = entry[1];
        switch (status) {
            case MappingStatus.Mapped:
                mapped += entry[2];
                break;
            case MappingStatus.Ignored:
                break;
            case MappingStatus.Deviation:
            case MappingStatus.Valid:
            case MappingStatus.Disallowed:
                mapped += character;
                break;
        }
    }
    return mapped;
}

function validateLabel(label: string, isBidi: boolean): boolean {
    if (label.length === 0) return true;
    if (label.normalize('NFC') !== label || regexes.combiningMarks.test(Array.from(label)[0]!)) return false;
    if (label.startsWith('xn--') || label.includes('.')) return false;

    for (const character of label) {
        const status = mappingFor(character.codePointAt(0)!)?.[1];
        if (status !== MappingStatus.Valid && status !== MappingStatus.Deviation) return false;
    }

    let lastJoiner = 0;
    const characters = Array.from(label);
    for (let index = 0; index < characters.length; index++) {
        const character = characters[index]!;
        if (character !== '\u200c' && character !== '\u200d') continue;
        if (index > 0 && regexes.combiningClassVirama.test(characters[index - 1]!)) continue;
        if (character === '\u200c') {
            const next = characters.indexOf('\u200c', index + 1);
            const between = characters.slice(lastJoiner, next < 0 ? undefined : next);
            if (regexes.validZWNJ.test(between.join(''))) {
                lastJoiner = index + 1;
                continue;
            }
        }
        return false;
    }

    if (!isBidi) return true;
    const first = characters[0]!;
    const rtl = regexes.bidiS1RTL.test(first);
    if (!rtl && !regexes.bidiS1LTR.test(first)) return false;
    if (rtl) {
        return regexes.bidiS2.test(label)
            && regexes.bidiS3.test(label)
            && !(regexes.bidiS4EN.test(label) && regexes.bidiS4AN.test(label));
    }
    return regexes.bidiS5.test(label) && regexes.bidiS6.test(label);
}

function domainIsBidi(labels: readonly string[]): boolean {
    const decoded = labels.map(label => {
        if (!label.startsWith('xn--')) return label;
        try {
            return punycodeDecode(label.slice(4));
        } catch {
            return '';
        }
    }).join('.');
    return regexes.bidiDomain.test(decoded);
}

function processDomain(domain: string, bidiScope: BidiScope): ConversionResult {
    const mapped = mapDomain(domain).normalize('NFC');
    const labels = mapped.split('.');
    const domainHasBidi = bidiScope === BidiScope.Domain && domainIsBidi(labels);
    let error = false;

    for (let index = 0; index < labels.length; index++) {
        const original = labels[index]!;
        let label = original;
        let labelError = false;
        if (label.startsWith('xn--')) {
            if (/[^\x00-\x7f]/.test(label)) {
                labelError = true;
            } else try {
                label = punycodeDecode(label.slice(4));
            } catch {
                labelError = true;
            }
            if (label.length === 0 || !/[^\x00-\x7f]/.test(label)) labelError = true;
        }

        const isBidi = bidiScope === BidiScope.Domain ? domainHasBidi : regexes.bidiDomain.test(label);
        if (!labelError && !validateLabel(label, isBidi)) labelError = true;
        if (labelError) {
            error = true;
            labels[index] = original;
        } else {
            labels[index] = label;
        }
    }

    return { domain: labels.join('.'), error };
}

export function convertToASCII(domain: string, bidiScope = BidiScope.Domain): ConversionResult {
    const result = processDomain(domain, bidiScope);
    let error = result.error;
    const labels = result.domain.split('.').map(label => {
        if (!/[^\x00-\x7f]/.test(label)) return label;
        try {
            return `xn--${punycodeEncode(label)}`;
        } catch {
            error = true;
            return label;
        }
    });
    return { domain: labels.join('.'), error };
}

export function convertToUnicode(domain: string, bidiScope = BidiScope.Domain): ConversionResult {
    return processDomain(domain, bidiScope);
}

export function toASCII(domain: string): string | null {
    const result = convertToASCII(domain);
    return result.error ? null : result.domain;
}
