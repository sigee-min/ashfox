import * as path from 'node:path';
import { BuildFailure } from '@ashfox/asset-build';
import { isClosedContractRecord } from '@ashfox/engine-core';
import { type SourceInput } from './contract';

const record = (value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> => {
  if (!isClosedContractRecord(value))
    throw new BuildFailure('observe.contract', 'Expected object', 2);
  for (const key of Object.keys(value))
    if (!keys.includes(key)) throw new BuildFailure('observe.contract', 'Unknown field: ' + key, 2);
  return value;
};

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value.length)
    throw new BuildFailure('observe.contract', 'Expected nonempty string: ' + name, 2);
  return value;
};

// Never collapse traversal or absolute disk targets into a memory dependency.
export const memoryKey = (key: string): string | undefined =>
  key.includes('..') || key.includes('\\') || path.isAbsolute(key)
    ? undefined
    : path.posix.normalize(key);

const readStringMap = (
  value: unknown,
  label: 'files' | 'equipment',
): Readonly<Record<string, string>> | undefined => {
  if (value === undefined) return undefined;
  if (!isClosedContractRecord(value))
    throw new BuildFailure('observe.contract', `${label} must map keys to nonempty strings`, 2);
  const entries: Record<string, string> = {};
  for (const [raw, content] of Object.entries(value)) {
    const name = text(raw, label);
    const key = label === 'files' ? memoryKey(name) : name;
    if (key === undefined) throw new BuildFailure('observe.path', name, 2);
    if (Object.hasOwn(entries, key))
      throw new BuildFailure('observe.source', 'Duplicate memory source: ' + key, 2);
    Object.defineProperty(entries, key, { value: text(content, name), enumerable: true });
  }
  return entries;
};

export const readInput = (value: unknown): SourceInput => {
  const v = record(value, ['file', 'source', 'name', 'files', 'equipment', 'libraries']);
  const equipment = readStringMap(v.equipment, 'equipment');
  if (v.file !== undefined) {
    if (
      v.source !== undefined ||
      v.name !== undefined ||
      v.files !== undefined ||
      v.libraries !== undefined
    )
      throw new BuildFailure('observe.contract', 'file cannot be mixed with memory source', 2);
    return { file: text(v.file, 'file'), ...(equipment ? { equipment } : {}) };
  }
  const source = text(v.source, 'source');
  const name = v.name === undefined ? 'main.ashfox' : text(v.name, 'name');
  const files = readStringMap(v.files, 'files');
  return { source, name, files, libraries: v.libraries, ...(equipment ? { equipment } : {}) };
};
