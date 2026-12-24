/**
 * The ground cells of a zone, one per column, and their paving. A walk over a shoulder replaces
 * it; a street stays as it is. Where routes overlap, one of them decides both the paving and how
 * far across a cell lies. Crossings and bridges keep their own material. A street that a
 * link adds takes the surface of the block that declares the link, else that of its other end.
 */
import { compareText } from '@ashfox/internal-contracts';
import type { WorldBlockIntent } from '../../../project/world/intent';
import { contentOf } from './lookup';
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

const mixesOf = (
  input: RegionalInput,
  blocks: readonly (Path | Plaza)[],
): Map<string, SurfaceMix> =>
  new Map(
    blocks.flatMap((block) => {
      if (!block.surface) return [];
      const content = contentOf(input.packs, block.surface, 'surface', block.span);
      const { patchBlocks, layers } = content;
      return [[block.symbol, { id: block.surface.id, patchBlocks, layers }] as const];
    }),
  );

export const groundCells = (
  input: RegionalInput,
  paths: readonly Path[],
  plazas: readonly Plaza[],
  lots: LotPlan,
): GroundCell[] => {
  const mixes = withLinks(mixesOf(input, [...paths, ...plazas]), [...plazas, ...paths]);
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
  // The walk to a door takes the paving of the street it reaches.
  const targets = new Map(lots.frontage.publicCells.map((cell) => [cell.id, cell]));
  const reached = new Map(
    lots.structures.flatMap(({ doors }) =>
      doors.map((door) => [door.id, targets.get(door.targetId)!] as const),
    ),
  );
  const walk = (cell: Omit<GroundCell, 'surface'>, doorId: string) => {
    const to = reached.get(doorId)!;
    const { route } = across.get(cellKey(to.x, to.z))!;
    put(paved({ ...cell, surface: 'walk' }, route, 0));
  };
  for (const { x, z, y, kind, facing, portIds } of lots.walk) {
    walk({ x, z, y, shape: kind, facing }, portIds[0]!);
  }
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
  for (const { x, z, y, doorId } of lots.porches) walk({ x, z, y, ...level(y) }, doorId);
  return [...cells.values()].sort((a, b) => a.x - b.x || a.z - b.z);
};
