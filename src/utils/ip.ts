export function isIPv4(input: string): boolean {
    if (typeof input !== 'string') return false;
    const parts = input.split('.');
    if (parts.length !== 4) return false;
    return parts.every(part => {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
        const num = Number(part);
        return num <= 255;
    });
}

function parseIpv4Number(input: string): number | null {
    if (input === '') return null;
    let radix = 10;
    let digits = input;
    if (/^0[xX]/.test(digits)) {
        radix = 16;
        digits = digits.slice(2);
    } else if (digits.length > 1 && digits.startsWith('0')) {
        radix = 8;
        digits = digits.slice(1);
    }
    if (!digits) return 0;
    if (!(radix === 16 ? /^[\da-fA-F]+$/ : radix === 8 ? /^[0-7]+$/ : /^\d+$/).test(digits)) return null;
    const value = Number.parseInt(digits, radix);
    return Number.isSafeInteger(value) && value <= 0xFFFFFFFF ? value : null;
}

function endsInIpv4Number(parts: readonly string[]): boolean {
    const last = parts[parts.length - 1]!;
    return parseIpv4Number(last) !== null || /^\d+$/.test(last) || /^0[xX][\da-fA-F]*$/.test(last);
}

export function parseIpv4Host(host: string): string | null {
    const parts = host.split('.');
    if (parts[parts.length - 1] === '') parts.pop();
    if (!parts.length || !endsInIpv4Number(parts)) return host;
    if (parts.length > 4) return null;

    const numbers: number[] = [];
    for (const part of parts) {
        const number = parseIpv4Number(part);
        if (number === null) return null;
        numbers.push(number);
    }
    for (let index = 0; index < numbers.length - 1; index++) {
        if (numbers[index]! > 255) return null;
    }
    const lastLimit = 2 ** (8 * (5 - numbers.length));
    if (numbers[numbers.length - 1]! >= lastLimit) return null;

    let address = numbers[numbers.length - 1]!;
    for (let index = 0; index < numbers.length - 1; index++) {
        address += numbers[index]! * 2 ** (8 * (3 - index));
    }
    return [24, 16, 8, 0].map(shift => String((address >>> shift) & 0xFF)).join('.');
}

export function parseIpv6Parts(input: string): number[] | null {
    if (typeof input !== 'string') return null;
    const zoneIndex = input.indexOf('%');
    const address = zoneIndex === -1 ? input : input.slice(0, zoneIndex);
    if (zoneIndex !== -1 && (zoneIndex === input.length - 1 || input.indexOf('%', zoneIndex + 1) !== -1)) return null;
    if (!address.includes(':')) return null;

    const compression = address.indexOf('::');
    if (compression !== -1 && address.indexOf('::', compression + 2) !== -1) return null;
    const leftText = compression === -1 ? address : address.slice(0, compression);
    const rightText = compression === -1 ? '' : address.slice(compression + 2);
    const left = leftText ? leftText.split(':') : [];
    const right = rightText ? rightText.split(':') : [];
    if (left.some(part => part === '') || right.some(part => part === '')) return null;

    const parseSide = (parts: string[], isRight: boolean): number[] | null => {
        const values: number[] = [];
        for (let index = 0; index < parts.length; index++) {
            const part = parts[index];
            if (part.includes('.')) {
                const isLastPart = index === parts.length - 1 && (isRight || compression === -1);
                if (!isLastPart || !isIPv4(part)) return null;
                const bytes = part.split('.').map(Number);
                values.push((bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3]);
                continue;
            }
            if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
            values.push(Number.parseInt(part, 16));
        }
        return values;
    };

    const leftValues = parseSide(left, false);
    const rightValues = parseSide(right, true);
    if (!leftValues || !rightValues) return null;
    const supplied = leftValues.length + rightValues.length;
    if (compression === -1) return supplied === 8 ? leftValues : null;
    if (supplied >= 8) return null;
    return [...leftValues, ...Array(8 - supplied).fill(0), ...rightValues];
}

export function formatIpv6(input: string): string | null {
    if (input.includes('%')) return null;
    const words = parseIpv6Parts(input);
    if (!words) return null;
    return formatIpv6Words(words);
}

export function formatIpv6Words(words: readonly number[]): string {
    let bestStart = -1;
    let bestLength = 1;
    for (let index = 0; index < words.length;) {
        if (words[index] !== 0) {
            index++;
            continue;
        }
        let end = index + 1;
        while (end < words.length && words[end] === 0) end++;
        if (end - index > bestLength) {
            bestStart = index;
            bestLength = end - index;
        }
        index = end;
    }

    const formatWords = (start: number, end: number) => words.slice(start, end).map(word => word.toString(16)).join(':');
    return bestStart === -1
        ? formatWords(0, words.length)
        : `${formatWords(0, bestStart)}::${formatWords(bestStart + bestLength, words.length)}`;
}
