import { round2 } from '@ashfox/internal-contracts';
import type {
  WorldAmbienceEmitter,
  WorldAmbienceEnclosure,
} from '../../../../../../library/sdk/spec/ambience';
import type { Vec3 } from '../../../model/identity';
import type { ResolvedWorldAmbience } from '../ambienceDesign';
import {
  WORLD_BIOME_IDS,
  type WorldHeightfield,
  type WorldLake,
  type WorldRiver,
  type WorldWaterfall,
} from '../contract';
import { worldChunkOrigin, worldGridIndex } from '../walkability';
import { enclosureIndexAt } from './ambientEnclosures';
import { addBoundsPoint, roundPoint, type BoundsDraft } from './ambientShared';

const RIVER_SAMPLE_STEP_M = 16;
const SHORE_SAMPLES_PER_AXIS = 8;
const MIN_SHORE_SAMPLES = 4;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const simplifyPolyline = (points: readonly Vec3[]): readonly Vec3[] => {
  if (points.length < 2) return [];
  const out: Vec3[] = [roundPoint(points[0]!)];
  let last = points[0]!;
  for (let i = 1; i < points.length - 1; i += 1) {
    const p = points[i]!;
    if (Math.hypot(p[0] - last[0], p[2] - last[2]) >= RIVER_SAMPLE_STEP_M) {
      out.push(roundPoint(p));
      last = p;
    }
  }
  const end = roundPoint(points[points.length - 1]!);
  const prev = out[out.length - 1]!;
  if (out.length === 1 || Math.hypot(end[0] - prev[0], end[2] - prev[2]) > 0.5) {
    out.push(end);
  }
  return out.length >= 2 ? out : [];
};

const collectRiverEmitters = (
  rivers: readonly WorldRiver[],
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const { riverHighFlow, riverLowFlow } = ambience.waterRules;
  for (const river of rivers) {
    const points = simplifyPolyline(river.points);
    if (points.length < 2) continue;
    const rule = river.maxFlow >= riverHighFlow.minFlow ? riverHighFlow : riverLowFlow;
    out.push({
      preset: rule.preset,
      shape: 'polyline',
      points,
      gainScale: round2(clamp(0.75 + river.width * 0.05, 0.75, 1.45)),
      seed: `water_river_${river.id}`,
      stageMask: ambience.presets[rule.preset].stageMask,
      enclosure: -1,
    });
  }
};

const collectWaterfallEmitters = (
  waterfalls: readonly WorldWaterfall[],
  enclosures: readonly WorldAmbienceEnclosure[],
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const rule = ambience.waterRules.waterfall;
  const stageMask = ambience.presets[rule.preset].stageMask;
  for (const wf of waterfalls) {
    const pos = roundPoint([
      (wf.top[0] + wf.bottom[0]) * 0.5,
      wf.bottom[1] + Math.min(2, wf.drop * 0.35),
      (wf.top[2] + wf.bottom[2]) * 0.5,
    ]);
    out.push({
      preset: rule.preset,
      shape: 'point',
      position: pos,
      gainScale: round2(clamp(0.85 + wf.drop * 0.05, 0.85, 1.75)),
      seed: `water_waterfall_${wf.id}`,
      stageMask,
      enclosure: enclosureIndexAt(enclosures, pos),
    });
  }
};

const collectLakeEmitters = (
  lakes: readonly WorldLake[],
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const rule = ambience.waterRules.lake;
  const stageMask = ambience.presets[rule.preset].stageMask;
  for (const lake of lakes) {
    const [cx, cz] = lake.center;
    const r = Math.max(2, lake.radius);
    out.push({
      preset: rule.preset,
      shape: 'box',
      min: roundPoint([cx - r, lake.waterLevel - 0.5, cz - r]),
      max: roundPoint([cx + r, lake.waterLevel + 2.5, cz + r]),
      gainScale: 1,
      seed: `water_lake_${lake.id}`,
      stageMask,
      enclosure: -1,
    });
  }
};

const isOceanShoreCell = (hf: WorldHeightfield, gx: number, gz: number): boolean => {
  const idx = gz * hf.gridSize + gx;
  const h = hf.heights[idx]!;
  if (h < hf.seaLevel - 0.6 || h > hf.seaLevel + 1.8) return false;
  if (WORLD_BIOME_IDS[hf.biomes[idx]!] === 'beach_sand') return true;
  const n = hf.gridSize;
  const neighbors = [
    gx > 0 ? idx - 1 : -1,
    gx + 1 < n ? idx + 1 : -1,
    gz > 0 ? idx - n : -1,
    gz + 1 < n ? idx + n : -1,
  ];
  return neighbors.some((ni) => ni >= 0 && hf.heights[ni]! < hf.seaLevel - 0.2);
};

const sampleChunkShoreBounds = (
  hf: WorldHeightfield,
  cx: number,
  cz: number,
  origin: number,
  step: number,
): BoundsDraft | undefined => {
  const draft = new Map<string, BoundsDraft>();
  const z0 = worldChunkOrigin(hf, cz);
  const x0 = worldChunkOrigin(hf, cx);
  for (let iz = 0; iz < SHORE_SAMPLES_PER_AXIS; iz += 1) {
    const wz = z0 + (iz + 0.5) * step;
    const gz = worldGridIndex(hf, wz, origin);
    for (let ix = 0; ix < SHORE_SAMPLES_PER_AXIS; ix += 1) {
      const wx = x0 + (ix + 0.5) * step;
      if (isOceanShoreCell(hf, worldGridIndex(hf, wx, origin), gz)) {
        addBoundsPoint(draft, 'shore', wx, hf.seaLevel, wz);
      }
    }
  }
  return draft.get('shore');
};

const collectOceanShoreEmitters = (
  hf: WorldHeightfield,
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const rule = ambience.waterRules.oceanShore;
  const stageMask = ambience.presets[rule.preset].stageMask;
  const origin = worldChunkOrigin(hf, 0);
  const step = hf.chunkSize / SHORE_SAMPLES_PER_AXIS;
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const b = sampleChunkShoreBounds(hf, cx, cz, origin, step);
      if (!b || b.count < MIN_SHORE_SAMPLES) continue;
      out.push({
        preset: rule.preset,
        shape: 'box',
        min: [Math.round(b.minX), Math.round(hf.seaLevel - 0.5), Math.round(b.minZ)],
        max: [Math.round(b.maxX), Math.round(hf.seaLevel + 4), Math.round(b.maxZ)],
        gainScale: 1,
        seed: `water_shore_${cx}_${cz}`,
        stageMask,
        enclosure: -1,
      });
    }
  }
};

/** Collects water ambience emitters (rivers, waterfalls, lakes, ocean shore) from `WaterRules`. */
export const collectWaterAmbienceEmitters = (
  hf: WorldHeightfield,
  rivers: readonly WorldRiver[],
  waterfalls: readonly WorldWaterfall[],
  lakes: readonly WorldLake[],
  enclosures: readonly WorldAmbienceEnclosure[],
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  collectRiverEmitters(rivers, ambience, out);
  collectWaterfallEmitters(waterfalls, enclosures, ambience, out);
  collectLakeEmitters(lakes, ambience, out);
  collectOceanShoreEmitters(hf, ambience, out);
};
