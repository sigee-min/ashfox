import type { Sha256Digest } from '@ashfox/engine-core';
import { isClosedContractRecord } from '@ashfox/internal-contracts';
import { safeRelative } from '../shared/path';

export type Guard<T> = (value: unknown) => value is T;
type GuardResult<G> = G extends Guard<infer T> ? T : never;
type Shape<S> = { readonly [K in keyof S]: GuardResult<S[K]> };

const text = (value: unknown): value is string => typeof value === 'string';
const number = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const count = (value: unknown): value is number =>
  number(value) && Number.isSafeInteger(value) && value >= 0;
const hash = (value: unknown): value is string => text(value) && /^[a-f0-9]{64}$/u.test(value);
const sha256Digest = (value: unknown): value is Sha256Digest =>
  text(value) && /^sha256:[a-f0-9]{64}$/u.test(value);
const safePath = (value: unknown): value is string => text(value) && safeRelative(value);

const record = <S extends Record<string, Guard<unknown>>>(fields: S): Guard<Shape<S>> => {
  const entries = Object.entries(fields);
  return (value): value is Shape<S> =>
    isClosedContractRecord(value) &&
    Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
    entries.every(([key, check]) => check(Object.hasOwn(value, key) ? value[key] : undefined));
};

const array =
  <T>(check: Guard<T>): Guard<readonly T[]> =>
  (value): value is readonly T[] =>
    Array.isArray(value) && value.every(check);

const dictionary =
  <T>(check: Guard<T>): Guard<Record<string, T>> =>
  (value): value is Record<string, T> =>
    isClosedContractRecord(value) &&
    Object.entries(value).every(([key, item]) => hash(key) && check(item));

const literal =
  <const T extends readonly (string | number | boolean | null)[]>(...values: T): Guard<T[number]> =>
  (value): value is T[number] =>
    values.some((item) => value === item);

const optional =
  <T>(check: Guard<T>): Guard<T | undefined> =>
  (value): value is T | undefined =>
    value === undefined || check(value);

const union =
  <const G extends readonly Guard<unknown>[]>(...checks: G): Guard<GuardResult<G[number]>> =>
  (value): value is GuardResult<G[number]> =>
    checks.some((check) => check(value));

const tuple =
  <const G extends readonly Guard<unknown>[]>(...checks: G): Guard<Shape<G>> =>
  (value): value is Shape<G> =>
    Array.isArray(value) &&
    value.length === checks.length &&
    checks.every((check, index) => check(value[index]));

const fields = <T, const K extends readonly string[]>(
  check: Guard<T>,
  ...keys: K
): Record<K[number], Guard<T>> =>
  Object.fromEntries(keys.map((key) => [key, check])) as Record<K[number], Guard<T>>;

/** Closed readers for derived JSON data. Only dictionaries have dynamic, content-hash keys. */
export const cacheShape = {
  text,
  number,
  count,
  hash,
  sha256Digest,
  safePath,
  fields,
  record,
  array,
  dictionary,
  literal,
  optional,
  union,
  tuple,
  boolean: (value: unknown): value is boolean => typeof value === 'boolean',
  object: isClosedContractRecord,
  kind: literal('model', 'sprite', 'sound', 'structure', 'vfx', 'world'),
  success: record({ ok: literal(true) }),
  output: record({ format: text, attributes: isClosedContractRecord }),
};
