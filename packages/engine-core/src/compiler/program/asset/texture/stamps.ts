import type { ProgramTextureStampDecl } from '../../../../project/program/syntax/contract';
import { compareText } from '@ashfox/internal-contracts';
import { applyPrimitive, primitiveWork } from '../../../../textures/shape/mask';
import { MAX_TEXTURE_WORK } from '../../../../textures/limits';
import { readRole, type PaletteRole } from './palette';
import type { TextureStamp, TextureStampCell } from './raster';
import { propertyIssue, type TextureReporter } from './report';

const prepareStamp = (
  declaration: ProgramTextureStampDecl,
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): TextureStamp | null => {
  const { source, span, id } = declaration;
  const invalid = (message: string) => {
    report.report(span, 'asset.texture.invalid-stamp', message);
    return null;
  };
  if (source.kind !== 'inline') return invalid('Unresolved stamp definition.');
  const { width, height, layers } = source;
  const work = layers.reduce((sum, { primitive }) => sum + primitiveWork(primitive), 0);
  if (width * height * work > MAX_TEXTURE_WORK)
    return invalid('Stamp exceeds the texture sampling budget.');
  const cells = Array<TextureStampCell | null>(width * height).fill(null);
  for (const { primitive, fill } of layers) {
    const role = readRole(fill, palette, false, report.path, propertyIssue(report), span);
    if (!role) return null;
    const cell = Object.freeze({ role: role.name });
    const hit = applyPrimitive(primitive, cells, cell, null, width, height, 1);
    if (!hit) return invalid('Stamp layer ' + primitive.id + ' covers no texels.');
  }
  if (!cells.some(Boolean)) return invalid('Stamp covers no texels.');
  return Object.freeze({ id, width, height, cells: Object.freeze(cells), span });
};

/** Prepare and validate declared texture stamps against palette roles. */
export const prepareStamps = (
  declarations: readonly ProgramTextureStampDecl[],
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): ReadonlyMap<string, TextureStamp> | null => {
  const result = new Map<string, TextureStamp>();
  let valid = true;
  const sorted = [...declarations].sort((left, right) => compareText(left.id, right.id));
  for (const declaration of sorted) {
    if (typeof declaration.id !== 'string' || result.has(declaration.id)) {
      report.report(
        declaration.span,
        'asset.texture.duplicate-stamp',
        'Texture stamp identifiers must be unique.',
      );
      valid = false;
      continue;
    }
    const stamp = prepareStamp(declaration, palette, report);
    if (stamp === null) valid = false;
    else result.set(declaration.id, stamp);
  }
  return valid ? result : null;
};
