import {
    assert,
    strict as strictAssert,
    AssertionError,
    CallTracker,
    deepStrictEqual,
    doesNotMatch,
    doesNotReject,
    doesNotThrow,
    fail,
    ifError,
    match,
    notDeepStrictEqual,
    notStrictEqual,
    ok,
    partialDeepStrictEqual,
    rejects,
    strictEqual,
    throws,
} from './mod';

declare const __CNO_EMBEDDED__: boolean | undefined;

export {
    assert,
    AssertionError,
    CallTracker,
    deepStrictEqual,
    doesNotMatch,
    doesNotReject,
    doesNotThrow,
    fail,
    ifError,
    match,
    notDeepStrictEqual,
    notStrictEqual,
    ok,
    partialDeepStrictEqual,
    rejects,
    strictEqual,
    throws,
};

export const equal = strictEqual;
export const notEqual = notStrictEqual;
export const deepEqual = deepStrictEqual;
export const notDeepEqual = notDeepStrictEqual;

if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = strictAssert;
export default strictAssert;
