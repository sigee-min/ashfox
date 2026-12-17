import { compareText } from '@ashfox/internal-contracts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildFailure, type FileRecord } from '../bundle/contract';
import { readClosedRecord } from '../packs/game/read';
import { json } from '../shared/digest';
import { noLinks } from './paths';

export const fail = (message: string): never => {
  throw new BuildFailure('output.integrity', message, 3);
};

export const record = (
  value: unknown,
  keys: readonly string[],
): Readonly<Record<string, unknown>> => readClosedRecord(value, keys, fail);

export const isHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);

const shouldCacheBytes = (file: string): boolean =>
  file.endsWith('.wav') || path.basename(file) === 'manifest.json';

export const readCachedBytes = (file: string, cache: Map<string, Buffer>): Buffer => {
  if (!shouldCacheBytes(file)) return fs.readFileSync(file);
  const cached = cache.get(file);
  if (cached) return cached;
  const bytes = fs.readFileSync(file);
  cache.set(file, bytes);
  return bytes;
};

export const isSortedText = (values: readonly string[]): boolean => {
  for (let i = 1; i < values.length; i++) {
    if (compareText(values[i - 1]!, values[i]!) > 0) return false;
  }
  return true;
};

export const sameTextList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

export const sameFileRecords = (
  left: readonly FileRecord[],
  right: readonly FileRecord[],
): boolean =>
  left.length === right.length &&
  left.every(
    (file, index) =>
      file.path === right[index]!.path &&
      file.sha256 === right[index]!.sha256 &&
      file.byteLength === right[index]!.byteLength,
  );

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const readJson = (file: string, cache?: Map<string, Buffer>): unknown => {
  noLinks(file);
  if (fs.statSync(file).size > 4 * 1024 * 1024) return fail('Oversized metadata');
  const bytes = cache ? readCachedBytes(file, cache) : fs.readFileSync(file);
  let text: string;
  try {
    text = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return fail(`Metadata must be valid UTF-8: ${file}`);
  }
  const value: unknown = JSON.parse(text);
  if (text !== json(value)) fail('Metadata must be canonical JSON');
  return value;
};
