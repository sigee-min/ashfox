import { readDeclaration } from '@ashfox/internal-contracts';
import {
  modelPreviewSchema,
  ModelPreview,
  assertPreviewKey,
  type RawDeclaredPreview,
} from '../../directory/previewDecl';
import { isDeclSymbol, expectTok, failDecl, readScalarToken } from '../../directory/declTokens';
import { assertNewCameraBlock, parseCameraTokens } from '../../directory/cameraDecl';
import type { ProgramToken } from '../syntax/lex';
import { exactDecimal } from '../syntax/expression';
import type { SourceSpan } from '../../source/contract';

const previewInput = (
  key: string,
  value: unknown,
  token: ProgramToken,
): Parameters<typeof readDeclaration>[1]['entries'][number]['value'] => {
  const { span } = token;
  if (typeof value === 'boolean') return { kind: 'boolean', value, span };
  if (typeof value === 'number') {
    const decimal = exactDecimal(token.value);
    if (!decimal) return { kind: 'string', value: token.value, span };
    return {
      kind: 'number',
      ...decimal,
      numerator: value < 0 ? -decimal.numerator : decimal.numerator,
      text: String(value),
      unit: 'plain',
      rawUnit: '',
      span,
    };
  }
  return {
    kind: modelPreviewSchema.fields[key]?.type.kind === 'enum' ? 'path' : 'string',
    value: String(value),
    span,
  };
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
  const entries: Parameters<typeof readDeclaration>[1]['entries'][number][] = [];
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
    assertPreviewKey(keyTok.value, file, keyTok.span);
    i = expectTok(tokens, i + 1, '=', file);
    const scalar = readScalarToken(tokens, i, file);
    const token = tokens[scalar.nextIndex - 1]!;
    i = expectTok(tokens, scalar.nextIndex, ';', file);
    const span = { start: keyTok.span.start, end: tokens[i - 1]!.span.end };
    fieldSpans[keyTok.value] = span;
    entries.push({
      key: keyTok.value,
      value: previewInput(keyTok.value, scalar.value, token),
      span,
    });
  }
  i = expectTok(tokens, i, '}', file);
  fieldSpans[''] = { start: tokens[startIndex]!.span.start, end: tokens[i - 1]!.span.end };
  const preview = new ModelPreview(
    name,
    { entries, span: fieldSpans[''] },
    fieldSpans,
    camera,
    file,
  );
  return { preview, nextIndex: i };
};
