const engine = import.meta.use('engine');
const fs = import.meta.use('fs');
const os = import.meta.use('os');
const windows = import.meta.use('win32');

export interface TimeZone {
    name: string;
    offsetSeconds: number | ((time: number) => number);
}

interface ZoneIndex {
    root?: string;
    linkRoot?: string;
    names: Map<string, string>;
}

let index: ZoneIndex | undefined;
const recent = new Map<string, TimeZone>();

function zoneIndex(): ZoneIndex {
    if (index) return index;
    const names = new Map<string, string>();
    if (windows) {
        const catalog = windows.timeZoneNames();
        if (!catalog) return { names };
        for (const [alias, name] of Object.entries(catalog)) {
            names.set(alias.toLowerCase(), name);
        }
        return index = { names };
    }
    let root = '/usr/share/zoneinfo';
    try { root = os.getenv('TZDIR') || root; } catch {}
    try {
        const catalog = engine.decodeString(fs.readFile(`${root}/tzdata.zi`));
        for (const entry of catalog.matchAll(/^(Z|L)[ \t]+([\w+/-]+)[ \t]+([\w+/-]+)/gm)) {
            const name = entry[2];
            if (name === 'Factory') continue;
            names.set((entry[1] === 'L' ? entry[3] : name).toLowerCase(), name);
        }
    } catch {}
    if (!names.size) {
        try {
            const table = engine.decodeString(fs.readFile(`${root}/zone.tab`));
            for (const entry of table.matchAll(/^[A-Z]{2}\t[^\t]+\t([\w+/-]+)/gm)) {
                names.set(entry[1].toLowerCase(), entry[1]);
            }
            return index = { root, names, linkRoot: fs.realpath(root) + '/' };
        } catch {}
    }
    return index = { root, names };
}

export function systemTimeZones(): string[] {
    const { names, root } = zoneIndex();
    return [...new Set(names.values())].filter(name => !name.startsWith('Etc/') && (!root || fs.exists(`${root}/${name}`)));
}

export function hostTimeZone(): string | undefined {
    try { return os.getenv('TZ').replace(/^:/, ''); } catch {}
    if (windows) return windows.defaultTimeZone();
    try { return fs.realpath('/etc/localtime').split('/zoneinfo/')[1]; } catch { return undefined; }
}

function clockSeconds(value: string): number {
    const [hours, minutes = 0, seconds = 0] = value.split(':').map(Number);
    return (value.startsWith('-') ? -1 : 1) * (Math.abs(hours) * 3600 + minutes * 60 + seconds);
}

function transition(rule: string, offset: number): ((year: number) => number) | undefined {
    const match = /^M(\d+)\.(\d)\.(\d)(?:\/([+-]?[\d:]+))?$/.exec(rule);
    if (!match) return;
    const month = Number(match[1]) - 1;
    const week = Number(match[2]);
    const weekday = Number(match[3]);
    const seconds = clockSeconds(match[4] ?? '2') - offset;
    return year => {
        const first = Date.UTC(year, month, 1);
        const days = (week - 1) * 7 + (weekday - new Date(first).getUTCDay() + 7) % 7;
        let date = first + days * 86400000;
        if (week === 5 && date >= Date.UTC(year, month + 1, 1)) date -= 7 * 86400000;
        return date + seconds * 1000;
    };
}

// TZif v2+ uses POSIX month/week/weekday rules beyond the final transition.
function futureOffsets(tail: string): ((time: number) => number) | undefined {
    const [zones, start, end] = tail.trim().split(',');
    if (!end) return;
    const match = /^(?:[A-Za-z]+|<[^>]+>)([+-]?[\d:]+)(?:[A-Za-z]+|<[^>]+>)([+-]?[\d:]+)?$/.exec(zones);
    if (!match) return;
    const standard = -clockSeconds(match[1]);
    const daylight = match[2] ? -clockSeconds(match[2]) : standard + 3600;
    const enter = transition(start, standard);
    const leave = transition(end, daylight);
    if (!enter || !leave) return;
    return time => {
        const year = new Date(time).getUTCFullYear();
        const from = enter(year);
        const until = leave(year);
        const active = from < until ? time >= from && time < until : time >= from || time < until;
        return active ? daylight : standard;
    };
}

function parseZone(name: string, buffer: ArrayBuffer): TimeZone {
    const data = new DataView(buffer);
    function block(header: number, width: number) {
        if (data.getUint32(header) !== 0x545a6966) throw new RangeError('Invalid TZif header');
        const count = data.getUint32(header + 32);
        const typeCount = data.getUint32(header + 36);
        const times = header + 44;
        const types = times + count * width;
        const offsets = types + count;
        const end = offsets + typeCount * 6 + data.getUint32(header + 40)
            + data.getUint32(header + 28) * (width + 4) + data.getUint32(header + 24) + data.getUint32(header + 20);
        if (!typeCount || typeCount > 256 || end > buffer.byteLength) throw new RangeError('Invalid TZif block');
        return { count, typeCount, times, types, offsets, end };
    }
    const first = block(0, 4);
    const extended = data.getUint8(4) !== 0;
    const { count, typeCount, times, types, offsets, end } = extended ? block(first.end, 8) : first;
    const future = extended ? futureOffsets(engine.decodeString(new Uint8Array(buffer, end))) : undefined;
    return {
        name,
        offsetSeconds(time) {
            const seconds = Math.floor(time / 1000);
            let low = 0;
            let high = count;
            while (low < high) {
                const middle = (low + high) >>> 1;
                const at = extended ? Number(data.getBigInt64(times + middle * 8)) : data.getInt32(times + middle * 4);
                if (at > seconds) high = middle;
                else low = middle + 1;
            }
            if (low === count && future) return future(time);
            const type = low === 0 ? 0 : data.getUint8(types + low - 1);
            if (type >= typeCount) throw new RangeError('Invalid TZif type');
            return data.getInt32(offsets + type * 6);
        },
    };
}

function canonicalLink(root: string, lower: string, names: Map<string, string>): string | undefined {
    if (!/^[\w+-]+(?:\/[\w+-]+){0,2}$/.test(lower) || /^(?:localtime|posixrules|posix|right|factory)(?:\/|$)/.test(lower)) return;
    try {
        let path = root;
        for (const part of lower.split('/')) {
            const entry = fs.readdir(path).find(name => name.toLowerCase() === part);
            if (!entry) return;
            path = fs.realpath(path + entry);
            if (!path.startsWith(root)) return;
            path += '/';
        }
        const name = names.get(path.slice(root.length, -1).toLowerCase());
        if (name) names.set(lower, name);
        return name;
    } catch { return; }
}

export function namedTimeZone(lower: string): TimeZone | undefined {
    const { root, names, linkRoot } = zoneIndex();
    const name = names.get(lower) ?? (linkRoot ? canonicalLink(linkRoot, lower, names) : undefined);
    if (!name) return;
    const cached = recent.get(name);
    if (cached) return cached;
    let zone: TimeZone;
    if (windows) {
        const offsetSeconds = windows.openTimeZone(name);
        if (!offsetSeconds) return;
        zone = { name, offsetSeconds };
    } else {
        try { zone = parseZone(name, fs.readFile(`${root}/${name}`)); } catch { return; }
    }
    if (recent.size >= 8) recent.delete(recent.keys().next().value!);
    recent.set(name, zone);
    return zone;
}
