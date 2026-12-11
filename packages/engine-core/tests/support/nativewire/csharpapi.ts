import assert from 'node:assert/strict';

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Set);

const isType = (v: unknown, type: string): boolean => {
  switch (type) {
    case 'double':
      return typeof v === 'number';
    case 'string':
      return typeof v === 'string';
    case 'bool':
      return typeof v === 'boolean';
    case '__dict':
      return record(v);
    case '__list':
    case '__array':
      return Array.isArray(v);
    default:
      throw new Error(`Unsupported C# type test: ${type}`);
  }
};

const cast = (type: string, v: unknown): unknown => {
  if (type === 'int' || type === 'long' || type === 'char') {
    assert.equal(typeof v, 'number');
    const n = Math.trunc(v as number);
    return type === 'char' ? String.fromCharCode(n) : n;
  }
  assert.ok(isType(v, type), `Invalid C# cast to ${type}`);
  return v;
};

const dict = (v: unknown): Record<string, unknown> => {
  assert.ok(record(v), 'Expected C# dictionary');
  return v;
};

class FormatException extends Error {}
class StringBuilder {
  private text = '';
  Append(v: string): void {
    this.text += v;
  }
  ToString(): string {
    return this.text;
  }
}

const substring = (s: string, start: number, len: number): string => {
  assert.ok(start >= 0 && len >= 0 && start + len <= s.length);
  return s.slice(start, start + len);
};

const tryParseDouble = (
  s: string,
  style: string,
  culture: string,
  set: (v: number) => void,
): boolean => {
  assert.equal(style, 'Float');
  assert.equal(culture, 'InvariantCulture');
  const valid = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s);
  const n = valid ? Number(s) : Number.NaN;
  set(n);
  return Number.isFinite(n);
};

const parseIntHex = (s: string, style: string, culture: string): number => {
  assert.equal(style, 'HexNumber');
  assert.equal(culture, 'InvariantCulture');
  if (!/^[\da-f]+$/i.test(s)) throw new FormatException('Invalid hexadecimal number');
  return Number.parseInt(s, 16);
};

const add = (v: unknown, item: unknown): boolean | undefined => {
  if (Array.isArray(v)) {
    v.push(item);
    return;
  }
  assert.ok(v instanceof Set);
  if (v.has(item)) return false;
  v.add(item);
  return true;
};

export const csBindings = {
  Set,
  FormatException,
  StringBuilder,
  csIs: isType,
  csCast: cast,
  csAs: (v: unknown, type: string) => (isType(v, type) ? v : null),
  csDict: () => Object.create(null),
  csRule: (Key: string, Kind: string, Required: boolean, Value: unknown) => ({
    Key,
    Kind,
    Required,
    Value,
  }),
  csCount: (v: unknown) => (Array.isArray(v) ? v.length : Object.keys(dict(v)).length),
  csKeys: (v: unknown) => Object.keys(dict(v)),
  csIter: (v: unknown) =>
    Array.isArray(v) ? v : Object.entries(dict(v)).map(([Key, Value]) => ({ Key, Value })),
  csHas: (v: unknown, key: string) => Object.hasOwn(dict(v), key),
  csTryGet: (v: unknown, key: string, set: (v: unknown) => void) => {
    const d = dict(v);
    const has = Object.hasOwn(d, key);
    set(has ? d[key] : null);
    return has;
  },
  csAdd: add,
  csSubstring: substring,
  csTryParseDouble: tryParseDouble,
  csParseInt: parseIntHex,
  csCompareOrdinal: (left: string, li: number, right: string, ri: number, len: number) =>
    left.slice(li, li + len) === right.slice(ri, ri + len) ? 0 : -1,
  csIsWhiteSpace: (v: string) => /^\s$/u.test(v),
  csIsInfinity: (v: number) => v === Infinity || v === -Infinity,
  csRound: (value: number, mode: string) => {
    assert.equal(mode, 'AwayFromZero');
    return Math.sign(value) * Math.round(Math.abs(value));
  },
  csFindIndex: (v: unknown[], test: (v: unknown) => boolean) => v.findIndex(test),
  csIndexOf: (v: unknown[], item: unknown) => v.indexOf(item),
};
