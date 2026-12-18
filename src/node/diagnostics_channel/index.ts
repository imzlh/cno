import * as mod from './mod';

export * from './mod';
const publicMod = { ...mod };
delete (publicMod as { default?: unknown }).default;
export default publicMod;
