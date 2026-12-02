function isNameChar(value: string | undefined): boolean {
    return value !== undefined && /[A-Za-z0-9_]/.test(value);
}

interface SqlParameterInfo {
    named: Set<string>;
    maxIndex: number;
    firstPositional?: number;
}

export function scanSqlParameters(sql: string): SqlParameterInfo {
    const named = new Set<string>();
    let maxIndex = 0;
    let firstPositional: number | undefined;

    const addParameter = (name: string | undefined, explicitIndex?: number) => {
        if (explicitIndex !== undefined) {
            maxIndex = Math.max(maxIndex, explicitIndex);
            firstPositional ??= explicitIndex;
            return;
        }
        if (name !== undefined) {
            if (named.has(name)) return;
            named.add(name);
            maxIndex++;
            return;
        }
        maxIndex++;
        firstPositional ??= maxIndex;
    };

    for (let index = 0; index < sql.length; index++) {
        const current = sql[index];
        const next = sql[index + 1];

        if (current === '-' && next === '-') {
            const end = sql.indexOf('\n', index + 2);
            index = end < 0 ? sql.length : end;
            continue;
        }
        if (current === '/' && next === '*') {
            const end = sql.indexOf('*/', index + 2);
            index = end < 0 ? sql.length : end + 1;
            continue;
        }
        if (current === '\'' || current === '"' || current === '`') {
            for (index++; index < sql.length; index++) {
                if (sql[index] !== current) continue;
                if (sql[index + 1] === current) index++;
                else break;
            }
            continue;
        }
        if (current === '[') {
            const end = sql.indexOf(']', index + 1);
            index = end < 0 ? sql.length : end;
            continue;
        }

        if (current === '?') {
            let end = index + 1;
            while (/[0-9]/.test(sql[end] ?? '')) end++;
            if (end > index + 1) {
                addParameter(undefined, Number(sql.slice(index + 1, end)));
                index = end - 1;
            } else {
                addParameter(undefined);
            }
            continue;
        }

        if (current === ':' || current === '@' || current === '$') {
            if (!isNameChar(next)) continue;
            let end = index + 2;
            while (isNameChar(sql[end])) end++;
            const name = sql.slice(index, end);
            addParameter(name);
            index = end - 1;
        }
    }

    return { named, maxIndex, firstPositional };
}
