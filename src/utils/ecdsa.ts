function writeAsn1Length(length: number): number[] {
    if (length < 0x80) {
        return [length];
    }
    const out: number[] = [];
    let value = length;
    while (value > 0) {
        out.unshift(value & 0xff);
        value >>>= 8;
    }
    out.unshift(0x80 | out.length);
    return out;
}

function normalizeDerInteger(bytes: Uint8Array): Uint8Array {
    // Do not strip a leading 0x04: that is the EC point prefix, not part of r/s.
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) {
        start++;
    }
    const trimmed = bytes.subarray(start);
    if ((trimmed[0] ?? 0) & 0x80) {
        const out = new Uint8Array(trimmed.length + 1);
        out.set(trimmed, 1);
        return out;
    }
    return trimmed;
}

export function encodeEcdsaDer(bytes: Uint8Array): ArrayBuffer {
    const size = bytes.length / 2;
    const r = normalizeDerInteger(bytes.subarray(0, size));
    const s = normalizeDerInteger(bytes.subarray(size));
    const rLen = writeAsn1Length(r.length);
    const sLen = writeAsn1Length(s.length);
    const bodyLength = 2 + rLen.length + r.length + sLen.length + s.length;
    const seqLen = writeAsn1Length(bodyLength);
    const out = new Uint8Array(1 + seqLen.length + bodyLength);
    let offset = 0;
    out[offset++] = 0x30;
    out.set(seqLen, offset); offset += seqLen.length;
    out[offset++] = 0x02;
    out.set(rLen, offset); offset += rLen.length;
    out.set(r, offset); offset += r.length;
    out[offset++] = 0x02;
    out.set(sLen, offset); offset += sLen.length;
    out.set(s, offset);
    return out.buffer;
}
