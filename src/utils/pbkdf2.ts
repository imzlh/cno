export function derivePbkdf2(
    saltBytes: Uint8Array,
    iterations: number,
    keylen: number,
    hashLen: number,
    hmac: (data: Uint8Array) => ArrayBuffer,
): ArrayBuffer {
    const blocks = Math.ceil(keylen / hashLen);
    const out = new Uint8Array(blocks * hashLen);

    for (let block = 1; block <= blocks; block++) {
        const input = new Uint8Array(saltBytes.length + 4);
        input.set(saltBytes);
        input[input.length - 4] = (block >>> 24) & 0xff;
        input[input.length - 3] = (block >>> 16) & 0xff;
        input[input.length - 2] = (block >>> 8) & 0xff;
        input[input.length - 1] = block & 0xff;

        let digest = new Uint8Array(hmac(input));
        const blockResult = new Uint8Array(digest);
        for (let iteration = 1; iteration < iterations; iteration++) {
            digest = new Uint8Array(hmac(digest));
            for (let index = 0; index < hashLen; index++) blockResult[index] ^= digest[index];
        }
        out.set(blockResult, (block - 1) * hashLen);
    }

    return out.slice(0, keylen).buffer;
}
