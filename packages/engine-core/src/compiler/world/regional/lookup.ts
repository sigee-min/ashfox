/** The content a resolved pack reference stands for. */
import type { SourceSpan } from '../../../project/source/contract';
import type {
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

/** A square that a plaza style or a street class names: its field, its rings outermost first. */
export const squareOf = (
  packs: readonly RegionalPack[],
  { path, name }: WorldContentRef,
  span: SourceSpan,
) => {
  const ref = { kind: 'square' as const, alias: '', packPath: path, name, id: name };
  const { field, rings } = contentOf(packs, ref, 'square', span);
  return {
    field: surfaceOf(packs, field, span),
    rings: rings.map(({ width, surface }) => ({ width, surface: surfaceOf(packs, surface, span) })),
  };
};

/**
 * What a street class paves apart from its travel way, which each path states itself: the
 * surface of each other kind of cell it has, and the squares it makes.
 */
export const sectionOf = (
  packs: readonly RegionalPack[],
  ref: WorldResolvedRef,
  span: SourceSpan,
) => {
  const street = contentOf(packs, ref, 'street', span);
  const { shoulder, sidewalk, verge, end, junction_square: hub } = street;
  const surface = (at?: WorldContentRef) => at && surfaceOf(packs, at, span);
  return {
    surfaces: {
      junction: surface(street.junction),
      crossing: surface(street.crossing),
      bridge: surface(street.bridge),
      curb: surface(sidewalk?.curb),
      shoulder: surface(shoulder?.surface),
      sidewalk: surface(sidewalk?.surface),
      verge: surface(verge?.surface),
    },
    end: squareOf(packs, end.square, span),
    junction: hub && squareOf(packs, hub.square, span),
  };
};
