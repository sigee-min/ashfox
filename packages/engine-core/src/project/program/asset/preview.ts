import type { DeclarationExpression, readDeclaration } from '@ashfox/internal-contracts';
import {
  modelPreviewSchema,
  ModelPreview,
  assertPreviewKey,
  type RawDeclaredPreview,
} from '../../directory/previewDecl';
import { isDeclSymbol, expectTok, failDecl } from '../../directory/declTokens';
import { assertNewCameraBlock, parseCameraTokens } from '../../directory/cameraDecl';
import type { ProgramToken } from '../syntax/lex';
import { exactDecimal } from '../syntax/expression';
import type { SourceSpan } from '../../source/contract';

// Every binary64 midpoint is a multiple of 2^-1075. Beyond that decimal
// place only a nonzero tail matters for rounding, integrality and preview limits.
const midpointPlaces = 1075;
const boundedDecimal = (text: string) => {
  if (!Number.isFinite(Number(text))) return null;
  const compact = text.replace(/^0+(?=\d)/u, '');
  const dot = compact.indexOf('.');
  const end = dot + 1 + midpointPlaces;
  if (dot < 0 || compact.length <= end) return exactDecimal(compact);
  return exactDecimal(compact.slice(0, end) + (/[1-9]/u.test(compact.slice(end)) ? '1' : ''));
};

const isPreviewEnum = (key: string): boolean => {
  const { fields } = modelPreviewSchema;
  return Object.hasOwn(fields, key) && fields[key]!.type.kind === 'enum';
};

const previewInput = (
  key: string,
  token: ProgramToken,
  sign: ProgramToken | undefined,
  file: string,
): DeclarationExpression => {
  const span = sign ? { start: sign.span.start, end: token.span.end } : token.span;
  const { value } = token;
  if (token.kind === 'number') {
    const text = sign ? '-' + value : value;
    const decimal = boundedDecimal(value);
    // A speculative spelling repair cannot turn an invalid number into a valid field.
    if (!decimal && !Object.hasOwn(modelPreviewSchema.fields, key))
      return { kind: 'invalid', span };
    if (!decimal)
      failDecl(file, 'Expected a finite unitless preview number', span, {
        actual: text,
        expected: { type: 'unitless number' },
      });
    return {
      kind: 'number',
      ...decimal,
      numerator: sign ? -decimal.numerator : decimal.numerator,
      text,
      unit: 'plain',
      rawUnit: '',
      span,
    };
  }
  if (token.kind === 'identifier' && (value === 'true' || value === 'false'))
    return { kind: 'boolean', value: value === 'true', span };
  return {
    kind: isPreviewEnum(key) ? 'path' : 'string',
    value,
    span,
  };
};

type Entry = Parameters<typeof readDeclaration>[1]['entries'][number];
const maxFields = Object.keys(modelPreviewSchema.fields).length;

const readEntry = (tokens: readonly ProgramToken[], index: number, file: string) => {
  const key = tokens[index]!;
  assertPreviewKey(key.value, file, key.span);
  let i = expectTok(tokens, index + 1, '=', file);
  if (isDeclSymbol(tokens[i], '(')) {
    const width = tokens[i + 1]!,
      height = tokens[i + 3]!;
    expectTok(tokens, i + 2, ',', file);
    expectTok(tokens, i + 4, ')', file);
    i = expectTok(tokens, i + 5, ';', file);
    const span = { start: key.span.start, end: tokens[i - 1]!.span.end };
    const entry: Entry = {
      key: key.value,
      span,
      get value(): DeclarationExpression {
        return {
          kind: 'tuple',
          elements: [width, height].map((t) => previewInput(key.value, t, undefined, file)),
          span: { start: width.span.start, end: height.span.end },
        };
      },
    };
    return { entry, nextIndex: i };
  }
  const sign = isDeclSymbol(tokens[i], '-') ? tokens[i++] : undefined;
  const token = tokens[i];
  if (
    !token ||
    (sign && token.kind !== 'number') ||
    !['number', 'string', 'identifier'].includes(token.kind)
  )
    failDecl(file, 'Expected a preview scalar', token?.span ?? key.span);
  i = expectTok(tokens, i + 1, ';', file);
  const span = { start: key.span.start, end: tokens[i - 1]!.span.end };
  // The schema binds keys before requesting a value, including for typo repairs.
  const entry: Entry = {
    key: key.value,
    span,
    get value() {
      return previewInput(key.value, token, sign, file);
    },
  };
  return { entry, nextIndex: i };
};

/** Parses a `preview [name] { ... }` token sequence into raw preview properties. */
export const parsePreviewTokens = (
  tokens: readonly ProgramToken[],
  startIndex: number,
  file: string,
): { readonly preview: RawDeclaredPreview; readonly nextIndex: number } => {
  let i = startIndex;
  let name = 'default';
  if (!isDeclSymbol(tokens[i], '{')) {
    const nameTok = tokens[i];
    if (nameTok?.kind !== 'identifier')
      failDecl(file, 'Expected preview view name or "{"', nameTok?.span);
    name = nameTok.value;
    i += 1;
  }
  i = expectTok(tokens, i, '{', file);
  const entries: Entry[] = [];
  const fieldSpans: Record<string, SourceSpan> = Object.create(null);
  let camera: RawDeclaredPreview['camera'];
  while (tokens[i] && !isDeclSymbol(tokens[i], '}')) {
    const keyTok = tokens[i];
    if (keyTok?.kind !== 'identifier') failDecl(file, 'Expected preview field name', keyTok?.span);
    if (keyTok.value === 'camera' && isDeclSymbol(tokens[i + 1], '{')) {
      assertNewCameraBlock(camera, file, keyTok.span);
      const nested = parseCameraTokens(tokens, i + 1, file);
      camera = nested.camera;
      i = nested.nextIndex;
      continue;
    }
    const { entry, nextIndex } = readEntry(tokens, i, file);
    i = nextIndex;
    entries.push(entry);
    // A repeated key or more entries than the closed schema can hold
    // guarantees failure. Validate this prefix before reading another expansion.
    if (Object.hasOwn(fieldSpans, entry.key) || entries.length > maxFields) break;
    fieldSpans[entry.key] = entry.span;
  }
  fieldSpans[''] = { start: tokens[startIndex]!.span.start, end: tokens[i]!.span.end };
  const preview = new ModelPreview(
    name,
    { entries, span: fieldSpans[''] },
    fieldSpans,
    camera,
    file,
  );
  return { preview, nextIndex: expectTok(tokens, i, '}', file) };
};
