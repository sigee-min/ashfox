import {
  declFailure,
  rootDiagnostics,
  choices,
  readDeclaration,
  loweredBlock,
  readLiteral,
  literalExpression,
  type DeclSchema,
} from '@ashfox/internal-contracts';
import { docsHint } from '../source/suggest';
import { keySourceSpan } from '../source/spans';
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
  throw new SpriteInputError({
    code: 'sprite.contract',
    file,
    pointer,
    expected,
    actual: actualText,
    ...(candidates && { details: choices(actualText, candidates, expected) }),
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
  const block = loweredBlock(record);
  const span = keySourceSpan(record, '')?.span ?? block.span;
  const entries = block.entries.map((entry) => ({
    ...entry,
    span: keySourceSpan(record, entry.key)?.span ?? entry.span,
  }));
  const { diagnostics } = readDeclaration(
    schema,
    { span, entries },
    { schemas: {}, imports: new Set() },
  );
  const problem = diagnostics[0];
  if (!problem) return record;
  const key = problem.actual!;
  const missing = key.startsWith('missing ');
  throw new SpriteInputError({
    code: 'sprite.contract',
    file,
    pointer: missing ? pointer : pointer + '/' + key,
    expected: missing ? 'required key ' + key.slice(8) : 'allowed key',
    actual: key,
    hint: docsHint('sprite'),
    issues: rootDiagnostics(diagnostics).map((d) => {
      const key = d.actual!;
      const missing = key.startsWith('missing ');
      const where = missing ? pointer : pointer + '/' + key;
      const expected = missing ? 'required key ' + key.slice(8) : 'allowed key';
      return declFailure(
        'sprite.contract',
        where + ': expected ' + expected + '; got ' + key,
        d.span,
        { ...d, docs: 'ashfox docs sprite' },
      );
    }),
  });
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
