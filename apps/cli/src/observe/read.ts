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

const readStringMap = (
  value: unknown,
  label: string,
): Readonly<Record<string, string>> | undefined => {
  if (value === undefined) return undefined;
  if (!isClosedContractRecord(value))
    throw new BuildFailure('observe.contract', `${label} must map keys to nonempty strings`, 2);
  return Object.fromEntries(
    Object.entries(value).map(([key, content]) => [text(key, label), text(content, key)]),
  );
};

export const readInput = (value: unknown): SourceInput => {
  const v = record(value, ['file', 'source', 'name', 'files', 'equipment']);
  const equipment = readStringMap(v.equipment, 'equipment');
  if (v.file !== undefined) {
    if (v.source !== undefined || v.name !== undefined || v.files !== undefined)
      throw new BuildFailure('observe.contract', 'file cannot be mixed with memory source', 2);
    return { file: text(v.file, 'file'), ...(equipment ? { equipment } : {}) };
  }
  const source = text(v.source, 'source');
  const name = v.name === undefined ? 'main.ashfox' : text(v.name, 'name');
  const files = readStringMap(v.files, 'files');
  return { source, name, files, ...(equipment ? { equipment } : {}) };
};
