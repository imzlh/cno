import * as mod from './mod';
import * as promises from './promises';

export * from './mod';
export { promises };
const publicMod = { ...mod };
delete (publicMod as { default?: unknown }).default;
export default { ...publicMod, promises };
