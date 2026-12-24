/**
 * The ground cells of a zone, one per column, and their paving. A walk takes the walk surface of
 * the zone and replaces a shoulder; a street stays as it is. Where routes overlap, one of them decides both the paving and how
 * far across a cell lies. Crossings and bridges keep their own material. A street that a
 * link adds takes the surface of the block that declares the link, else that of its other end.
 */
import { compareText } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldBlockIntent, WorldResolvedRef } from '../../../project/world/intent';
import { contentOf, plazaSurfaceOf } from './lookup';
import type { LotPlan } from './lots';
import { acrossOf, cellKey, mixLayer, type SurfaceMix } from './surfaceMix';
import type { GroundCell, RegionalInput } from './types';

type Path = WorldBlockIntent<'path'>;
type Plaza = WorldBlockIntent<'plaza'>;

/** Adds the mix of each link under the route ID that frontage gives its street. */
const withLinks = (
  mixes: Map<string, SurfaceMix>,
  blocks: readonly (Path | Plaza)[],
): ReadonlyMap<string, SurfaceMix> => {
  for (const [at, a] of blocks.entries()) {
    for (const b of blocks.slice(at + 1)) {
      // A plaza without `at` is joined to the main path by itself, so it goes first.
      const back = b.links?.includes(a.symbol) && !a.links?.includes(b.symbol);
      const mix = mixes.get(back ? b.symbol : a.symbol) ?? mixes.get(back ? a.symbol : b.symbol);
      if (mix) mixes.set(`link:${[a.symbol, b.symbol].sort(compareText).join(':')}`, mix);
    }
  }
  return mixes;
};

const mixOf = (input: RegionalInput, ref: WorldResolvedRef, span: SourceSpan): SurfaceMix => {
  const { patchBlocks, layers } = contentOf(input.packs, ref, 'surface', span);
  return { id: ref.id, patchBlocks, layers };
};

const mixesOf = (
  input: RegionalInput,
  paths: readonly Path[],
  plazas: readonly Plaza[],
): Map<string, SurfaceMix> =>
  new Map([
    ...paths.map(({ symbol, surface, span }) => [symbol, mixOf(input, surface, span)] as const),
    ...plazas.map((plaza) => {
      const { id, patchBlocks, layers } = plazaSurfaceOf(input.packs, plaza);
      return [plaza.symbol, { id, patchBlocks, layers }] as const;
    }),
  ]);

export const groundCells = (
  input: RegionalInput,
  zone: WorldBlockIntent<'zone'>,
  { paths, plazas }: { readonly paths: readonly Path[]; readonly plazas: readonly Plaza[] },
  lots: LotPlan,
): GroundCell[] => {
  const mixes = withLinks(mixesOf(input, paths, plazas), [...plazas, ...paths]);
  const across = acrossOf(lots.frontage.publicCells, lots.frontage.edges);
  const paved = (cell: GroundCell, route: string, share: number): GroundCell => {
    const mix = mixes.get(route);
    if (!mix) return cell;
    const material = mixLayer(input.intent.seed, mix, cell.x, cell.z, share);
    return { ...cell, paving: mix.id, material };
  };
  const level = (y: number) => ({
    shape: (y & 1 ? 'slab' : 'block') as GroundCell['shape'],
    facing: null,
  });
  const cells = new Map<string, GroundCell>();
  const put = (cell: GroundCell) => cells.set(cellKey(cell.x, cell.z), cell);
  for (const { x, z, y, routeId } of lots.frontage.shoulders) {
    put(paved({ x, z, y, surface: 'shoulder', ...level(y) }, routeId, 1));
  }
  // Only a zone that places structures has walks, and it states their surface.
  const paving = lots.walk.length > 0 && mixOf(input, zone.walk_surface!, zone.span);
  const walk = (cell: Omit<GroundCell, 'surface'>) => {
    if (!paving) return;
    const material = mixLayer(input.intent.seed, paving, cell.x, cell.z, 0);
    put({ ...cell, surface: 'walk', paving: paving.id, material });
  };
  for (const { x, z, y, kind, facing } of lots.walk) walk({ x, z, y, shape: kind, facing });
  for (const { x, z, y, surface } of lots.frontage.publicCells) {
    const cell = { x, z, y, surface, ...level(y) };
    const own = surface === 'crossing' || surface === 'bridge';
    const { route, share } = across.get(cellKey(x, z))!;
    put(own ? cell : paved(cell, route, share));
  }
  // A threshold inside a footprint belongs to its structure.
  for (const { footprint } of lots.structures) {
    for (let z = footprint.minZ; z <= footprint.maxZ; z += 1) {
      for (let x = footprint.minX; x <= footprint.maxX; x += 1) cells.delete(cellKey(x, z));
    }
  }
  // But its porch is open ground, and the walk goes on over it to the doorway.
  for (const { x, z, y } of lots.porches) walk({ x, z, y, ...level(y) });
  return [...cells.values()].sort((a, b) => a.x - b.x || a.z - b.z);
};
