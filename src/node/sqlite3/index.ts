export * from './mod';
import sqlite from './mod';

declare const __CNO_EMBEDDED__: boolean | undefined;

if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = sqlite;
export default sqlite;
