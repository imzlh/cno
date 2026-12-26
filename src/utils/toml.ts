const TOML_TEMPORAL = Symbol('cno.bun.toml.temporal');

export class TomlTemporalValue {
    readonly [TOML_TEMPORAL] = true;
    constructor(private readonly value: string) {}
    toString(): string { return this.value; }
}

function validDate(year: number, month: number, day: number): boolean {
    if (month < 1 || month > 12 || day < 1) return false;
    const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return day <= days[month - 1];
}

function parseTomlTemporal(value: string): TomlTemporalValue {
    const normalized = value.replace(/[t ]/, 'T').replace(/z$/, 'Z');
    const match = normalized.match(/^(?:(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d):(\d\d)(\.\d{1,9})?(Z|[+-]\d\d:\d\d)?)?|(\d\d):(\d\d):(\d\d)(\.\d{1,9})?)$/);
    if (!match) throw new RangeError('Invalid date or time');
    if (match[9] !== undefined) {
        const hour = Number(match[9]), minute = Number(match[10]), second = Number(match[11]);
        if (hour > 23 || minute > 59 || second > 59) throw new RangeError('Invalid time');
        const fraction = match[12]?.replace(/0+$/, '').replace(/^\.$/, '') ?? '';
        return new TomlTemporalValue(`${match[9]}:${match[10]}:${match[11]}${fraction}`);
    }
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
    if (!validDate(year, month, day)) throw new RangeError('Invalid date');
    const date = `${match[1]}-${match[2]}-${match[3]}`;
    if (match[4] === undefined) return new TomlTemporalValue(date);
    const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) throw new RangeError('Invalid time');
    const fraction = match[7]?.replace(/0+$/, '').replace(/^\.$/, '') ?? '';
    const local = `${date}T${match[4]}:${match[5]}:${match[6]}${fraction}`;
    if (!match[8]) return new TomlTemporalValue(local);
    const epoch = Date.parse(`${date}T${match[4]}:${match[5]}:${match[6]}${match[8]}`);
    if (!Number.isFinite(epoch)) throw new RangeError('Invalid instant');
    const instant = new Date(epoch).toISOString();
    return new TomlTemporalValue(fraction ? instant.replace('.000Z', `${fraction}Z`) : instant.replace('.000Z', 'Z'));
}

type TomlTable = Record<string, unknown>;

enum TableKind { Implicit, Explicit, Dotted, Inline }

const ESCAPES: Record<string, string> = {
    b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\', e: '\x1b',
};
const DECIMAL = /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/;
const RADIX_INTEGER = /^0(?:x[0-9a-fA-F](?:_?[0-9a-fA-F])*|o[0-7](?:_?[0-7])*|b[01](?:_?[01])*)$/;

export function isTomlTable(value: unknown): value is TomlTable {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof TomlTemporalValue);
}

function put(table: TomlTable, key: string, value: unknown): void {
    Object.defineProperty(table, key, { value, enumerable: true, configurable: true, writable: true });
}

export class TomlParser {
    private offset = 0;
    private readonly tables = new WeakMap<TomlTable, TableKind>();
    private readonly lastEntry = new WeakMap<unknown[], TomlTable>();

    constructor(private readonly source: string) {}

    private fail(message: string): never {
        const prefix = this.source.slice(0, this.offset);
        const line = prefix.split('\n').length;
        const column = prefix.length - prefix.lastIndexOf('\n');
        throw new SyntaxError(`TOML Parse error: ${message} at line ${line}, column ${column}`);
    }

    private consume(pattern: RegExp): string | undefined {
        pattern.lastIndex = this.offset;
        const match = pattern.exec(this.source);
        if (!match) return undefined;
        this.offset = pattern.lastIndex;
        return match[0];
    }

    private space(): void {
        while (this.source[this.offset] === ' ' || this.source[this.offset] === '\t') this.offset++;
    }

    private skipLines(): void {
        for (;;) {
            this.space();
            if (this.source[this.offset] === '#') {
                while (this.offset < this.source.length) {
                    const code = this.source.charCodeAt(this.offset);
                    if (code === 10 || code === 13) break;
                    if ((code < 32 && code !== 9) || code === 127) this.fail('Control character is not allowed in a comment');
                    this.offset++;
                }
            }
            if (this.source[this.offset] === '\n') this.offset++;
            else if (this.source.startsWith('\r\n', this.offset)) this.offset += 2;
            else return;
        }
    }

    private expect(character: string): void {
        if (this.source[this.offset] !== character) this.fail(`Expected '${character}'`);
        this.offset++;
    }

    private escape(): string {
        const escape = this.source[this.offset++];
        if (Object.hasOwn(ESCAPES, escape)) return ESCAPES[escape];
        if (escape !== 'u' && escape !== 'U') this.fail('Invalid escape sequence');
        const width = escape === 'u' ? 4 : 8;
        const digits = this.source.slice(this.offset, this.offset + width);
        if (digits.length !== width || /[^0-9a-fA-F]/.test(digits)) this.fail('Invalid unicode escape');
        const code = parseInt(digits, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) this.fail('Invalid unicode escape');
        this.offset += width;
        return String.fromCodePoint(code);
    }

    private string(): string {
        const quote = this.source[this.offset++];
        const multiline = this.source.startsWith(quote + quote, this.offset);
        if (multiline) {
            this.offset += 2;
            if (this.source.startsWith('\r\n', this.offset)) this.offset += 2;
            else if (this.source[this.offset] === '\n') this.offset++;
        }
        let start = this.offset;
        let output = '';
        while (this.offset < this.source.length) {
            const character = this.source[this.offset];
            if (character === quote) {
                const end = this.offset++;
                if (!multiline) return output + this.source.slice(start, end);
                while (this.source[this.offset] === quote) this.offset++;
                const count = this.offset - end;
                if (count > 5) this.fail('Invalid string');
                if (count >= 3) return output + this.source.slice(start, this.offset - 3);
                continue;
            }
            if (character === '\\' && quote === '"') {
                output += this.source.slice(start, this.offset++);
                if (!multiline || !this.consume(/[ \t]*\r?\n[ \t\r\n]*/y)) output += this.escape();
                start = this.offset;
                continue;
            }
            if (multiline && character === '\r' && this.source[this.offset + 1] === '\n') {
                output += this.source.slice(start, this.offset) + '\n';
                this.offset += 2;
                start = this.offset;
                continue;
            }
            const code = character.charCodeAt(0);
            if ((code < 32 && code !== 9 && !(multiline && code === 10)) || code === 127) {
                this.fail('Invalid character in string');
            }
            this.offset++;
        }
        return this.fail('Unterminated string');
    }

    private key(): string[] {
        const path: string[] = [];
        for (;;) {
            this.space();
            const quote = this.source[this.offset];
            if (quote === '"' || quote === "'") {
                if (this.source.startsWith(quote.repeat(3), this.offset)) this.fail('Invalid key');
                path.push(this.string());
            } else {
                const name = this.consume(/[A-Za-z0-9_-]+/y);
                if (!name) this.fail('Expected a key');
                path.push(name);
            }
            this.space();
            if (this.source[this.offset] !== '.') return path;
            this.offset++;
        }
    }

    private descend(parent: TomlTable, key: string, kind: TableKind): TomlTable {
        if (!Object.hasOwn(parent, key)) {
            const table = {};
            put(parent, key, table);
            this.tables.set(table, kind);
            return table;
        }
        const value = parent[key];
        if (Array.isArray(value) && kind === TableKind.Implicit) {
            const current = this.lastEntry.get(value);
            if (current) return current;
        }
        if (!isTomlTable(value)) this.fail(`Cannot redefine key '${key}'`);
        const previous = this.tables.get(value);
        if (previous === TableKind.Inline || (kind === TableKind.Explicit && previous !== TableKind.Implicit)) {
            this.fail(`Cannot redefine key '${key}'`);
        }
        if (kind === TableKind.Dotted && previous !== TableKind.Dotted) {
            this.fail(`Cannot extend table '${key}' with a dotted key`);
        }
        if (kind === TableKind.Explicit) this.tables.set(value, kind);
        return value;
    }

    private header(root: TomlTable): TomlTable {
        this.offset++;
        const array = this.source[this.offset] === '[';
        if (array) this.offset++;
        const path = this.key();
        this.expect(']');
        if (array) this.expect(']');
        const key = path.pop()!;
        let parent = root;
        for (const segment of path) parent = this.descend(parent, segment, TableKind.Implicit);
        if (!array) return this.descend(parent, key, TableKind.Explicit);

        const table = {};
        if (Object.hasOwn(parent, key)) {
            const entries = parent[key];
            if (!Array.isArray(entries) || !this.lastEntry.has(entries)) this.fail(`Cannot redefine key '${key}'`);
            entries.push(table);
            this.lastEntry.set(entries, table);
        } else {
            const entries = [table];
            put(parent, key, entries);
            this.lastEntry.set(entries, table);
        }
        return table;
    }

    private assignment(table: TomlTable): void {
        const path = this.key();
        this.expect('=');
        const key = path.pop()!;
        for (const segment of path) table = this.descend(table, segment, TableKind.Dotted);
        if (Object.hasOwn(table, key)) this.fail(`Cannot redefine key '${key}'`);
        put(table, key, this.value());
    }

    private collection(array: boolean): unknown[] | TomlTable {
        this.offset++;
        const end = array ? ']' : '}';
        const result: unknown[] | TomlTable = array ? [] : {};
        this.skipLines();
        while (this.source[this.offset] !== end) {
            if (Array.isArray(result)) {
                if (this.offset === this.source.length) this.fail('Unterminated array');
                result.push(this.value());
            } else {
                this.assignment(result);
            }
            this.skipLines();
            if (this.source[this.offset] !== ',') break;
            this.offset++;
            this.skipLines();
        }
        this.expect(end);
        if (!Array.isArray(result)) this.tables.set(result, TableKind.Inline);
        return result;
    }

    private value(): unknown {
        this.space();
        const character = this.source[this.offset];
        if (character === '"' || character === "'") return this.string();
        if (character === '[' || character === '{') return this.collection(character === '[');
        const date = this.consume(/(?:\d{4}-\d\d-\d\d(?:[Tt ]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)?)?|\d\d:\d\d:\d\d(?:\.\d+)?)/y);
        if (date) {
            try {
                return parseTomlTemporal(date.replace(/(\.\d{9})\d+/, '$1'));
            } catch {
                return this.fail('Invalid date or time');
            }
        }
        const token = this.consume(/[^\s,#\]}]+/y);
        if (!token) this.fail('Expected a value');
        if (token === 'true' || token === 'false') return token === 'true';
        if (/^[+-]?(inf|nan)$/.test(token)) return token.endsWith('nan') ? NaN : token[0] === '-' ? -Infinity : Infinity;
        const radix = RADIX_INTEGER.test(token);
        if (!radix && !DECIMAL.test(token)) this.fail('Invalid value');
        const number = Number(token.replace(/_/g, ''));
        if ((radix || !/[.eE]/.test(token)) && !Number.isSafeInteger(number)) {
            this.fail('Integer cannot be losslessly represented as a JavaScript number; it must be within +/-(2^53 - 1)');
        }
        return number;
    }

    parse(): TomlTable {
        const root = {};
        let table = root;
        if (this.source.charCodeAt(0) === 0xfeff) this.offset++;
        this.skipLines();
        while (this.offset < this.source.length) {
            if (this.source[this.offset] === '[') table = this.header(root);
            else this.assignment(table);
            this.space();
            const next = this.source[this.offset];
            if (next && next !== '#' && next !== '\n' && !this.source.startsWith('\r\n', this.offset)) {
                this.fail('Expected end of line');
            }
            this.skipLines();
        }
        return root;
    }
}
