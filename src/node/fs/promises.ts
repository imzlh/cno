/**
 * Node.js fs/promise module
 * Based on CModuleFS and CModuleAsyncFS implementation
 */

import * as promises from "./_promises";

export * from "./_promises";
export default { ...promises };
