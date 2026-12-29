import { groundLine } from '../support';
/**
 * Flocks. A flying design has a home cell in its zone and wheels round it; nothing on the ground
 * is reserved for it. Its height is solved once, after every zone, over everything under the
 * swept area, so one altitude holds in every tile.
 */
import { blockSalt, worldBlockHash } from '../../../math/blockHash';
import type { Bounds2 } from '../frontage';
import type { PopulateItem } from './spots';
import { sampleZone, type WorldTerrain } from './terrain';
import type { FlightGroup, ZonePlan } from './types';

/** Radius of the loop a flock flies, in blocks; smaller in a smaller zone. */
const LOOP_RADIUS = 12;
/** Ticks that a flock may dip below its altitude and rise above it. */
const BOB_TICKS = 2;

export interface Flyer {
  readonly item: PopulateItem;
  readonly zoneId: string;
  readonly bounds: Bounds2;
}

const overlaps = (a: Bounds2, b: Bounds2) =>
  a.minX <= b.maxX && b.minX <= a.maxX && a.minZ <= b.maxZ && b.minZ <= a.maxZ;

/** Highest ground, water, roof or crown under a box, in ticks. */
const highest = (terrain: WorldTerrain, zones: readonly ZonePlan[], box: Bounds2): number => {
  const { grid } = sampleZone(terrain, box);
  let top = -Infinity;
  for (let at = 0; at < grid.heightTicks.length; at += 1) {
    const surface = grid.water[at] ? groundLine(grid, at) : grid.heightTicks[at]!;
    top = Math.max(top, surface);
  }
  for (const zone of zones) {
    for (const cell of zone.ground) {
      if (overlaps(box, { minX: cell.x, minZ: cell.z, maxX: cell.x, maxZ: cell.z })) {
        top = Math.max(top, cell.y);
      }
    }
    for (const { footprint, topTick } of zone.structures) {
      if (overlaps(box, footprint)) top = Math.max(top, topTick);
    }
    for (const object of zone.objects) {
      const crown = object.origin.y + object.heightTicks;
      if (overlaps(box, object.footprint)) top = Math.max(top, crown);
    }
  }
  return top;
};

export const planFlights = (
  terrain: WorldTerrain,
  zones: readonly ZonePlan[],
  flyers: readonly Flyer[],
): FlightGroup[] =>
  flyers.map(({ item, zoneId, bounds }) => {
    const width = bounds.maxX - bounds.minX + 1;
    const depth = bounds.maxZ - bounds.minZ + 1;
    const { reach, heightTicks } = item.size;
    const room = Math.floor((Math.min(width, depth) - 1) / 2) - reach;
    const radius = Math.max(0, Math.min(LOOP_RADIUS, room));
    // Near the middle of what it keeps over, off it by at most half a loop each way.
    const hash = worldBlockHash(0, 0, 0, blockSalt(item.block.symbol, terrain.seed));
    const home = {
      x: ((bounds.minX + bounds.maxX) >> 1) + (hash % (radius + 1)) - (radius >> 1),
      z: ((bounds.minZ + bounds.maxZ) >> 1) + ((hash >>> 16) % (radius + 1)) - (radius >> 1),
    };
    const all = terrain.bounds;
    const sweep = radius + reach;
    const box = {
      minX: Math.max(all.minX, home.x - sweep),
      minZ: Math.max(all.minZ, home.z - sweep),
      maxX: Math.min(all.maxX, home.x + sweep),
      maxZ: Math.min(all.maxZ, home.z + sweep),
    };
    const area = item.size.sizeX * item.size.sizeZ;
    const count = item.block.count ?? Math.floor((item.block.density! * width * depth) / area);
    return {
      id: `${item.block.symbol}:flock`,
      zoneId,
      blockSymbol: item.block.symbol,
      packId: item.block.use.id,
      count,
      home,
      radius,
      reach,
      // The lowest the flock comes is the clearance above the highest thing under it.
      altitude: highest(terrain, zones, box) + item.flightTicks! + BOB_TICKS,
      clearance: item.flightTicks!,
      extent: { down: BOB_TICKS, up: BOB_TICKS + heightTicks },
      bounds: box,
      behaviour: item.behaviour,
    };
  });
