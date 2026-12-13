import {
  readDeclaration,
  loweredBlock,
  readLiteral,
  literalExpression,
  type DeclSchema,
} from '@ashfox/internal-contracts';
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

export const spriteObject = (file: string, value: unknown, pointer: string): RecordValue => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return failSprite(file, pointer, 'record', value);
  return value as RecordValue;
};
export const spriteBlock = (
  file: string,
  value: unknown,
  pointer: string,
  schema: DeclSchema,
): RecordValue => {
  const record = spriteObject(file, value, pointer);
  const problem = readDeclaration(schema, loweredBlock(record), { schemas: {}, imports: new Set() })
    .diagnostics[0];
  if (!problem) return record;
  const key = problem.actual!;
  if (key.startsWith('missing ') && problem.expected?.type === 'expression')
    return failSprite(file, pointer, 'required key ' + key.slice(8), Object.keys(record));
  return failSprite(file, pointer + '/' + key, 'allowed key', key, problem.expected?.fields);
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
  if (
    !readLiteral(
      { kind: 'number', unit: 'none', min, max, integer: true },
      literalExpression(value),
    ).value
  ) {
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
  if (!readLiteral({ kind: 'number', unit: 'none', min, max }, literalExpression(value)).value) {
    return failSprite(file, pointer, `number ${min}..${max}`, value);
  }
  return value as number;
};

export const readBool = (file: string, value: unknown, pointer: string): boolean => {
  if (!readLiteral({ kind: 'bool' }, literalExpression(value)).value)
    return failSprite(file, pointer, 'boolean', value);
  return value as boolean;
};

export const spriteEnum = <T extends string>(
  file: string,
  value: unknown,
  pointer: string,
  choices: readonly T[],
): T => {
  const result = readLiteral({ kind: 'enum', values: choices }, literalExpression(value));
  if (!result.value) {
    return failSprite(file, pointer, choices.join(' | '), value, choices);
  }
  return result.value.value as T;
};

export const readId = (file: string, value: unknown, pointer: string): string => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,47}$/u.test(value)) {
    return failSprite(file, pointer, 'ASCII id <= 48', value);
  }
  return value;
};
