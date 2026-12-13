import { exceeds, isSoundDecimal, roundedScalar, type SoundScalar } from './scalar';
import {
  readDeclaration,
  loweredBlock,
  readLiteral,
  literalExpression,
  type DeclSchema,
} from '@ashfox/internal-contracts';
import { suggestClosest } from '@ashfox/internal-contracts';

export const SOUND_DOCS_HINT = "Hint: run 'ashfox docs sound'";

export const soundDidYouMean = (unknown: string, candidates: readonly string[]): string => {
  const best = suggestClosest(unknown, candidates);
  return best === null ? '' : ` Did you mean "${best}"?`;
};

/** Sound source failure with a structured position; the message keeps `file:line:col: detail`. */
export class SoundSyntaxError extends Error {
  constructor(
    readonly file: string,
    readonly line: number,
    readonly column: number,
    readonly detail: string,
    readonly hint?: string,
  ) {
    super(`${file}:${line}:${column}: ${detail}`);
  }
}

export class SoundError extends Error {
  constructor(
    readonly path: string,
    readonly detail: string,
    readonly hint?: string,
  ) {
    super(`sound.invalid: ${path}: ${detail}`);
  }
}

export const fail = (path: string, detail: string, hint = SOUND_DOCS_HINT): never => {
  throw new SoundError(path, detail, hint);
};

export const soundBlock = (
  value: unknown,
  schema: DeclSchema,
  path: string,
): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail(path, 'expected record');
  const record = value as Record<string, unknown>;
  const error = readDeclaration(schema, loweredBlock(record), { schemas: {}, imports: new Set() })
    .diagnostics[0];
  if (!error) return record;
  const key = error.actual!;
  if (error.expected?.type === 'expression')
    return fail(path + '.' + key.slice(8), 'missing field');
  return fail(
    path + '.' + key,
    'unknown field' + soundDidYouMean(key, error.expected?.fields ?? []),
  );
};
export const scalar = (
  value: unknown,
  min: number,
  max: SoundScalar,
  path: string,
  integer = false,
): SoundScalar => {
  const result = readLiteral(
    { kind: 'number', unit: 'none', min, ...(typeof max === 'number' ? { max } : {}), integer },
    isSoundDecimal(value) ? value.expression : literalExpression(value),
  );
  if (
    !result.value ||
    !(typeof value === 'number' || isSoundDecimal(value)) ||
    (isSoundDecimal(max) && exceeds(value, max))
  )
    return fail(
      path,
      `expected ${integer ? 'integer ' : ''}${min}..${max}; received ${String(value)}`,
    );
  return value;
};

export const number = (
  value: unknown,
  min: number,
  max: SoundScalar,
  path: string,
  integer = false,
): number => roundedScalar(scalar(value, min, max, path, integer));

export const bool = (value: unknown, path: string): boolean => {
  if (typeof value !== 'boolean') return fail(path, `expected boolean; received ${String(value)}`);
  return value;
};

export const choice = <T extends string>(
  value: unknown,
  choices: readonly T[],
  path: string,
): T => {
  const result = readLiteral({ kind: 'enum', values: choices }, literalExpression(value));
  if (!result.value) {
    const suggestion = typeof value === 'string' ? soundDidYouMean(value, choices) : '';
    return fail(path, `expected ${choices.join(' | ')}; received ${String(value)}${suggestion}`);
  }
  return result.value.value as T;
};

export const list = (value: unknown, min: number, max: number, path: string): unknown[] => {
  if (!Array.isArray(value) || value.length < min || value.length > max)
    return fail(
      path,
      `expected ${min}..${max} entries; received ${Array.isArray(value) ? value.length : typeof value}`,
    );
  return value;
};

export const SOUND_ID_MAX_LENGTH = 32;

export const id = (value: unknown, path: string, ids?: Set<string>): string => {
  if (
    typeof value !== 'string' ||
    value.length > SOUND_ID_MAX_LENGTH ||
    !/^[a-z][a-z0-9_]*$/u.test(value) ||
    ids?.has(value)
  )
    return fail(path, `invalid or duplicate identifier ${String(value)}`);
  ids?.add(value);
  return value;
};

export const freeze = (value: unknown): unknown => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

export const ordered = (
  values: readonly unknown[],
): readonly { readonly raw: unknown; readonly index: number }[] =>
  values
    .map((raw, index) => ({ raw, index }))
    .sort((a, b) => {
      const name = (value: unknown): string => {
        if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string')
          return '';
        return value.id;
      };
      const left = name(a.raw),
        right = name(b.raw);
      return left < right ? -1 : left > right ? 1 : a.index - b.index;
    });
