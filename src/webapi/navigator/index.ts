import type { BatteryManager } from './types';
import { createPermissions } from './permissions';
import { createStorageManager } from './storage';
import { createNetworkInformation } from './connection';
import { createDirectSockets } from './sockets';
import { DOMException, EventTarget } from '../events';
import { LockManager } from '../lock';
import { getEnv } from '../../utils/env';

const os = import.meta.use('os');
const engine = import.meta.use('engine');
const uname = os.uname();

function getLanguage(): string {
    const lang = getEnv('LANG') || getEnv('LC_ALL') || getEnv('LC_MESSAGES');
    if (lang) {
        const match = lang.match(/^([a-z]{2}_[A-Z]{2})/);
        if (match) return match[1].replace('_', '-');
        const base = lang.match(/^([a-z]{2})/);
        if (base) return base[1];
    }
    return 'en-US';
}

function getPlatform(): string {
    switch (uname.sysname) {
        case 'Linux': return `Linux ${uname.machine}`;
        case 'Darwin': return 'MacIntel';
        case 'Windows_NT': return 'win32';
        default:
            return uname.machine.includes('MSYS') || uname.machine.includes('MINGW')
                ? 'win32'
                : `${uname.sysname} ${uname.machine}`;
    }
}

function getUserAgent(): string {
    const archMap: Record<string, string> = {
        x86_64: 'x86_64',
        amd64: 'x86_64',
        aarch64: 'arm64',
        arm64: 'arm64',
        i386: 'i686',
        i686: 'i686',
    };
    const arch = archMap[uname.machine] || uname.machine;
    const platformInfo = uname.sysname === 'Linux' ? `X11; Linux ${arch}`
        : uname.sysname === 'Darwin' ? 'Macintosh; Intel Mac OS X 10_15_7'
        : uname.sysname === 'Windows_NT' ? 'Windows NT 10.0; Win64; x64'
        : `${uname.sysname}; ${arch}`;
    return `Mozilla/5.0 (${platformInfo}) AppleWebKit/537.36 (KHTML, like Gecko) deno/2.8 cno/${engine.versions.core} Safari/537.36`;
}

// Held by the prototype getter; one instance per realm.
const _lockManager = new LockManager();

type ClipboardWriteItem = unknown;
type NavigatorShareData = {
    title?: string;
    text?: string;
    url?: string;
    files?: readonly unknown[];
};
type ImplementedNavigator = Omit<Navigator, 'gpu'>;

class BatteryManagerImpl extends EventTarget implements BatteryManager {
    readonly charging: boolean = true;
    readonly chargingTime: number = 0;
    readonly dischargingTime: number = Infinity;
    readonly level: number = 1;
    onchange: EventListener | null = null;
}

class ClipboardImpl {
    #text = '';

    async readText(): Promise<string> {
        return this.#text;
    }

    async writeText(text: string): Promise<void> {
        this.#text = String(text);
    }

    async read(): Promise<never> {
        throw new DOMException('Clipboard.read() is not supported in this environment', 'NotSupportedError');
    }

    async write(_items: readonly ClipboardWriteItem[]): Promise<never> {
        throw new DOMException('Clipboard.write() is not supported in this environment', 'NotSupportedError');
    }
}

class NavigatorUADataImpl implements NavigatorUAData {
    readonly brands: NavigatorUABrandVersion[];
    readonly mobile = false;
    readonly platform: string;

    constructor(platform: string, version: string) {
        this.platform = platform;
        this.brands = [{ brand: 'cno', version }];
    }

    async getHighEntropyValues(hints: string[]): Promise<UADataValues> {
        const result: UADataValues = this.toJSON();
        for (const hint of hints) {
            if (hint === 'fullVersionList') {
                Reflect.set(result, 'fullVersionList', this.brands);
            }
        }
        return result;
    }

    toJSON(): UALowEntropyJSON {
        return {
            brands: this.brands,
            mobile: this.mobile,
            platform: this.platform,
        };
    }
}

class NavigatorImpl implements ImplementedNavigator {
    private _permissions: ReturnType<typeof createPermissions>;
    private _storage: ReturnType<typeof createStorageManager>;
    private _networkInfo: ReturnType<typeof createNetworkInformation>;
    private _opensocket: ReturnType<typeof createDirectSockets>;
    private _battery: BatteryManager | null = null;
    private _clipboard = new ClipboardImpl();
    private _userAgentData: NavigatorUAData;

    constructor() {
        this._permissions = createPermissions();
        this._storage = createStorageManager();
        this._networkInfo = createNetworkInformation();
        this._opensocket = createDirectSockets();
        this._userAgentData = new NavigatorUADataImpl(getPlatform(), getUserAgent().substring(8));
    }

    get gpu(): undefined {
        return undefined;
    }

    get platform(): string {
        return getPlatform();
    }

    get userAgent(): string {
        return getUserAgent();
    }

    get userAgentData(): NavigatorUAData {
        return this._userAgentData;
    }

    get vendor(): string {
        return 'cno';
    }

    get appName(): string {
        return 'Netscape';
    }

    get appVersion(): string {
        return getUserAgent().substring(8);
    }

    get language(): string {
        return getLanguage();
    }

    get languages(): string[] {
        const lang = getLanguage();
        return [lang, lang.split('-')[0]];
    }

    get hardwareConcurrency(): number {
        return os.availableParallelism();
    }

    get deviceMemory(): number {
        const totalGB = os.memoryUsage()['os.total'] / (1024 * 1024 * 1024);
        for (const step of [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512]) {
            if (totalGB <= step) return step;
        }
        return 512;
    }

    get cookieEnabled(): boolean {
        return false;
    }

    get product(): string {
        return 'Gecko';
    }

    get productSub(): string {
        return '20030107';
    }

    get vendorSub(): string {
        return '';
    }

    get pdfViewerEnabled(): boolean {
        return false;
    }

    javaEnabled(): boolean {
        return false;
    }

    get onLine(): boolean {
        let interfaces: ReturnType<typeof os.networkInterfaces>;
        try {
            interfaces = os.networkInterfaces();
        } catch {
            return false;
        }
        for (const iface of interfaces) {
            if (!iface.internal && iface.address) {
                return true;
            }
        }
        return false;
    }

    get connection() {
        return this._networkInfo;
    }

    get permissions() {
        return this._permissions;
    }

    get storage() {
        return this._storage;
    }

    get opensocket() {
        return this._opensocket;
    }

    get locks(): LockManager {
        return _lockManager;
    }

    get clipboard() {
        return this._clipboard;
    }

    async getBattery(): Promise<BatteryManager> {
        if (!this._battery) {
            this._battery = new BatteryManagerImpl();
        }
        return this._battery;
    }

    sendBeacon(url: string, data?: BodyInit): boolean {
        const fetchOptions: RequestInit = {
            method: 'POST',
            keepalive: true,
            body: data,
        };
        fetch(url, fetchOptions).catch(() => {});
        return true;
    }

    vibrate(pattern: number | number[]): boolean {
        return false;
    }

    canShare(data?: NavigatorShareData): boolean {
        return false;
    }

    async share(data: NavigatorShareData): Promise<void> {
        throw new DOMException('Web Share API is not supported in this environment', 'NotSupportedError');
    }
}

// Built on first read: the constructor runs os.uname()/networkInterfaces() and allocates
// several sub-objects that most short scripts never touch.
let _navigator: NavigatorImpl | undefined;
function getNavigator(): NavigatorImpl {
    return _navigator ??= new NavigatorImpl();
}

function NavigatorCtor(): never {
    throw new TypeError('Illegal constructor');
}
NavigatorCtor.prototype = NavigatorImpl.prototype;

function NavigatorUADataCtor(): never {
    throw new TypeError('Illegal constructor');
}
NavigatorUADataCtor.prototype = NavigatorUADataImpl.prototype;

Object.defineProperty(globalThis, 'navigator', {
    get: getNavigator,
    enumerable: true,
    configurable: true,
});
Object.defineProperty(globalThis, 'Navigator', {
    value: NavigatorCtor,
    writable: true,
    enumerable: false,
    configurable: true,
});
Object.defineProperty(globalThis, 'NavigatorUAData', {
    value: NavigatorUADataCtor,
    writable: true,
    enumerable: false,
    configurable: true,
});

export { NavigatorImpl };
