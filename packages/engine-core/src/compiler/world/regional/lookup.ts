/** The content a resolved pack reference stands for. */
import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorldBlockIntent,
  WorldContentRef,
  WorldPackContent,
  WorldResolvedRef,
} from '../../../project/world/intent';
import {
  RegionalFailure,
  type PlanSurface,
  type RegionalPack,
  type StructureShapeGrid,
} from './types';

type Content = WorldPackContent<StructureShapeGrid>;

export const contentOf = <K extends Content['kind']>(
  packs: readonly RegionalPack[],
  ref: WorldResolvedRef,
  kind: K,
  span: SourceSpan,
): Extract<Content, { readonly kind: K }> => {
  const pack = packs.find((entry) => entry.module.path === ref.packPath);
  const content = pack?.content[ref.name];
  if (content?.kind !== kind) {
    const message = `Pack "${ref.packPath}" holds no ${kind} content for "${ref.name}".`;
    throw new RegionalFailure({ code: 'world.pack-content', message, span });
  }
  return content as Extract<Content, { readonly kind: K }>;
};

/** The surface that paves a plaza: the field of the square of its style. */
export const plazaSurfaceOf = (
  packs: readonly RegionalPack[],
  { style, span }: WorldBlockIntent<'plaza'>,
): PlanSurface => surfaceOf(packs, contentOf(packs, style, 'square', span).field, span);

/** A surface that a pack names by the module that defines it, as the ground roles do. */
export const surfaceOf = (
  packs: readonly RegionalPack[],
  { path, name }: WorldContentRef,
  span: SourceSpan,
): PlanSurface => {
  const exports = packs.find((entry) => entry.module.path === path)?.module.exports;
  const id = exports?.find((entry) => entry.name === name)?.id ?? name;
  const ref = { kind: 'surface' as const, alias: '', packPath: path, name, id };
  const { patchBlocks, layers, decoration } = contentOf(packs, ref, 'surface', span);
  return { id, patchBlocks, layers, decoration };
};
