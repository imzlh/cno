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
