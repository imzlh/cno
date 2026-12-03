export * from './mod';
import constants from './mod';

declare const __CNO_EMBEDDED__: boolean | undefined;

if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = constants;
export default constants;
