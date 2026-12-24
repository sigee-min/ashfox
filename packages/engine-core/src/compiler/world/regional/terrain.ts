/**
 * The terrain of a world, from compiler/world/regions, and the ground of one zone read from it
 * tile by tile. The datum and `at` of the terrain are applied here, once: X and Z stay counted
 * from the terrain centre, and world-framed coordinates are shifted by `offsetX` and `offsetZ`.
 */
import type { WorldIntent } from '../../../project/world/intent';
import type { Bounds2, UsableGrid } from '../frontage';
import {
  buildCatchmentSummary,
  floorDiv,
  normalizeTerrain,
  region,
  type CatchmentSummary,
  type RegionRevision,
  type RegionTerrainSpec,
} from '../regions';
import { contentOf } from './lookup';
import { RegionalFailure, type GroundRole, type PlanGround, type RegionalPack } from './types';

export const NO_EDITS: RegionRevision = Object.freeze({ number: 0, edits: [] });

/** What covers an open column: the bed under water, the shore beside it, rock where it is steep. */
export const groundRole = (
  slope: number,
  waterDistance: number,
  water: number,
  { rockSlope, shoreBlocks }: Pick<PlanGround, 'rockSlope' | 'shoreBlocks'>,
): Exclude<GroundRole, 'built'> => {
  if (water) return 'bed';
  if (waterDistance <= shoreBlocks) return 'shore';
  // A slope is in ticks of half a block per block.
  return rockSlope !== undefined && slope / 2 >= rockSlope ? 'rock' : 'top';
};

export interface WorldTerrain {
  readonly seed: number;
  readonly spec: RegionTerrainSpec;
  readonly summary: CatchmentSummary;
  readonly tileBlocks: number;
  readonly ground: Pick<PlanGround, 'rockSlope' | 'shoreBlocks'>;
  readonly bounds: Bounds2;
  readonly offsetX: number;
  readonly offsetZ: number;
}

export interface ZoneGround {
  readonly grid: UsableGrid & {
    readonly waterLevelTicks: Int32Array;
    /** 1 on bare rock, where nothing with a crown takes root; absent where no ground is rock. */
    readonly rocky?: Uint8Array;
  };
  readonly tiles: number;
}

export const resolveTerrain = (
  intent: WorldIntent,
  packs: readonly RegionalPack[],
): WorldTerrain => {
  const block = intent.terrains[0];
  if (!block || intent.terrains.length > 1) {
    const message = 'A world needs exactly one terrain.';
    const span = intent.terrains[1]?.span ?? intent.span;
    throw new RegionalFailure({ code: 'world.terrain-count', message, span });
  }
  const preset = contentOf(packs, block.preset, 'terrain', block.span).preset;
  const blockMeters = intent.block / 1000;
  const [offsetX, offsetY, offsetZ] = block.at ?? [0, 0, 0];
  const lift = (((block.datum ?? 0) + offsetY) * blockMeters) / 2;
  const spec: RegionTerrainSpec = {
    ...preset,
    id: block.symbol,
    blockMeters,
    widthMeters: block.size[0] * blockMeters,
    depthMeters: block.size[1] * blockMeters,
    seaLevelMeters: preset.seaLevelMeters + lift,
    baseElevationMeters: preset.baseElevationMeters + lift,
  };
  const minX = -Math.floor(block.size[0] / 2);
  const minZ = -Math.floor(block.size[1] / 2);
  const maxX = minX + block.size[0] - 1;
  const maxZ = minZ + block.size[1] - 1;
  return {
    seed: intent.seed,
    spec,
    summary: buildCatchmentSummary(intent.seed, normalizeTerrain(spec), []),
    tileBlocks: intent.blocksPerTile,
    ground: {
      shoreBlocks: block.preset.thresholds?.shore_width ?? 0,
      rockSlope: block.preset.thresholds?.rock_slope,
    },
    bounds: { minX, minZ, maxX, maxZ },
    offsetX,
    offsetZ,
  };
};

export const sampleZone = (terrain: WorldTerrain, bounds: Bounds2): ZoneGround => {
  const { seed, spec, summary, tileBlocks } = terrain;
  const { minX, minZ, maxX, maxZ } = bounds;
  const sizeX = maxX - minX + 1;
  const sizeZ = maxZ - minZ + 1;
  const usable = new Uint8Array(sizeX * sizeZ);
  const water = new Uint8Array(sizeX * sizeZ);
  const rocky = terrain.ground.rockSlope === undefined ? undefined : new Uint8Array(sizeX * sizeZ);
  const heightTicks = new Int32Array(sizeX * sizeZ);
  const waterLevelTicks = new Int32Array(sizeX * sizeZ);
  let tiles = 0;
  for (let tz = floorDiv(minZ, tileBlocks); tz <= floorDiv(maxZ, tileBlocks); tz += 1) {
    for (let tx = floorDiv(minX, tileBlocks); tx <= floorDiv(maxX, tileBlocks); tx += 1) {
      const tile = region(seed, spec, { tx, tz }, NO_EDITS, summary);
      tiles += 1;
      const lastZ = Math.min(maxZ, tile.minZ + tileBlocks - 1);
      const lastX = Math.min(maxX, tile.minX + tileBlocks - 1);
      for (let z = Math.max(minZ, tile.minZ); z <= lastZ; z += 1) {
        for (let x = Math.max(minX, tile.minX); x <= lastX; x += 1) {
          const from = (z - tile.minZ) * tileBlocks + (x - tile.minX);
          const to = (z - minZ) * sizeX + (x - minX);
          usable[to] = tile.buildable[from]!;
          water[to] = tile.waterKind[from]!;
          heightTicks[to] = tile.heights[from]!;
          waterLevelTicks[to] = tile.waterLevelTicks[from]!;
          if (!rocky) continue;
          const slope = tile.slope[from]!;
          const role = groundRole(slope, tile.waterDistance[from]!, water[to]!, terrain.ground);
          rocky[to] = Number(role === 'rock');
        }
      }
    }
  }
  const grid = { minX, minZ, sizeX, sizeZ, usable, water, heightTicks, waterLevelTicks, rocky };
  return { grid, tiles };
};
