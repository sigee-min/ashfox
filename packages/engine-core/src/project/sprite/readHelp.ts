import { docsHint, formatDidYouMean } from '../source/suggest';
import { SpriteInputError } from './contract';

export type RecordValue = Record<string, unknown>;

export const failSprite = (
  file: string,
  pointer: string,
  expected: string,
  actual: unknown,
  candidates?: readonly string[],
): never => {
  const actualText = String(actual).slice(0, 160);
  const suggestion =
    typeof actual === 'string' && candidates ? formatDidYouMean(actual, candidates) : '';
  throw new SpriteInputError({
    code: 'sprite.contract',
    file,
    pointer,
    expected,
    actual: `${actualText}${suggestion}`,
    hint: docsHint('sprite'),
  });
};

export const readRecord = (
  file: string,
  value: unknown,
  pointer: string,
  required?: readonly string[],
  optional: readonly string[] = [],
): RecordValue => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return failSprite(file, pointer, 'record', value);
  }
  const record = value as RecordValue;
  if (!required) return record;
  const allowedList = [...required, ...optional];
  const allowed = new Set(allowedList);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) failSprite(file, `${pointer}/${key}`, 'allowed key', key, allowedList);
  }
  for (const key of required) {
    if (!Object.hasOwnProperty.call(record, key)) {
      failSprite(file, pointer, `required key ${key}`, Object.keys(record));
    }
  }
  return record;
};

export const readList = (file: string, value: unknown, pointer: string, max: number): unknown[] => {
  if (!Array.isArray(value) || value.length > max) {
    return failSprite(file, pointer, `array <= ${max}`, value);
  }
  return value;
};

export const readInt = (
  file: string,
  value: unknown,
  pointer: string,
  min: number,
  max: number,
): number => {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    return failSprite(file, pointer, `integer ${min}..${max}`, value);
  }
  return value as number;
};

export const readNum = (
  file: string,
  value: unknown,
  pointer: string,
  min: number,
  max: number,
): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return failSprite(file, pointer, `number ${min}..${max}`, value);
  }
  return value;
};

export const readBool = (file: string, value: unknown, pointer: string): boolean => {
  if (typeof value !== 'boolean') return failSprite(file, pointer, 'boolean', value);
  return value;
};

export const readChoice = <T extends string>(
  file: string,
  value: unknown,
  pointer: string,
  choices: readonly T[],
): T => {
  if (typeof value !== 'string' || !choices.includes(value as T)) {
    return failSprite(file, pointer, choices.join(' | '), value, choices);
  }
  return value as T;
};

export const readId = (file: string, value: unknown, pointer: string): string => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,47}$/u.test(value)) {
    return failSprite(file, pointer, 'ASCII id <= 48', value);
  }
  return value;
};
