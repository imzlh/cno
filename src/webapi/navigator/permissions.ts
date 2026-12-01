import type { PermissionDescriptor, PermissionName, PermissionStatus, Permissions } from './types';
import { EventTarget, Event } from '../events';

const permissionNames: ReadonlySet<string> = new Set<PermissionName>([
    'geolocation',
    'notifications',
    'push',
    'midi',
    'camera',
    'microphone',
    'speaker',
    'device-info',
    'background-sync',
    'bluetooth',
    'persistent-storage',
    'ambient-light-sensor',
    'accelerometer',
    'gyroscope',
    'magnetometer',
    'clipboard-read',
    'clipboard-write',
    'payment-handler',
    'idle-detection',
    'screen-wake-lock',
    'window-management',
    'local-fonts',
]);

const grantedPermissions: Set<PermissionName> = new Set([
    'persistent-storage',
    'clipboard-read',
    'clipboard-write',
    'background-sync',
]);

const isPermissionName = (name: unknown): name is PermissionName => {
    return typeof name === 'string' && permissionNames.has(name);
};

const getPermissionName = (permissionDescriptor: PermissionDescriptor): PermissionName => {
    if (!permissionDescriptor || typeof permissionDescriptor !== 'object') {
        throw new TypeError('Permission descriptor must be an object');
    }

    const { name } = permissionDescriptor;
    if (!isPermissionName(name)) {
        throw new TypeError('Permission descriptor has an invalid name');
    }

    return name;
};

class PermissionStatusImpl extends EventTarget implements PermissionStatus {
    readonly name: PermissionName;
    private _state: string;
    onchange: EventListener | null = null;

    constructor(name: PermissionName, state: string) {
        super();
        this.name = name;
        this._state = state;
    }

    get state(): string {
        return this._state;
    }

    setState(state: string): void {
        if (this._state !== state) {
            this._state = state;
            if (this.onchange) {
                this.onchange(new Event('change'));
            }
            this.dispatchEvent(new Event('change'));
        }
    }
}

class PermissionsImpl implements Permissions {
    private _statuses: Map<string, PermissionStatusImpl> = new Map();

    async query(permissionDescriptor: PermissionDescriptor): Promise<PermissionStatus> {
        const name = getPermissionName(permissionDescriptor);

        let status = this._statuses.get(name);
        if (status) {
            return status;
        }

        const state = grantedPermissions.has(name) ? 'granted' : 'prompt';
        status = new PermissionStatusImpl(name, state);
        this._statuses.set(name, status);
        return status;
    }
}

export function createPermissions(): Permissions {
    return new PermissionsImpl();
}

export { PermissionStatusImpl };
