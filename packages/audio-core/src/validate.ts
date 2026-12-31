import { exceeds, isSoundDecimal, roundedScalar, type SoundScalar } from './scalar';
import {
  readDeclaration,
  loweredBlock,
  readLiteral,
  literalExpression,
  type DeclSchema,
} from '@ashfox/internal-contracts';
import {
  declFailure,
  type DiagnosticDetails,
  type LineTableSpan,
} from '@ashfox/internal-contracts';

export const SOUND_DOCS_HINT = "Hint: run 'ashfox docs sound'";

export class SoundSyntaxError extends Error {
  private readonly issues: ReturnType<typeof declFailure>[];
  get diagnostics(): readonly ReturnType<typeof declFailure>[] {
    return this.issues;
  }
  append(rest: readonly SoundSyntaxError[]) {
    this.issues.push(
      ...rest.flatMap((error) => error.diagnostics).slice(0, 20 - this.issues.length),
    );
  }
  readonly line: number;
  readonly column: number;
  readonly detail: string;
  constructor(
    readonly file: string,
    span: LineTableSpan,
    summary: string,
    readonly hint?: string,
    details?: DiagnosticDetails,
    code = 'sound.syntax',
  ) {
    const issue = declFailure(code, summary, span, details);
    const { line, column } = span.start;
    const detail = (code === 'sound.syntax' ? '' : code + ': ') + issue.message;
    super(`${file}:${line}:${column}: ${detail}`);
    this.detail = detail;
    this.line = line;
    this.column = column;
    this.issues = [issue];
  }
}

export class SoundError extends Error {
  constructor(
    readonly path: string,
    readonly detail: string,
    readonly hint?: string,
    readonly details?: DiagnosticDetails,
  ) {
    super(
      declFailure(
        'sound.invalid',
        `sound.invalid: ${path}: ${detail}`,
        literalExpression(null).span,
        details,
      ).message,
    );
  }
}

export const fail = (
  path: string,
  detail: string,
  hint = SOUND_DOCS_HINT,
  details?: DiagnosticDetails,
): never => {
  throw new SoundError(path, detail, hint, details);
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
  return fail(path + '.' + key, 'unknown field', undefined, error);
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

export const recipeSeed = (value: unknown) => number(value, 1, 0xffffffff, 'recipe.seed', true);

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
    return fail(
      path,
      `expected ${choices.join(' | ')}; received ${String(value)}`,
      undefined,
      result.diagnostics[0],
    );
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

export const MAX_SOUND_SEQUENCES = 32;
export const MAX_SEQUENCE_STEPS = 32;
export const MAX_CONTROL_POINTS = 16;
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
