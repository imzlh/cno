export * from './mod';

import test, { describe, it, MockFunctionContext, suite, TestContext } from './mod';

declare const __CNO_EMBEDDED__: boolean | undefined;

const testModule: typeof test & Pick<typeof import('./mod'),
    'describe' | 'it' | 'MockFunctionContext' | 'suite' | 'TestContext'> =
    Object.assign(test, { describe, it, MockFunctionContext, suite, TestContext });
if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = testModule;
export default testModule;
