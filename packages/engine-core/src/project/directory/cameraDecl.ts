import {
  cameraFieldError,
  readCameraOverrides,
  type CameraOverrides,
} from '../../../../../packages/library/sdk/spec/camera';

import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../program/syntax/blockLowering';
import { failDecl } from './declTokens';

export const lowerCameraFromBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  previous?: CameraOverrides,
): CameraOverrides => {
  if (previous) failDecl(file, 'Duplicate camera block', stmt.keySpan ?? stmt.span);
  if (stmt.name || stmt.typeRef) failDecl(file, 'Unexpected camera header clause', stmt.span);
  const fields: Record<string, unknown> = Object.create(null);
  for (const entry of stmt.block.statements) {
    if (entry.kind !== 'assign' || entry.easing !== null)
      failDecl(file, 'Expected camera field assignment', entry.span);
    const value = ashfoxScalarExprValue(entry.value);
    if (!value.ok) failDecl(file, 'Expected camera scalar', entry.span);
    const { path: key, keySpan = entry.span } = entry;
    if (Object.hasOwn(fields, key)) failDecl(file, `Duplicate camera field "${key}"`, keySpan);
    const error = cameraFieldError(key, value.value);
    if (error) failDecl(file, error, keySpan);
    fields[key] = value.value;
  }
  if (stmt.block.error) throw stmt.block.error;
  return readCameraOverrides(fields);
};
