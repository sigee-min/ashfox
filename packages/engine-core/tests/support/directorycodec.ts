import assert from 'node:assert/strict';
import v8 from 'node:v8';
import type { FixtureCodec } from './fixturecache';
import type { DirectorySuccess } from './showcasecache';

const BYTES_TAG = '__ashfoxImmutableBytes';

const freezeBytes = (bytes: Uint8Array) =>
  Object.freeze({
    length: bytes.length,
    at: (index: number) =>
      Number.isSafeInteger(index) && index >= 0 && index < bytes.length ? bytes[index] : undefined,
    copy: () => new Uint8Array(bytes),
    *[Symbol.iterator]() {
      for (let i = 0; i < bytes.length; i += 1) yield bytes[i]!;
    },
  });

const isImmutableBytesLike = (
  value: object,
): value is {
  readonly length: number;
  readonly at: unknown;
  readonly copy: () => Uint8Array;
} =>
  'copy' in value &&
  'at' in value &&
  'length' in value &&
  typeof (value as { copy?: unknown }).copy === 'function' &&
  typeof (value as { at?: unknown }).at === 'function';

const dehydrateForV8 = (value: unknown, seen: WeakMap<object, unknown>): unknown => {
  if (typeof value !== 'object' || value === null) return value;
  if (ArrayBuffer.isView(value)) return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached;
  if (isImmutableBytesLike(value)) {
    const tagged = { [BYTES_TAG]: value.copy() };
    seen.set(value, tagged);
    return tagged;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) out[i] = dehydrateForV8(value[i], seen);
    return out;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [k, v] of value.entries()) out.set(dehydrateForV8(k, seen), dehydrateForV8(v, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const v of value.values()) out.add(dehydrateForV8(v, seen));
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    out[key] = dehydrateForV8((value as Record<string, unknown>)[key], seen);
  }
  return out;
};

const rehydrateFromV8 = (value: unknown, seen: WeakMap<object, unknown>): unknown => {
  if (typeof value !== 'object' || value === null) return value;
  if (ArrayBuffer.isView(value)) return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached;
  if (BYTES_TAG in value) {
    const wrapped = freezeBytes((value as Record<string, Uint8Array>)[BYTES_TAG]!);
    seen.set(value, wrapped);
    return wrapped;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = rehydrateFromV8(value[i], seen);
    seen.set(value, value);
    return value;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [k, v] of value.entries())
      out.set(rehydrateFromV8(k, seen), rehydrateFromV8(v, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const v of value.values()) out.add(rehydrateFromV8(v, seen));
    return out;
  }
  seen.set(value, value);
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    rec[key] = rehydrateFromV8(rec[key], seen);
  }
  return value;
};

export const DIRECTORY_CODEC: FixtureCodec<DirectorySuccess> = {
  encode: (compiled) => v8.serialize(dehydrateForV8(compiled, new WeakMap())),
  decode: (bytes) => {
    const decoded = rehydrateFromV8(v8.deserialize(bytes), new WeakMap()) as DirectorySuccess;
    assert.equal(decoded?.ok, true, 'Published fixture is not a successful directory compile');
    return decoded;
  },
};
