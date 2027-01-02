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
  const { field, rings, center, bypass = 0, outside = [] } = contentOf(packs, ref, 'square', span);
  return {
    center,
    bypass,
    field: surfaceOf(packs, field, span),
    rings: rings.map(({ width, surface, edges = [], opening = 0 }) => ({
      width,
      surface: surfaceOf(packs, surface, span),
      edges,
      opening,
    })),
    outside,
  };
};

/** An edge rule that a street class or a square names, under the name it was exported by. */
export const edgeOf = (
  packs: readonly RegionalPack[],
  { path, name }: WorldContentRef,
  span: SourceSpan,
) => {
  const ref = { kind: 'edge' as const, alias: '', packPath: path, name, id: name };
  return { name, ...contentOf(packs, ref, 'edge', span) };
};

/** The policy of a road light and the id its lamps carry. */
export const lightOf = (
  packs: readonly RegionalPack[],
  { path, name }: WorldContentRef,
  span: SourceSpan,
) => {
  const pack = packs.find((entry) => entry.module.path === path);
  const id = pack?.module.exports.find((item) => item.name === name)?.id ?? name;
  const ref = { kind: 'light' as const, alias: '', packPath: path, name, id };
  return { ...contentOf(packs, ref, 'light', span), id };
};

/** The id and the file of a prop or light that an edge rule or a square sets. */
export const propOf = (
  packs: readonly RegionalPack[],
  { path, name }: WorldContentRef,
  span: SourceSpan,
): { readonly id: string; readonly file?: string } => {
  const entry = packs
    .find((entry) => entry.module.path === path)
    ?.module.exports.find((item) => item.name === name);
  if (entry?.kind === 'block') return { id: entry.id };
  const id = entry?.id ?? name;
  const kind = entry?.kind === 'light' ? 'light' : 'prop';
  const ref = { kind, alias: '', packPath: path, name, id } as const;
  return { id, file: contentOf(packs, ref, kind, span).object };
};

/**
 * What a street class paves apart from its travel way, which each path states itself: the
 * surface of each other kind of cell it has, and the squares it makes.
 */
export const sectionOf = (
  packs: readonly RegionalPack[],
  { street: ref, span, pier }: WorldBlockIntent<'path'>,
) => {
  const street = contentOf(packs, ref, 'street', span);
  const { shoulder, sidewalk, verge, waterfront, end, junction_square: hub } = street;
  const lights = street.lights && lightOf(packs, street.lights, span);
  const surface = (at?: WorldContentRef) => at && surfaceOf(packs, at, span);
  return {
    surfaces: {
      junction: surface(street.junction),
      crossing: surface(street.crossing),
      bridge: pier && surface({ path: pier.packPath, name: pier.name }),
      curb: surface(sidewalk?.curb),
      shoulder: surface(shoulder?.surface),
      sidewalk: surface(sidewalk?.surface),
      verge: surface(verge?.surface),
      stair: surface(street.stair),
      bank: surface(street.steps.bank),
      quay: surface(waterfront?.surface),
      face: surface(waterfront?.wall),
      coping: surface(waterfront?.coping),
      plinth: surface(lights?.plinth),
    },
    lights,
    end: squareOf(packs, end.square, span),
    junction: hub && squareOf(packs, hub.square, span),
    bands: street.bands.map(({ offset, width, surface: at }) => ({
      offset,
      width,
      surface: surfaceOf(packs, at, span),
    })),
    edges: street.edges ?? [],
    lotEdge: street.lot_edge,
  };
};
