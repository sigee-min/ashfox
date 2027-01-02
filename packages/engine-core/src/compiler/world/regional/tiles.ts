/**
 * Region tiles of a plan. A structure or object belongs to the tile of its origin cell; a tile it
 * only reaches into names it by ID. A tile depends on the plan and its own coordinate alone.
 */
import { rowInTile } from '../regions/columnRows';
import { floorDiv, region, type RegionGround, type SignedTile } from '../regions';
import type { Bounds2 } from '../frontage';
import { tileMedia } from './media';
import { tileColumns, tileDecorations } from './columns';
import { solidColumns } from '../../structure/bricks';
import { gridMiddle, gridPivot, objectCell, worldCell } from './shape';
import type { StructureShapeGrid } from './types';
import { explicitRuns, placedRuns, projectTerrain, type Run } from './volume';
import { NO_EDITS } from './terrain';
import type { FlightGroup, RegionalPlan, RegionalTile, TileContent, ZonePlan } from './types';

function excavate(
  bottomTick: number,
  cellAt: (sx: number, sz: number) => { readonly x: number; readonly z: number },
  columns: ReturnType<typeof solidColumns>,
  width: number,
  side: number,
  at: (tx: number, tz: number) => TileContent,
) {
  for (const [index, runs] of columns) {
    const { x, z } = cellAt(index % width, Math.floor(index / width));
    const tx = floorDiv(x, side),
      tz = floorDiv(z, side);
    const cuts = at(tx, tz).cuts;
    const column = (z - tz * side) * side + x - tx * side;
    cuts.set(
      column,
      [
        ...(cuts.get(column) ?? []),
        ...runs.map(({ low, high }) => ({
          low: bottomTick + 2 * low,
          high: bottomTick + 2 * high,
        })),
      ].sort((a, b) => a.low - b.low),
    );
  }
}

function embeddedRuns(grid: StructureShapeGrid) {
  const depth = -(grid.originY ?? 0);
  const columns = new Map<number, Run[]>();
  for (const [col, runs] of solidColumns(grid.voxels)) {
    const cut = runs.flatMap(({ low, high }) =>
      low < depth ? [{ low, high: Math.min(high, depth) }] : [],
    );
    if (cut.length > 0) columns.set(col, cut);
  }
  return columns;
}

function embeddedObjectGrid(grid: StructureShapeGrid) {
  return {
    grid,
    columns: embeddedRuns(grid),
    pivot: gridPivot(grid),
    middle: gridMiddle(grid),
  };
}

function tileAt(tiles: Map<string, TileContent>, tx: number, tz: number): TileContent {
  const key = `${tx},${tz}`;
  const known = tiles.get(key);
  if (known) return known;
  const content: TileContent = {
    cuts: new Map(),
    ground: [],
    contacts: [],
    structures: [],
    objects: [],
    flights: [],
  };
  tiles.set(key, content);
  return content;
}

function reachedTiles(
  tiles: Map<string, TileContent>,
  { minX, minZ, maxX, maxZ }: Bounds2,
  tileBlocks: number,
): TileContent[] {
  const out: TileContent[] = [];
  for (let tz = floorDiv(minZ, tileBlocks); tz <= floorDiv(maxZ, tileBlocks); tz += 1) {
    for (let tx = floorDiv(minX, tileBlocks); tx <= floorDiv(maxX, tileBlocks); tx += 1) {
      out.push(tileAt(tiles, tx, tz));
    }
  }
  return out;
}

function indexZone(
  zone: ZonePlan,
  tiles: Map<string, TileContent>,
  tileBlocks: number,
  grids: ReadonlyMap<string, StructureShapeGrid>,
  written: ReadonlyMap<string, ReturnType<typeof solidColumns>>,
  embedded: ReadonlyMap<string, ReturnType<typeof embeddedObjectGrid>>,
) {
  const at = (tx: number, tz: number) => tileAt(tiles, tx, tz);
  for (const cell of zone.ground) {
    at(floorDiv(cell.x, tileBlocks), floorDiv(cell.z, tileBlocks)).ground.push(cell);
  }
  for (const cell of zone.contacts) {
    at(floorDiv(cell.x, tileBlocks), floorDiv(cell.z, tileBlocks)).contacts.push(cell);
  }
  for (const structure of zone.structures) {
    excavate(
      structure.bottomTick,
      (x, z) => worldCell(structure, { x, z }),
      written.get(structure.packId)!,
      grids.get(structure.packId)!.size[0],
      tileBlocks,
      at,
    );
    for (const content of reachedTiles(tiles, structure.lot, tileBlocks)) {
      content.structures.push(structure);
    }
  }
  for (const object of zone.objects) {
    const built = embedded.get(object.packId);
    if (built && built.columns.size > 0) {
      excavate(
        object.origin.y + 2 * (built.grid.originY ?? 0),
        (x, z) => objectCell(object, built.pivot, built.middle, x, z),
        built.columns,
        built.grid.size[0],
        tileBlocks,
        at,
      );
    }
    for (const content of reachedTiles(tiles, object.footprint, tileBlocks)) {
      content.objects.push(object);
    }
  }
}

export const indexTiles = (
  grids: ReadonlyMap<string, StructureShapeGrid>,
  zones: readonly ZonePlan[],
  flights: readonly FlightGroup[],
  tileBlocks: number,
  objectGrids: ReadonlyMap<string, StructureShapeGrid> = new Map(),
): ReadonlyMap<string, TileContent> => {
  const tiles = new Map<string, TileContent>();
  const written = new Map(
    [...grids].map(([id, grid]) => [id, solidColumns(grid.voxels, 0)] as const),
  );
  const embedded = new Map(
    [...objectGrids].map(([id, grid]) => [id, embeddedObjectGrid(grid)] as const),
  );
  for (const zone of zones) {
    indexZone(zone, tiles, tileBlocks, grids, written, embedded);
  }
  for (const flight of flights) {
    for (const content of reachedTiles(tiles, flight.bounds, tileBlocks)) {
      content.flights.push(flight);
    }
  }
  return tiles;
};

function gradedRuns(plan: RegionalPlan, terrain: RegionGround, heights: Int32Array) {
  const { tile } = terrain;
  const { tiles, clipped, floor, protectedRock } = plan.field;

  const key = `${tile.tx},${tile.tz}`;
  const rows = tiles.pages.has(key);
  const cuts = plan.tiles.get(key)?.cuts;
  if (!rows && !clipped && !cuts?.size) return [];
  return Array.from(heights, (height, i) => {
    const runs = explicitRuns(rowInTile(tiles, key, i), clipped);
    const spans = cuts?.get(i);
    const cut = spans?.filter((s) => s.low < (runs?.at(-1)?.high ?? height));
    if (!cut?.length && (!runs || height === terrain.heights[i])) return runs;
    const graded = [];
    for (const run of runs ?? [{ low: floor, high: height }]) {
      if (run.low === floor && height <= floor) continue;
      graded.push(
        run.low === floor && height !== terrain.heights[i] ? { low: run.low, high: height } : run,
      );
    }
    if (!cut?.length) return graded;
    const x = terrain.minX + (i % terrain.tileBlocks),
      z = terrain.minZ + Math.floor(i / terrain.tileBlocks);
    return placedRuns(x, z, graded, cut, protectedRock.get(key) ?? []);
  });
}

export const regionalTile = (plan: RegionalPlan, tile: SignedTile): RegionalTile => {
  const { shoreBlocks } = plan.ground;
  const terrain = region(
    plan.seed,
    plan.terrain,
    tile,
    NO_EDITS,
    plan.summary,
    shoreBlocks,
    projectTerrain(plan.field),
  );
  const { minX, minZ, tileBlocks } = terrain;
  const content = plan.tiles.get(`${tile.tx},${tile.tz}`);
  const heights = Int32Array.from(terrain.heights);
  const set = (x: number, z: number, y: number) => {
    const dx = x - minX;
    const dz = z - minZ;
    const inside = dx >= 0 && dx < tileBlocks && dz >= 0 && dz < tileBlocks;
    if (inside) heights[dz * tileBlocks + dx] = y;
  };
  for (const cell of content?.contacts ?? []) set(cell.x, cell.z, cell.y);
  // A bridge deck stands over the water; the ground under it stays.
  for (const cell of content?.ground ?? []) {
    if (cell.surface !== 'bridge') set(cell.x, cell.z, cell.y);
  }
  const inTile = ({ x, z }: { readonly x: number; readonly z: number }) =>
    floorDiv(x, tileBlocks) === tile.tx && floorDiv(z, tileBlocks) === tile.tz;
  const owned = (item: { readonly origin: { readonly x: number; readonly z: number } }) =>
    inTile(item.origin);
  const flights = content?.flights ?? [];
  const references = [...(content?.structures ?? []), ...(content?.objects ?? [])].filter(
    (item) => !owned(item),
  );
  const solids = gradedRuns(plan, terrain, heights);
  const media = tileMedia(plan, terrain, heights, solids);
  const columns = tileColumns(plan, terrain, content, solids, media);
  return {
    tile: terrain.tile,
    solids,
    media,
    terrain,
    heights,
    columns,
    decorations: tileDecorations(plan, terrain, heights, columns, content),
    ground: content?.ground ?? [],
    contacts: content?.contacts ?? [],
    structures: content?.structures.filter(owned) ?? [],
    objects: content?.objects.filter(owned) ?? [],
    flights: flights.filter((flight) => inTile(flight.home)),
    references,
  };
};

/** A tile of ground beyond the domain: its terrain and water, and nothing of the plan on it. */
export const exteriorTile = (
  plan: RegionalPlan,
  ground: RegionGround & { readonly gaps: ReadonlyMap<number, Run> },
): RegionalTile => {
  const solids: Run[][] = [];
  for (const [at, gap] of ground.gaps)
    solids[at] = [
      { low: plan.field.floor, high: gap.low },
      { low: gap.high, high: ground.heights[at]! },
    ];
  const media = tileMedia(plan, ground, ground.heights, solids);
  return {
    tile: ground.tile,
    solids,
    media,
    terrain: ground,
    heights: ground.heights,
    columns: tileColumns(plan, ground, undefined, solids, media),
    decorations: [],
    ground: [],
    contacts: [],
    structures: [],
    objects: [],
    flights: [],
    references: [],
  };
};
