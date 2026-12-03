export * from './mod';
import process from './mod';

declare const __CNO_EMBEDDED__: boolean | undefined;

if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = process;
export default process;
