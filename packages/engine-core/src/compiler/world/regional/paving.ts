/**
 * The ground cells of a zone, one per column, and their paving. The travel way takes the surface
 * of its path; junctions, crossings, bridges and the bands beside a way take those of its street
 * class; a square takes its rings from the outside in and its field. Where the way climbs, it takes
 * the class's stair surface across its whole width, and the verge beside it the bank surface. A
 * band of the class paves the plain cells of the way that lie its offset from the centre line.
 * Surfaces mix their `edge` shares in a shoulder only, so every other border is one clean line. A
 * walk takes the walk surface of the zone and replaces a band; a public cell stays as it is. Where
 * routes overlap, one of them decides the paving. A street that a link adds takes the way surface
 * of the block that declares the link, else that of its other end.
 */
import { compareText } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldBlockIntent, WorldResolvedRef } from '../../../project/world/intent';
import { CARDINAL_DIRS } from '../access';
import { forEachStreetCell, lateralOf } from '../frontage';
import { contentOf, sectionOf, squareOf } from './lookup';
import type { LotPlan } from './lots';
import type { Quay } from './quay';
import { cellKey, mixLayer, routeOf, type SurfaceMix } from './surfaceMix';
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

/** The keys of the street cells beside which the way lies higher or lower. */
const climbing = ({ publicCells }: LotPlan['frontage']): ReadonlySet<string> => {
  const ways = publicCells.filter((cell) => cell.surface !== 'plaza');
  const levels = new Map(ways.map(({ x, z, y }) => [cellKey(x, z), y]));
  const climbs = ({ x, z, y }: (typeof ways)[number]) =>
    CARDINAL_DIRS.some(({ dx, dz }) => (levels.get(cellKey(x + dx, z + dz)) ?? y) !== y);
  const steps = ways.filter((cell) => cell.surface === 'street' && climbs(cell));
  return new Set(steps.map(({ x, z }) => cellKey(x, z)));
};

const level = (y: number) => ({
  shape: (y & 1 ? 'slab' : 'block') as GroundCell['shape'],
  facing: null,
});

const bandKey = (route: string, x: number, z: number) => `${route} ${cellKey(x, z)}`;

/** The surface of each band cell, by route and cell. */
const stripsOf = (
  edges: LotPlan['frontage']['edges'],
  sections: ReadonlyMap<string, Section>,
): ReadonlyMap<string, SurfaceMix> => {
  const out = new Map<string, SurfaceMix>();
  for (const { pathId, centerline: line, along, profile } of edges) {
    const { bands } = sections.get(pathId)!;
    if (bands.length === 0) continue;
    const way = { line, along, street: { profile } };
    forEachStreetCell(way, 0, (x, z, _at, _lie, index) => {
      const off = lateralOf(way, index, x, z);
      const band = bands.find((b) => off >= b.offset - b.width / 2 && off < b.offset + b.width / 2);
      if (band) out.set(bandKey(pathId, x, z), band.surface);
    });
  }
  return out;
};

/** A cell with the paving of a mix, if it has one; a shoulder is a border and takes `edge`. */
const paver =
  (seed: number) =>
  (cell: GroundCell, mix: SurfaceMix | undefined, border = false): GroundCell => {
    if (!mix) return cell;
    const material = mixLayer(seed, mix, cell.x, cell.z, border ? 1 : 0);
    return { ...cell, paving: mix.id, material };
  };

interface Laying {
  readonly seed: number;
  readonly paved: ReturnType<typeof paver>;
  readonly sections: ReadonlyMap<string, Section>;
}

/** The cells of the bands beside the ways; the verge along a flight is its bank. */
const bandCells = (
  { paved, sections }: Laying,
  sides: LotPlan['frontage']['sides'],
  flights: ReadonlySet<string>,
): GroundCell[] =>
  sides.map(({ x, z, y, routeId, band }) => {
    const { surfaces } = sections.get(routeId)!;
    const banked =
      band === 'verge' && CARDINAL_DIRS.some(({ dx, dz }) => flights.has(cellKey(x + dx, z + dz)));
    const cell = { x, z, y, surface: band, ...level(y) };
    return paved(cell, surfaces[banked ? 'bank' : band], band === 'shoulder');
  });

/** At the water a way or quay ends in its coping, and its column shows the wall face. */
const moor = (
  { seed, paved, sections }: Laying,
  cells: Map<string, GroundCell>,
  quay: Quay,
): void => {
  for (const [key, { pathId }] of quay.edge)
    cells.set(key, paved(cells.get(key)!, sections.get(pathId)!.surfaces.coping));
  for (const [key, cell] of cells) {
    const owner = quay.cells.get(key)?.pathId ?? quay.edge.get(key)?.pathId;
    const face = owner && sections.get(owner)!.surfaces.face;
    if (!face) continue;
    const material = mixLayer(seed, face, cell.x, cell.z, 0);
    cells.set(key, { ...cell, face: { paving: face.id, material } });
  }
};

/**
 * A building sets the ground inside its footprint. A quay under one stays built, at its floor, so
 * that the wall at the water has no hole.
 */
const clear = (cells: Map<string, GroundCell>, structures: LotPlan['structures']): void => {
  for (const { footprint, origin } of structures) {
    for (let z = footprint.minZ; z <= footprint.maxZ; z += 1) {
      for (let x = footprint.minX; x <= footprint.maxX; x += 1) {
        const cell = cells.get(cellKey(x, z));
        if (!cell?.face) cells.delete(cellKey(x, z));
        else
          cells.set(cellKey(x, z), { ...cell, ...level(origin.y), surface: 'quay', y: origin.y });
      }
    }
  }
};

export const groundCells = (
  input: RegionalInput,
  zone: WorldBlockIntent<'zone'>,
  { paths, plazas }: { readonly paths: readonly Path[]; readonly plazas: readonly Plaza[] },
  lots: LotPlan,
  quay: Quay,
): GroundCell[] => {
  const { publicCells, sides, edges } = lots.frontage;
  const ways = withLinks(mixesOf(input, paths, plazas), [...plazas, ...paths]);
  const classes = new Map(paths.map((path) => [path.symbol, sectionOf(input.packs, path)]));
  const sections = new Map(edges.map((edge) => [edge.pathId, classes.get(edge.classPathId)!]));
  const frames = framesOf(input, plazas, lots.frontage, sections);
  const routes = routeOf(publicCells, edges);
  const flights = climbing(lots.frontage);
  const strips = stripsOf(edges, sections);
  const paved = paver(input.intent.seed);
  const laying = { seed: input.intent.seed, paved, sections };
  const cells = new Map<string, GroundCell>();
  const put = (cell: GroundCell) => cells.set(cellKey(cell.x, cell.z), cell);
  bandCells(laying, sides, flights).forEach(put);
  for (const { x, z, y, pathId, step } of quay.cells.values()) {
    const cell = { x, z, y, surface: 'quay' as const, ...level(y) };
    const { surfaces } = sections.get(pathId)!;
    put(paved(cell, step ? surfaces.stair : surfaces.quay));
  }
  // Only a zone that places structures has walks, and it states their surface.
  const paving = lots.frontage.walk.length > 0 && mixOf(input, zone.walk_surface!, zone.span);
  const walk = (cell: Omit<GroundCell, 'surface'>) => {
    if (!paving) return;
    const material = mixLayer(input.intent.seed, paving, cell.x, cell.z, 0);
    const face = cells.get(cellKey(cell.x, cell.z))?.face;
    put({ ...cell, surface: 'walk', paving: paving.id, material, ...(face && { face }) });
  };
  for (const { x, z, y, kind, facing } of lots.frontage.walk)
    walk({ x, z, y, shape: kind, facing });
  for (const { x, z, y, surface } of publicCells) {
    const cell = { x, z, y, surface, ...level(y) };
    const route = routes.get(cellKey(x, z))!;
    if (surface === 'plaza') {
      const { field, ringAt } = frames.get(route)!;
      put(paved(cell, ringAt(x, z) ?? field));
    } else if (surface === 'street') {
      const stair = flights.has(cellKey(x, z)) && sections.get(route)!.surfaces.stair;
      put(paved(cell, stair || strips.get(bandKey(route, x, z)) || ways.get(route)));
    } else {
      put(paved(cell, sections.get(route)!.surfaces[surface]));
    }
  }
  moor(laying, cells, quay);
  // A threshold inside a footprint belongs to its structure.
  clear(cells, lots.structures);
  // But its porch is open ground, and the walk goes on over it to the doorway.
  for (const { x, z, y } of lots.porches) walk({ x, z, y, ...level(y) });
  return [...cells.values()].sort((a, b) => a.x - b.x || a.z - b.z);
};
