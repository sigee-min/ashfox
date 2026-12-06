import { encodeBase64Bytes } from '@ashfox/internal-contracts';

const SAFE_ASCII_KEY = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/;
const KEY_CACHE = new Map<string, string>();

interface CanonicalJsonOptions {
  readonly omitKeys?: ReadonlySet<string>;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const formatJsonKey = (key: string): string => {
  let cached = KEY_CACHE.get(key);
  if (cached !== undefined) return cached;
  cached = SAFE_ASCII_KEY.test(key) ? `"${key}":` : `${JSON.stringify(key)}:`;
  if (KEY_CACHE.size < 512) KEY_CACHE.set(key, cached);
  return cached;
};

const isSimplePrimitiveArray = (items: readonly unknown[]): boolean => {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const t = typeof item;
    if (item !== null && t !== 'number' && t !== 'string' && t !== 'boolean') return false;
  }
  return true;
};

const sortRecordKeys = (keys: string[]): string[] => {
  if (keys.length === 2 && keys[0]! > keys[1]!) {
    const tmp = keys[0]!;
    keys[0] = keys[1]!;
    keys[1] = tmp;
  } else if (keys.length > 2) {
    keys.sort();
  }
  return keys;
};

const canonicalArrayString = (
  items: readonly unknown[],
  options?: CanonicalJsonOptions,
  seen?: Set<object>,
): string => {
  if (items.length === 0) return '[]';
  if (items.length <= 16 && isSimplePrimitiveArray(items)) return JSON.stringify(items);
  let out = '[';
  for (let index = 0; index < items.length; index += 1) {
    if (index > 0) out += ',';
    out += canonicalJsonInternal(items[index], options, seen);
  }
  return out + ']';
};

const canonicalRecordString = (
  record: Readonly<Record<string, unknown>>,
  options?: CanonicalJsonOptions,
  seen?: Set<object>,
): string => {
  const omit = options?.omitKeys;
  const rawKeys = Object.keys(record);
  const keys = omit ? rawKeys.filter((k) => !omit.has(k)) : rawKeys;
  const len = keys.length;
  if (len === 0) return '{}';
  sortRecordKeys(keys);
  let out = '{';
  for (let index = 0; index < len; index += 1) {
    const key = keys[index]!;
    if (index > 0) out += ',';
    out += formatJsonKey(key) + canonicalJsonInternal(record[key], options, seen);
  }
  return out + '}';
};

const canonicalPrimitive = (value: unknown): string => {
  if (typeof value === 'bigint') return JSON.stringify(`${value.toString()}n`);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  return JSON.stringify(value) ?? 'undefined';
};

const canonicalJsonInternal = (
  value: unknown,
  options?: CanonicalJsonOptions,
  seen?: Set<object>,
): string => {
  if (value === null || typeof value !== 'object') return canonicalPrimitive(value);
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return JSON.stringify(`${value.constructor.name}:${encodeBase64Bytes(bytes)}`);
  }
  if (seen) {
    if (seen.has(value)) return '"[cycle]"';
    seen.add(value);
  }
  const out = Array.isArray(value)
    ? canonicalArrayString(value, options, seen)
    : isRecord(value)
      ? canonicalRecordString(value, options, seen)
      : (JSON.stringify(value) ?? 'undefined');
  if (seen) seen.delete(value);
  return out;
};

export const canonicalJsonString = (value: unknown, options?: CanonicalJsonOptions): string =>
  canonicalJsonInternal(value, options, options?.omitKeys ? new Set<object>() : undefined);
