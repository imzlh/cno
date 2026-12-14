import { errors } from './01_errors';

const { isWorker, workerData } = import.meta.use('worker');

export const workerPermissionsDenied = isWorker
    && workerData !== null
    && typeof workerData === 'object'
    && Reflect.get(workerData, '__cno_denied_permissions') === true;

export function assertWorkerPermission(name: Deno.PermissionDescriptor['name']): void {
    if (workerPermissionsDenied) throw new errors.NotCapable(`Requires ${name} access`);
}
