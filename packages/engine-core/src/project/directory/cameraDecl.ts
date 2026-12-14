import {
  cameraFieldError,
  readCameraOverrides,
  type CameraOverrides,
} from '../../../../../packages/library/sdk/spec/camera';
import type { ProgramToken } from '../program/syntax/lex';
import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import { isDeclSymbol, expectTok, failDecl, readScalarToken } from './declTokens';

export const assertNewCameraBlock = (
  camera: CameraOverrides | undefined,
  file: string,
  span: SourceSpan,
): void => {
  if (camera) failDecl(file, 'Duplicate camera block', span);
};

const addCameraField = (
  fields: Record<string, unknown>,
  key: string,
  value: unknown,
  file: string,
  span: SourceSpan,
): void => {
  if (Object.hasOwn(fields, key)) failDecl(file, 'Duplicate camera field "' + key + '"', span);
  const error = cameraFieldError(key, value);
  if (error) failDecl(file, error, span);
  fields[key] = value;
};

export const parseCameraTokens = (
  tokens: readonly ProgramToken[],
  start: number,
  file: string,
): { camera: CameraOverrides; nextIndex: number } => {
  const fields: Record<string, unknown> = Object.create(null);
  let i = expectTok(tokens, start, '{', file);
  while (tokens[i] && !isDeclSymbol(tokens[i], '}')) {
    const key = tokens[i];
    if (key?.kind !== 'identifier') failDecl(file, 'Expected camera field', key?.span);
    i = expectTok(tokens, i + 1, '=', file);
    const scalar = readScalarToken(tokens, i, file);
    let value = scalar.value;
    i = scalar.nextIndex;
    if (
      key.value === 'preset' &&
      tokens[i - 1]?.kind === 'identifier' &&
      isDeclSymbol(tokens[i], '.')
    ) {
      const name = tokens[i + 1];
      if (name?.kind !== 'identifier') failDecl(file, 'Expected camera preset name', name?.span);
      value = String(value) + '.' + name.value;
      i += 2;
    }
    addCameraField(fields, key.value, value, file, key.span);
    i = expectTok(tokens, i, ';', file);
  }
  return { camera: readCameraOverrides(fields), nextIndex: expectTok(tokens, i, '}', file) };
};

export const lowerCameraFromBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  previous?: CameraOverrides,
): CameraOverrides => {
  assertNewCameraBlock(previous, file, stmt.span);
  if (stmt.name || stmt.typeRef || stmt.implementsRef || stmt.forRef || stmt.qualifier)
    failDecl(file, 'Unexpected camera header clause', stmt.span);
  const fields: Record<string, unknown> = Object.create(null);
  for (const entry of stmt.block.statements) {
    if (entry.kind !== 'assign' || entry.easing !== null)
      failDecl(file, 'Expected camera field assignment', entry.span);
    const value = ashfoxScalarExprValue(entry.value);
    if (!value.ok) failDecl(file, 'Expected camera scalar', entry.span);
    addCameraField(fields, entry.path, value.value, file, entry.span);
  }
  return readCameraOverrides(fields);
};
