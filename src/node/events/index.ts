export * from './mod';

// default re-export
import { EventEmitter } from './mod';
import * as ev from './mod';

declare const __CNO_EMBEDDED__: boolean | undefined;

const events = Object.assign(EventEmitter, ev);
delete (events as typeof events & { default?: unknown }).default;
if (typeof __CNO_EMBEDDED__ === 'undefined') module.exports = events;
export default events;
