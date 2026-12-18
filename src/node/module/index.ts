export * from './mod';

import { Module } from './mod';
import * as mod from './mod';

declare const __CNO_EMBEDDED__: boolean | undefined;

const moduleDefault = Module as typeof Module & typeof mod;

for (const key of Object.keys(mod)) {
    if (key === 'default') continue;
    if (key in moduleDefault) continue;
    const desc = Object.getOwnPropertyDescriptor(mod, key);
    if (desc) Object.defineProperty(moduleDefault, key, desc);
}

if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = moduleDefault;
export default moduleDefault;
