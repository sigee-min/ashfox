/**
 * Region tiles of a plan. A structure or object belongs to the tile of its origin cell; a tile it
 * only reaches into names it by ID. A tile depends on the plan and its own coordinate alone.
 */
import { floorDiv, region, type RegionGround, type SignedTile } from '../regions';
import type { Bounds2 } from '../frontage';
import { tileColumns, tileDecorations } from './columns';
import { projectTerrain } from './volume';
import { NO_EDITS } from './terrain';
import type { FlightGroup, RegionalPlan, RegionalTile, TileContent, ZonePlan } from './types';

export const indexTiles = (
  zones: readonly ZonePlan[],
  flights: readonly FlightGroup[],
  tileBlocks: number,
): ReadonlyMap<string, TileContent> => {
  const tiles = new Map<string, TileContent>();
  const at = (tx: number, tz: number): TileContent => {
    const key = `${tx},${tz}`;
    const known = tiles.get(key);
    if (known) return known;
    const content: TileContent = {
      ground: [],
      contacts: [],
      structures: [],
      objects: [],
      flights: [],
    };
    tiles.set(key, content);
    return content;
  };
  const reached = ({ minX, minZ, maxX, maxZ }: Bounds2): TileContent[] => {
    const out: TileContent[] = [];
    for (let tz = floorDiv(minZ, tileBlocks); tz <= floorDiv(maxZ, tileBlocks); tz += 1) {
      for (let tx = floorDiv(minX, tileBlocks); tx <= floorDiv(maxX, tileBlocks); tx += 1) {
        out.push(at(tx, tz));
      }
    }
    return out;
  };
  for (const zone of zones) {
    for (const cell of zone.ground) {
      at(floorDiv(cell.x, tileBlocks), floorDiv(cell.z, tileBlocks)).ground.push(cell);
    }
    for (const cell of zone.contacts) {
      at(floorDiv(cell.x, tileBlocks), floorDiv(cell.z, tileBlocks)).contacts.push(cell);
    }
    for (const structure of zone.structures) {
      for (const content of reached(structure.lot)) content.structures.push(structure);
    }
    for (const object of zone.objects) {
      for (const content of reached(object.footprint)) content.objects.push(object);
    }
  }
  for (const flight of flights) {
    for (const content of reached(flight.bounds)) content.flights.push(flight);
  }
  return tiles;
};

function gradedRuns(plan: RegionalPlan, terrain: RegionGround, heights: Int32Array) {
  const { tile } = terrain;
  const { floor, tiles, clipped } = plan.field;

  const rows = tiles.get(`${tile.tx},${tile.tz}`);
  if (!rows && !clipped) return [];
  return Array.from(heights, (height, i) => {
    const runs = rows?.get(i);
    if (!runs) return clipped ? [] : undefined;
    if (height === terrain.heights[i]) return runs;
    return runs.flatMap((r) =>
      r.low <= floor && r.high > floor
        ? height > r.low
          ? [{ low: r.low, high: height }]
          : []
        : [r],
    );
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
    projectTerrain(plan.field, plan.summary.tileBlocks),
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
  const references = [
    ...[...(content?.structures ?? []), ...(content?.objects ?? [])].filter((item) => !owned(item)),
    ...flights.filter((flight) => !inTile(flight.home)),
  ].map((item) => item.id);
  const columns = tileColumns(plan, terrain, content);
  return {
    tile: terrain.tile,
    solids: gradedRuns(plan, terrain, heights),
    terrain,
    heights,
    columns,
    decorations: tileDecorations(plan, terrain, columns, content),
    ground: content?.ground ?? [],
    contacts: content?.contacts ?? [],
    structures: content?.structures.filter(owned) ?? [],
    objects: content?.objects.filter(owned) ?? [],
    flights: flights.filter((flight) => inTile(flight.home)),
    references,
  };
};

/** A tile of ground beyond the domain: its terrain and water, and nothing of the plan on it. */
export const exteriorTile = (plan: RegionalPlan, ground: RegionGround): RegionalTile => ({
  tile: ground.tile,
  solids: [],
  terrain: ground,
  heights: ground.heights,
  columns: tileColumns(plan, ground, undefined),
  decorations: [],
  ground: [],
  contacts: [],
  structures: [],
  objects: [],
  flights: [],
  references: [],
});
