/**
 * Region tiles of a plan. A structure or object belongs to the tile of its origin cell; a tile it
 * only reaches into names it by ID. A tile depends on the plan and its own coordinate alone.
 */
import { floorDiv, normalizeTerrain, region, type RegionGround } from '../regions';
import type { SignedTile, TileRange } from '../regions';
import type { Bounds2 } from '../frontage';
import { tileColumns, tileDecorations } from './columns';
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
    const content: TileContent = { ground: [], structures: [], objects: [], flights: [] };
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

export const regionalTile = (plan: RegionalPlan, tile: SignedTile): RegionalTile => {
  const { shoreBlocks } = plan.ground;
  const terrain = region(plan.seed, plan.terrain, tile, NO_EDITS, plan.summary, shoreBlocks);
  const { minX, minZ, tileBlocks } = terrain;
  const content = plan.tiles.get(`${tile.tx},${tile.tz}`);
  const heights = Int32Array.from(terrain.heights);
  const set = (x: number, z: number, y: number) => {
    const dx = x - minX;
    const dz = z - minZ;
    const inside = dx >= 0 && dx < tileBlocks && dz >= 0 && dz < tileBlocks;
    if (inside) heights[dz * tileBlocks + dx] = y;
  };
  // Water inside a lot across a bank stays; a lot afloat levels nothing.
  for (const { lot, origin } of content?.structures ?? []) {
    for (let z = lot.minZ; z <= lot.maxZ; z += 1) {
      for (let x = lot.minX; x <= lot.maxX; x += 1) {
        const at = (z - minZ) * tileBlocks + (x - minX);
        if (!terrain.waterKind[at]) set(x, z, origin.y);
      }
    }
  }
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
    terrain,
    heights,
    columns,
    decorations: tileDecorations(plan, terrain, columns, content),
    ground: content?.ground ?? [],
    structures: content?.structures.filter(owned) ?? [],
    objects: content?.objects.filter(owned) ?? [],
    flights: flights.filter((flight) => inTile(flight.home)),
    references,
  };
};

/** A tile of ground beyond the domain: its terrain and water, and nothing of the plan on it. */
export const exteriorTile = (plan: RegionalPlan, ground: RegionGround): RegionalTile => ({
  tile: ground.tile,
  terrain: ground,
  heights: ground.heights,
  columns: tileColumns(plan, ground, undefined),
  decorations: [],
  ground: [],
  structures: [],
  objects: [],
  flights: [],
  references: [],
});

/**
 * One tile after the other in (tz, tx) order, holding none of them; stops between two tiles when
 * the signal is aborted. Returns how many were delivered.
 */
export function* iterateRegionalTiles(
  plan: RegionalPlan,
  options: { readonly range?: TileRange; readonly signal?: AbortSignal } = {},
): Generator<RegionalTile, number, void> {
  const range = options.range ?? normalizeTerrain(plan.terrain);
  let delivered = 0;
  for (let tz = range.minTz; tz < range.maxTz; tz += 1) {
    for (let tx = range.minTx; tx < range.maxTx; tx += 1) {
      options.signal?.throwIfAborted();
      yield regionalTile(plan, { tx, tz });
      delivered += 1;
    }
  }
  return delivered;
}
