/**
 * Node.js fs module
 * Based on CModuleFS and CModuleAsyncFS implementation
 */

import * as fs from './mod';

declare const __CNO_EMBEDDED__: boolean | undefined;

const fsModule: typeof fs = { ...fs };
delete (fsModule as { default?: unknown }).default;

if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = fsModule;
export default fsModule;
export * from './mod';
