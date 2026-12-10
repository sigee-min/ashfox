import { encodeBase64Bytes } from '@ashfox/internal-contracts';
import type { JsonValue } from './model';

const SAFE_ASCII_KEY = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/;
const KEY_CACHE = new Map<string, string>();

type CanonicalJsonOptions =
  | { readonly omitKeys?: ReadonlySet<string>; readonly wireJson?: never }
  | { readonly wireJson: true; readonly omitKeys?: never };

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

const readWireProperty = (value: object, key: string | number): unknown => {
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (!property || !('value' in property)) {
    throw new TypeError(`Wire JSON requires an own data property at ${key}`);
  }
  return property.value;
};

const canonicalArrayString = (
  items: readonly unknown[],
  options?: CanonicalJsonOptions,
  seen?: Set<object>,
): string => {
  if (items.length === 0) return '[]';
  if (!options?.wireJson && items.length <= 16 && isSimplePrimitiveArray(items)) {
    return JSON.stringify(items);
  }
  let out = '[';
  for (let index = 0; index < items.length; index += 1) {
    if (index > 0) out += ',';
    const value = options?.wireJson ? readWireProperty(items, index) : items[index];
    out += canonicalJsonInternal(value, options, seen);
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
    const value = options?.wireJson ? readWireProperty(record, key) : record[key];
    out += formatJsonKey(key) + canonicalJsonInternal(value, options, seen);
  }
  return out + '}';
};

const isWirePrimitive = (value: unknown): value is Exclude<JsonValue, object> =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value));

const canonicalPrimitive = (value: unknown, options?: CanonicalJsonOptions): string => {
  if (options?.wireJson && !isWirePrimitive(value)) {
    throw new TypeError('Wire JSON requires null, a boolean, a string or a finite number');
  }
  if (typeof value === 'bigint') return JSON.stringify(`${value.toString()}n`);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  return JSON.stringify(value) ?? 'undefined';
};

const assertWireContainer = (value: object): void => {
  const prototype = Object.getPrototypeOf(value);
  const plain = Array.isArray(value)
    ? prototype === Array.prototype
    : prototype === Object.prototype || prototype === null;
  if (!plain) {
    throw new TypeError('Wire JSON requires a plain record or array');
  }
};

const visitContainer = (
  value: object,
  seen: Set<object>,
  options?: CanonicalJsonOptions,
): boolean => {
  if (seen.has(value)) {
    if (options?.wireJson) throw new TypeError('Wire JSON cannot contain cycles');
    return false;
  }
  seen.add(value);
  return true;
};

const canonicalJsonInternal = (
  value: unknown,
  options?: CanonicalJsonOptions,
  seen?: Set<object>,
): string => {
  if (value === null || typeof value !== 'object') return canonicalPrimitive(value, options);
  if (ArrayBuffer.isView(value)) {
    if (options?.wireJson) throw new TypeError('Wire JSON cannot contain typed array data');
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return JSON.stringify(`${value.constructor.name}:${encodeBase64Bytes(bytes)}`);
  }
  if (options?.wireJson) assertWireContainer(value);
  if (seen && !visitContainer(value, seen, options)) return '"[cycle]"';
  const out = Array.isArray(value)
    ? canonicalArrayString(value, options, seen)
    : isRecord(value)
      ? canonicalRecordString(value, options, seen)
      : (JSON.stringify(value) ?? 'undefined');
  if (seen) seen.delete(value);
  return out;
};

/**
 * Fingerprint projection by default. Wire JSON writers must select `wireJson: true`:
 * only finite JSON primitives, dense plain arrays and plain records are accepted.
 * Cycles, accessors, missing array indices, undefined and non-JSON values throw.
 * As in JSON, only enumerable string keys of records and indexed array slots
 * are serialized; other properties are ignored and negative zero becomes zero.
 */
export const canonicalJsonString = (value: unknown, options?: CanonicalJsonOptions): string =>
  canonicalJsonInternal(
    value,
    options,
    options?.wireJson || options?.omitKeys ? new Set<object>() : undefined,
  );
