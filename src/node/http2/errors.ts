/** node:http2 error factories and the h2-availability gate. */

import { h2Available } from '@cnojs/http/h2-native';
import { describeReceivedCompat as describeReceived, withCode } from '../_internal/errors';

// Node's ERR_INVALID_ARG_TYPE "Received …" suffix, for the common cases.
export { describeReceived };

/* ── Node-shaped errors ───────────────────────────────────────────
 * Every error on the connection/server path carries a `.code`. Callers in this
 * module's ecosystem branch on `err.code`, and a bare `Error` makes an h2
 * failure indistinguishable from an unrelated one.
 */

export function invalidArgType(name: string, expected: string, value: unknown): TypeError & { code: string } {
    return Object.assign(
        new TypeError(`The "${name}" argument must be ${expected}. Received ${describeReceived(value)}`),
        { code: 'ERR_INVALID_ARG_TYPE' },
    );
}

export function invalidUrl(input: unknown): TypeError & { code: string; input?: string } {
    return Object.assign(new TypeError('Invalid URL'), {
        code: 'ERR_INVALID_URL',
        input: typeof input === 'string' ? input : String(input),
    });
}

export function unsupportedProtocol(protocol: string): Error & { code: string } {
    return Object.assign(new Error(`protocol "${protocol}" is unsupported.`), {
        code: 'ERR_HTTP2_UNSUPPORTED_PROTOCOL',
    });
}

export function h2Unavailable(): Error & { code: string } {
    // Message text is load-bearing for existing tests; the code is the new part.
    return Object.assign(
        new Error('HTTP/2 is not available in this build (compile with -DCNO_EMBED_EXT_H2=ON)'),
        { code: 'ERR_HTTP2_UNAVAILABLE' },
    );
}

export function h2Error(code: string, message: string): Error & { code: string } {
    return withCode(new Error(message), code);
}

export function ensureH2(): void {
    if (!h2Available()) throw h2Unavailable();
}

export function invalidArgValue(name: string, value: unknown, reason?: string): TypeError & { code: string } {
    const shown = typeof value === 'string' ? `'${value}'` : describeReceived(value);
    return Object.assign(
        new TypeError(`The argument '${name}' ${reason ?? 'is invalid'}. Received ${shown}`),
        { code: 'ERR_INVALID_ARG_VALUE' },
    );
}

export function invalidSettingValue(name: string, value: unknown): RangeError & { code: string } {
    return Object.assign(
        new RangeError(`Invalid value for setting "${name}": ${String(value)}`),
        { code: 'ERR_HTTP2_INVALID_SETTING_VALUE' },
    );
}

export function tooManyCustomSettings(): RangeError & { code: string } {
    return Object.assign(
        new RangeError('Number of custom settings exceeds MAX_ADDITIONAL_SETTINGS'),
        { code: 'ERR_HTTP2_TOO_MANY_CUSTOM_SETTINGS' },
    );
}
