/**
 * The terrain of a world, from compiler/world/regions, and the ground of one zone read from it
 * tile by tile. The datum and `at` of the terrain are applied here, once: X and Z stay counted
 * from the terrain centre, and world-framed coordinates are shifted by `offsetX` and `offsetZ`.
 */
import type { TerrainSource } from '../regions/types';
import type { WorldIntent, WorldBlockIntent } from '../../../project/world/intent';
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
import { terrainField, projectTerrain, type TerrainField } from './volume';
import { contentOf } from './lookup';
import { RegionalFailure, type RegionalPack } from './types';

export const NO_EDITS: RegionRevision = Object.freeze({ number: 0, edits: [] });

export interface WorldTerrain {
  readonly field: TerrainField;
  readonly seed: number;
  readonly spec: RegionTerrainSpec;
  readonly summary: CatchmentSummary;
  readonly tileBlocks: number;
  readonly bounds: Bounds2;
  readonly offsetX: number;
  readonly offsetZ: number;
}

export interface ZoneGround {
  readonly grid: UsableGrid & { readonly waterLevelTicks: Int32Array };
  readonly tiles: number;
  readonly overhead: Int32Array;
}

type Terrain = WorldBlockIntent<'terrain'>;
function failSource(block: Terrain, message: string): never {
  throw new RegionalFailure({ code: 'world.invalid-terrain', message, span: block.span });
}

function presetOf(
  block: Terrain,
  packs: readonly RegionalPack[],
  blockMeters: number,
): RegionTerrainSpec {
  const preset = contentOf(packs, block.preset, 'terrain', block.span).preset;
  const lift = ((block.datum + (block.at?.[1] ?? 0)) * blockMeters) / 2;
  return {
    ...preset,
    id: block.symbol,
    blockMeters,
    widthMeters: block.size[0] * blockMeters,
    depthMeters: block.size[1] * blockMeters,
    seaLevelMeters: preset.seaLevelMeters + lift,
    baseElevationMeters: preset.baseElevationMeters + lift,
  };
}

// Catmull-Rom interpolates the authored positions. Linear attributes prevent
// overshoot of positive widths and exponents between controls.
function axisOf(block: Terrain) {
  const axis: TerrainSource['axis'][number][] = [];
  const n = block.axis_x?.length ?? 0;
  for (let i = 1; i < n; i++) {
    for (let j = i === 1 ? 0 : 1; j <= 8; j++) {
      const t = j / 8;
      const cubic = (row: readonly number[]) => {
        const a = row[Math.max(0, i - 2)]!,
          b = row[i - 1]!,
          c = row[i]!,
          d = row[Math.min(n - 1, i + 1)]!;
        return b + t * 0.5 * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
      };
      const mix = (row: readonly number[]) => row[i - 1]! + (row[i]! - row[i - 1]!) * t;
      const x = cubic(block.axis_x!),
        z = cubic(block.axis_z!);
      const last = axis.at(-1);
      if (last?.x === x && last.z === z) continue;
      axis.push({
        x,
        z,
        radius: mix(block.width!),
        relief: 2 * mix(block.relief!),
        falloff: mix(block.falloff!),
      });
    }
  }
  return axis;
}

function sourceOf(
  block: Terrain,
  domain: Terrain,
  packs: readonly RegionalPack[],
  bm: number,
): TerrainSource {
  const x = block.at![0] - (domain.at?.[0] ?? 0),
    z = block.at![2] - (domain.at?.[2] ?? 0);
  const minX = x - Math.floor(block.size[0] / 2),
    minZ = z - Math.floor(block.size[1] / 2);
  const maxX = minX + block.size[0],
    maxZ = minZ + block.size[1];
  const left = -Math.floor(domain.size[0] / 2),
    back = -Math.floor(domain.size[1] / 2);
  if (minX < left || minZ < back || maxX > left + domain.size[0] || maxZ > back + domain.size[1])
    failSource(block, 'Terrain source extends outside the world domain.');
  const spec = presetOf(block, packs, bm);
  const preset = normalizeTerrain({
    ...spec,
    landforms: spec.landforms?.map((l) => ({
      ...l,
      xMeters: l.xMeters + x * bm,
      zMeters: l.zMeters + z * bm,
    })),
  });
  const ticks = (band?: readonly [number, number]) => band && ([band[0] * 2, band[1] * 2] as const);
  return {
    preset,
    x,
    z,
    minX,
    minZ,
    maxX,
    maxZ,
    weight: (block.weight ?? 1) * 2 ** block.priority!,
    transition: block.transition ?? 0,
    climate: block.climate,
    altitude: ticks(block.altitude),
    depth: ticks(block.depth),
    erosion: block.erosion ?? 0,
    terrace: block.terrace ?? 0,
    phase: block.phase ?? 0,
    axis: axisOf(block),
  };
}

function limits(preset: TerrainSource['preset'], axis: TerrainSource['axis'] = [], terrace = 0) {
  let low = preset.baseElevationTicks - preset.reliefTicks,
    high = preset.baseElevationTicks + preset.reliefTicks;
  for (const l of preset.landforms) {
    if (l.kind === 'basin') low -= Math.abs(l.deltaTicks);
    else high += Math.abs(l.deltaTicks);
  }
  const delta = axis.map((point) => point.relief);
  return { low: low + Math.min(0, ...delta) - terrace, high: high + Math.max(0, ...delta) };
}

export const resolveTerrain = (
  intent: WorldIntent,
  packs: readonly RegionalPack[],
): WorldTerrain => {
  const block = intent.terrains.find((b) => b.priority === undefined);
  if (!block)
    throw new RegionalFailure({
      code: 'world.terrain-domain',
      message: 'A world needs a terrain domain.',
      span: intent.span,
    });
  const bm = intent.block / 1000;
  const sources = intent.terrains
    .filter((b) => b !== block)
    .map((b) => sourceOf(b, block, packs, bm));
  const spec = { ...presetOf(block, packs, bm), sources };
  const normalized = normalizeTerrain(spec);
  const [offsetX, , offsetZ] = block.at ?? [0, 0, 0];
  const minX = -Math.floor(block.size[0] / 2),
    minZ = -Math.floor(block.size[1] / 2);
  const bounds = { minX, minZ, maxX: minX + block.size[0] - 1, maxZ: minZ + block.size[1] - 1 };
  const base = limits(normalized);
  let floor = base.low - 32,
    top = floor;
  for (const source of sources) {
    if (!source.weight) continue;
    const range = limits(source.preset, source.axis, source.terrace);
    if (range.low - 32 < -32767 || range.high > 32767)
      failSource(
        intent.terrains.find((b) => b.symbol === source.preset.id)!,
        'Terrain profile exceeds signed height limits.',
      );
    floor = Math.min(floor, range.low - 32);
    top = Math.max(top, range.high);
  }
  const summary = buildCatchmentSummary(intent.seed, normalized, []);
  return {
    field: terrainField(block, spec, summary, intent.seed, floor, intent.blocksPerTile, top),
    seed: intent.seed,
    spec,
    summary,
    tileBlocks: intent.blocksPerTile,
    bounds,
    offsetX,
    offsetZ,
  };
};

export const sampleZone = (terrain: WorldTerrain, bounds: Bounds2): ZoneGround => {
  const { seed, spec, summary, tileBlocks } = terrain;
  const { minX, minZ, maxX, maxZ } = bounds;
  const sizeX = maxX - minX + 1;
  const sizeZ = maxZ - minZ + 1;
  const overhead = new Int32Array(sizeX * sizeZ).fill(0x7fffffff);
  const usable = new Uint8Array(sizeX * sizeZ);
  const water = new Uint8Array(sizeX * sizeZ);
  const heightTicks = new Int32Array(sizeX * sizeZ);
  const waterLevelTicks = new Int32Array(sizeX * sizeZ);
  let tiles = 0;
  for (let tz = floorDiv(minZ, tileBlocks); tz <= floorDiv(maxZ, tileBlocks); tz += 1) {
    for (let tx = floorDiv(minX, tileBlocks); tx <= floorDiv(maxX, tileBlocks); tx += 1) {
      const tile = region(
        seed,
        spec,
        { tx, tz },
        NO_EDITS,
        summary,
        0,
        projectTerrain(terrain.field, tileBlocks),
      );
      const rows = terrain.field.tiles.get(`${tx},${tz}`);
      tiles += 1;
      const lastZ = Math.min(maxZ, tile.minZ + tileBlocks - 1);
      const lastX = Math.min(maxX, tile.minX + tileBlocks - 1);
      for (let z = Math.max(minZ, tile.minZ); z <= lastZ; z += 1) {
        for (let x = Math.max(minX, tile.minX); x <= lastX; x += 1) {
          const from = (z - tile.minZ) * tileBlocks + (x - tile.minX);
          const to = (z - minZ) * sizeX + (x - minX);
          const ceiling = rows?.get(from)?.find((r) => r.low >= tile.heights[from]!);
          if (ceiling) overhead[to] = ceiling.low;
          usable[to] = tile.buildable[from]!;
          water[to] = tile.waterKind[from]!;
          heightTicks[to] = tile.heights[from]!;
          waterLevelTicks[to] = tile.waterLevelTicks[from]!;
        }
      }
    }
  }
  const grid = { minX, minZ, sizeX, sizeZ, usable, water, heightTicks, waterLevelTicks };
  return { grid, tiles, overhead };
};
