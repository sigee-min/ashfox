/**
 * The ground cells of a zone, one per column, and their paving. The travel way takes the surface
 * of its path; junctions, crossings, bridges and the bands beside a way take those of its street
 * class; a square takes its rings from the outside in and its field. A walk takes the walk surface
 * of the zone and replaces a band; a public cell stays as it is. Where routes overlap, one of them
 * decides both the paving and how far across a cell lies. A street that a link adds takes the way
 * surface of the block that declares the link, else that of its other end.
 */
import { compareText } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldBlockIntent, WorldResolvedRef } from '../../../project/world/intent';
import { CARDINAL_DIRS } from '../access';
import { contentOf, sectionOf, squareOf } from './lookup';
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
    ...plazas.map(({ symbol, style, span }) => {
      const ref = { path: style.packPath, name: style.name };
      return [symbol, squareOf(input.packs, ref, span).field] as const;
    }),
  ]);

type Square = ReturnType<typeof squareOf>;
type Section = ReturnType<typeof sectionOf>;

/** Of each plaza and street square, by route ID: the surface of one of its cells. */
const framesOf = (
  input: RegionalInput,
  plazas: readonly Plaza[],
  { publicCells, squares }: LotPlan['frontage'],
  sections: ReadonlyMap<string, Section>,
) => {
  const styled: (readonly [string, Square])[] = [
    ...plazas.map(({ symbol, style, span }) => {
      const ref = { path: style.packPath, name: style.name };
      return [symbol, squareOf(input.packs, ref, span)] as const;
    }),
    ...squares.map(({ id, pathId, kind }) => [id, sections.get(pathId)![kind]!] as const),
  ];
  return new Map(
    styled.map(([id, { field, rings }]) => {
      const own = publicCells.filter((c) => c.surface === 'plaza' && c.routeIds.includes(id));
      const xs = own.map((c) => c.x);
      const zs = own.map((c) => c.z);
      const [minX, maxX] = [Math.min(...xs), Math.max(...xs)];
      const [minZ, maxZ] = [Math.min(...zs), Math.max(...zs)];
      /** The ring a cell lies in; in none, it is field. */
      const ringAt = (x: number, z: number): SurfaceMix | undefined => {
        let depth = Math.min(x - minX, maxX - x, z - minZ, maxZ - z);
        return rings.find((ring) => (depth -= ring.width) < 0)?.surface;
      };
      return [id, { field, ringAt }] as const;
    }),
  );
};

const clear = (cells: Map<string, GroundCell>, structures: LotPlan['structures']): void => {
  for (const { footprint } of structures) {
    for (let z = footprint.minZ; z <= footprint.maxZ; z += 1) {
      for (let x = footprint.minX; x <= footprint.maxX; x += 1) cells.delete(cellKey(x, z));
    }
  }
};

export const groundCells = (
  input: RegionalInput,
  zone: WorldBlockIntent<'zone'>,
  { paths, plazas }: { readonly paths: readonly Path[]; readonly plazas: readonly Plaza[] },
  lots: LotPlan,
): GroundCell[] => {
  const { publicCells, sides, edges } = lots.frontage;
  const ways = withLinks(mixesOf(input, paths, plazas), [...plazas, ...paths]);
  const classes = new Map(
    paths.map(({ symbol, street, span }) => [symbol, sectionOf(input.packs, street, span)]),
  );
  const sections = new Map(edges.map((edge) => [edge.pathId, classes.get(edge.classPathId)!]));
  const frames = framesOf(input, plazas, lots.frontage, sections);
  const across = acrossOf(publicCells, edges);
  const paved = (cell: GroundCell, mix: SurfaceMix | undefined, share: number): GroundCell => {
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
  const built = new Set([...publicCells, ...sides].map(({ x, z }) => cellKey(x, z)));
  // A shoulder is the worn edge of its way; another band is worn where open ground meets it.
  const open = (x: number, z: number) =>
    CARDINAL_DIRS.some(({ dx, dz }) => !built.has(cellKey(x + dx, z + dz)));
  for (const { x, z, y, routeId, band } of sides) {
    const share = band === 'shoulder' || open(x, z) ? 1 : 0;
    const mix = sections.get(routeId)!.surfaces[band];
    put(paved({ x, z, y, surface: band, ...level(y) }, mix, share));
  }
  // Only a zone that places structures has walks, and it states their surface.
  const paving = lots.frontage.walk.length > 0 && mixOf(input, zone.walk_surface!, zone.span);
  const walk = (cell: Omit<GroundCell, 'surface'>) => {
    if (!paving) return;
    const material = mixLayer(input.intent.seed, paving, cell.x, cell.z, 0);
    put({ ...cell, surface: 'walk', paving: paving.id, material });
  };
  for (const { x, z, y, kind, facing } of lots.frontage.walk)
    walk({ x, z, y, shape: kind, facing });
  for (const { x, z, y, surface } of publicCells) {
    const cell = { x, z, y, surface, ...level(y) };
    const { route, share } = across.get(cellKey(x, z))!;
    if (surface === 'plaza') {
      const { field, ringAt } = frames.get(route)!;
      const ring = ringAt(x, z);
      put(ring ? paved(cell, ring, 0) : paved(cell, field, share));
      continue;
    }
    const mix = surface === 'street' ? ways.get(route) : sections.get(route)!.surfaces[surface];
    put(paved(cell, mix, share));
  }
  // A threshold inside a footprint belongs to its structure.
  clear(cells, lots.structures);
  // But its porch is open ground, and the walk goes on over it to the doorway.
  for (const { x, z, y } of lots.porches) walk({ x, z, y, ...level(y) });
  return [...cells.values()].sort((a, b) => a.x - b.x || a.z - b.z);
};
