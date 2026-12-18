// re-export all exports
export * from './mod';

// default re-export
import { assert } from './mod';
import * as asserts from './mod';

declare const __CNO_EMBEDDED__: boolean | undefined;

const assertion = Object.assign(assert, asserts);
delete (assertion as typeof assertion & { default?: unknown }).default;
if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = assertion;
export default assertion;
