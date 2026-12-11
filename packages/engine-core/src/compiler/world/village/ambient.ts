import { compareText, round2 } from '@ashfox/internal-contracts';
import {
  WORLD_AMBIENT_TUNING,
  type AmbientPresetId,
} from '../../../../../../library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../../../library/sdk/spec/worldManifest';
import type { Vec3 } from '../../../model/identity';
import type { IntVec3 } from '../../../project/structure/contract';
import type { PlayableLight } from '../../structure/contract';
import { voxelAt } from '../../structure/gridQuery';
import { structureFrameOffset } from '../../structure/meta/frame';
import type {
  AmbientAreaKind,
  AmbientAreaRule,
  AmbientVolumePreset,
  ResolvedWorldAmbient,
} from '../ambientDesign';
import {
  WORLD_BIOME_IDS,
  type WorldCompiledPlacement,
  type WorldCompiledPoi,
  type WorldScatterInstance,
  type WorldCompiledSettlement,
  type WorldHeightfield,
  type WorldStructureRef,
} from '../contract';
import type { WorldSunShaft, WorldWeatherPresetSpec } from '../contractWorldEnv';
import { placementWorldPoint } from '../footprint';
import { worldChunkIndex, worldChunkOrigin, worldGridIndex } from '../walkability';
import { propSpecOf, isWorldPropAsset } from './propCatalog';
import { resolveTreeAsset } from '../treeCatalog';

/** A compiled building standing in a settlement, with the lights its rooms really hold. */
export interface LitBuilding {
  readonly placement: WorldCompiledPlacement;
  readonly grid: NonNullable<WorldStructureRef['grid']>;
  readonly lights: readonly PlayableLight[];
}

type Grid = NonNullable<WorldStructureRef['grid']>;
const FIRE_SPACING_M = 2;
const FLUE_CLEARANCE_M = 0.2;
const SAMPLES_PER_AXIS = 8;
const MIN_BIOME_SAMPLES = 6;
const MIN_SHORE_SAMPLES = 4;
const AREA_HEIGHT_M: Readonly<Record<AmbientPresetId, number>> = {
  hearth_flame: 1,
  ember: 1,
  chimney_smoke: 2,
  firefly: 4,
  sun_dust: 5,
  leaf_fall: 8,
  petal_fall: 6,
  fountain_mist: 2,
  shore_mist: 3,
  splash: 1,
  rain: 24,
  snow: 24,
};

const BIOME_TO_AREA: Readonly<Record<string, AmbientAreaKind>> = {
  temperate_grass: 'meadow',
  riverbed: 'riverbank',
  temperate_forest: 'deciduous_forest',
  beach_sand: 'shoreline',
};

const FLOWERING_ASSETS = new Set([
  'village_garden',
  'flower_trough',
  'stone_planter',
  'orchard_tree',
  'blossom_maple',
]);

interface Vent {
  readonly at: Vec3;
  readonly radius: number;
}
interface BoundsDraft {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  count: number;
}
interface AmbientCollectContext {
  readonly ambient: ResolvedWorldAmbient;
  readonly heightfield: WorldHeightfield;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly pois: readonly WorldCompiledPoi[];
  readonly scatters: readonly WorldScatterInstance[];
  readonly buildingsBySettlement: ReadonlyMap<string, readonly LitBuilding[]>;
  readonly sunShafts: readonly WorldSunShaft[];
  readonly weatherPresets: readonly WorldWeatherPresetSpec[];
}
const roundPoint = (p: Vec3): Vec3 => [round2(p[0]), round2(p[1]), round2(p[2])];
const columnTop = (grid: Grid, x: number, z: number): number => {
  let y = grid.size[1] - 1;
  while (y >= 0 && voxelAt(grid, x, y, z) < 1) y -= 1;
  return y;
};
const chimneyVent = (grid: Grid, [tx, ty, tz]: IntVec3): Vent => {
  const inStack = (x: number, z: number): boolean => voxelAt(grid, x, ty, z) > 0;
  const span = (dx: number, dz: number): number => {
    let n = 0;
    while (n < 3 && inStack(tx + dx * (n + 1), tz + dz * (n + 1))) n += 1;
    return n;
  };
  const [west, east, north, south] = [span(-1, 0), span(1, 0), span(0, -1), span(0, 1)];
  let top = ty;
  for (let x = tx - west; x <= tx + east; x += 1) {
    for (let z = tz - north; z <= tz + south; z += 1) top = Math.max(top, columnTop(grid, x, z));
  }
  const [ox, oy, oz] = structureFrameOffset(grid);
  return {
    at: [
      tx + (east - west + 1) * 0.5 + ox,
      top + 1 + FLUE_CLEARANCE_M + oy,
      tz + (south - north + 1) * 0.5 + oz,
    ],
    radius: Math.min(west + east + 1, north + south + 1) * 0.35,
  };
};
const openFireVents = (grid: Grid, fires: readonly PlayableLight[]): readonly Vent[] => {
  const [ox, oy, oz] = structureFrameOffset(grid);
  const vents: Vent[] = [];
  for (const { position: at } of fires) {
    const [x, y, z] = [Math.floor(at[0] - ox), Math.floor(at[1] - oy), Math.floor(at[2] - oz)];
    if (columnTop(grid, x, z) > y) continue;
    if (vents.some((v) => Math.hypot(v.at[0] - at[0], v.at[2] - at[2]) < FIRE_SPACING_M)) continue;
    vents.push({ at: [at[0], at[1] + 0.4, at[2]], radius: 0.35 });
  }
  return vents;
};
const buildingVents = ({ grid, lights }: LitBuilding): readonly Vent[] => {
  const fires = lights.filter((l) => l.kind === 'hearth');
  if (fires.length === 0) return [];
  return grid.chimneyTops?.map((top) => chimneyVent(grid, top)) ?? openFireVents(grid, fires);
};
const collectChimneyEmitters = (
  settlement: WorldCompiledSettlement,
  buildings: readonly LitBuilding[],
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
): void => {
  const preset = ambient.structureChimneyPreset;
  const stageMask = ambient.presets[preset].stageMask;
  for (const b of buildings) {
    const { alias, role } = b.placement;
    const rateScale = role === 'forge' ? 1.35 : 1;
    const hearthLight = b.lights.find((l) => l.kind === 'hearth');
    const lightRef = hearthLight ? `${settlement.name}/${alias}/${hearthLight.id}` : undefined;
    buildingVents(b).forEach(({ at, radius }, i) => {
      const point = {
        shape: 'point' as const,
        position: roundPoint(placementWorldPoint(b.placement, at)),
        rateScale,
        seed: `smoke_${settlement.name}_${alias}_${i + 1}`,
        stageMask,
        ...(lightRef ? { lightRef } : {}),
      };
      out.push(
        preset === 'chimney_smoke'
          ? { ...point, preset, radius: round2(radius) }
          : { ...point, preset },
      );
    });
  }
};

type PropPose = Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'> & {
  readonly stretchX?: number;
};
const collectPropEmitters = (
  prop: PropPose,
  key: string,
  lightRef: string | undefined,
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
  allowSmoke = false,
): void => {
  for (const { preset, offset } of ambient.propRules[prop.asset] ?? []) {
    if (!allowSmoke && preset === 'chimney_smoke') continue;
    const [x, y, z] = offset;
    const point = {
      shape: 'point' as const,
      position: roundPoint(
        placementWorldPoint(prop, [
          x * prop.scale * (prop.stretchX ?? 1),
          y * prop.scale,
          z * prop.scale,
        ]),
      ),
      rateScale: 1,
      seed: preset === 'chimney_smoke' ? `smoke_${key}` : `prop_${key}_${preset}`,
      stageMask: ambient.presets[preset].stageMask,
      ...(lightRef && (preset === 'hearth_flame' || preset === 'ember') ? { lightRef } : {}),
    };
    out.push(
      preset === 'chimney_smoke' ? { ...point, preset, radius: 0.35 } : { ...point, preset },
    );
  }
};
const addBoundsPoint = <K>(
  map: Map<K, BoundsDraft>,
  preset: K,
  x: number,
  y: number,
  z: number,
): void => {
  const cur = map.get(preset);
  if (!cur) {
    map.set(preset, { minX: x, minY: y, minZ: z, maxX: x, maxY: y, maxZ: z, count: 1 });
    return;
  }
  cur.minX = Math.min(cur.minX, x);
  cur.minY = Math.min(cur.minY, y);
  cur.minZ = Math.min(cur.minZ, z);
  cur.maxX = Math.max(cur.maxX, x);
  cur.maxY = Math.max(cur.maxY, y);
  cur.maxZ = Math.max(cur.maxZ, z);
  cur.count += 1;
};
type BiomeSample = readonly [coordinate: number, gridIndex: number];

const sampleChunkBiomes = (
  hf: WorldHeightfield,
  xs: readonly BiomeSample[],
  zs: readonly BiomeSample[],
  rules: readonly (AmbientAreaRule | undefined)[],
): Map<AmbientVolumePreset, BoundsDraft> => {
  const drafts = new Map<AmbientVolumePreset, BoundsDraft>();
  for (const [wz, gz] of zs) {
    const row = gz * hf.gridSize;
    for (const [wx, gx] of xs) {
      const idx = row + gx;
      const rule = rules[hf.biomes[idx]!];
      if (!rule) continue;
      const h = hf.heights[idx]!;
      if (rule.kind === 'meadow' && h <= hf.seaLevel + 1) continue;
      addBoundsPoint(drafts, rule.preset, wx, h, wz);
    }
  }
  return drafts;
};
const emitChunkBiomeDrafts = (
  cx: number,
  cz: number,
  drafts: ReadonlyMap<AmbientVolumePreset, BoundsDraft>,
  stageByPreset: ReadonlyMap<AmbientVolumePreset, number>,
  out: WorldAmbientEmitter[],
): void => {
  for (const [preset, b] of drafts) {
    const minSamples = preset === 'shore_mist' ? MIN_SHORE_SAMPLES : MIN_BIOME_SAMPLES;
    if (b.count < minSamples) continue;
    const lift = AREA_HEIGHT_M[preset];
    out.push({
      preset,
      shape: preset === 'shore_mist' ? 'surface' : 'box',
      min: [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
      max: [Math.round(b.maxX), Math.round(b.maxY + lift), Math.round(b.maxZ)],
      rateScale: 1,
      seed: `area_${cx}_${cz}_${preset}`,
      stageMask: stageByPreset.get(preset)!,
    });
  }
};
const collectBiomeAreaEmitters = (
  hf: WorldHeightfield,
  ruleByKind: ReadonlyMap<AmbientAreaKind, AmbientAreaRule>,
  out: WorldAmbientEmitter[],
): void => {
  const stageByPreset = new Map<AmbientVolumePreset, number>();
  for (const rule of ruleByKind.values()) stageByPreset.set(rule.preset, rule.stageMask);
  const rules = WORLD_BIOME_IDS.map((id) => {
    const kind = BIOME_TO_AREA[id];
    return kind ? ruleByKind.get(kind) : undefined;
  });
  const origin = worldChunkOrigin(hf, 0);
  const step = hf.chunkSize / SAMPLES_PER_AXIS;
  const samples = Array.from({ length: hf.chunksPerAxis }, (_, chunk) =>
    Array.from({ length: SAMPLES_PER_AXIS }, (_, i): BiomeSample => {
      const coord = worldChunkOrigin(hf, chunk) + (i + 0.5) * step;
      return [coord, worldGridIndex(hf, coord, origin)];
    }),
  );
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      emitChunkBiomeDrafts(
        cx,
        cz,
        sampleChunkBiomes(hf, samples[cx]!, samples[cz]!, rules),
        stageByPreset,
        out,
      );
    }
  }
};
const chunkKey = (hf: WorldHeightfield, x: number, z: number): string =>
  `${worldChunkIndex(hf, x)}_${worldChunkIndex(hf, z)}`;

const collectSunDustEmitters = (
  hf: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  sunShafts: readonly WorldSunShaft[],
  rule: AmbientAreaRule | undefined,
  out: WorldAmbientEmitter[],
): void => {
  if (!rule) return;
  const byChunk = new Map<string, BoundsDraft>();
  const addBox = (min: Vec3, max: Vec3): void => {
    const key = chunkKey(hf, (min[0] + max[0]) * 0.5, (min[2] + max[2]) * 0.5);
    addBoundsPoint(byChunk, key, ...min);
    addBoundsPoint(byChunk, key, ...max);
  };
  for (const shaft of sunShafts) addBox(shaft.roomMin, shaft.roomMax);
  for (const s of settlements) {
    const v = s.village;
    if (!v) continue;
    const [px, pz] = v.plazaCenter;
    if (byChunk.has(chunkKey(hf, px, pz))) continue;
    const r = Math.max(4, Math.min(12, v.plazaRadius));
    addBox([px - r, v.plazaElevation, pz - r], [px + r, v.plazaElevation + 5, pz + r]);
  }
  for (const [key, b] of byChunk) {
    out.push({
      preset: rule.preset,
      shape: 'box',
      min: [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
      max: [Math.round(b.maxX), Math.round(b.maxY), Math.round(b.maxZ)],
      rateScale: 1,
      seed: `dust_${key}`,
      stageMask: rule.stageMask,
    });
  }
};
const emitFlowerRegions = (
  hf: WorldHeightfield,
  flowers: ReadonlyMap<string, BoundsDraft>,
  rule: AmbientAreaRule,
  out: WorldAmbientEmitter[],
): void => {
  for (const [key, b] of flowers) {
    const cx = worldChunkIndex(hf, b.minX);
    const cz = worldChunkIndex(hf, b.minZ);
    const x0 = worldChunkOrigin(hf, cx);
    const z0 = worldChunkOrigin(hf, cz);
    out.push({
      preset: rule.preset,
      shape: 'box',
      min: [
        Math.max(x0, Math.floor(b.minX - 2)),
        Math.floor(b.minY),
        Math.max(z0, Math.floor(b.minZ - 2)),
      ],
      max: [
        Math.min(x0 + hf.chunkSize, Math.ceil(b.maxX + 2)),
        Math.ceil(b.maxY + 6),
        Math.min(z0 + hf.chunkSize, Math.ceil(b.maxZ + 2)),
      ],
      rateScale: 1,
      seed: `petal_${key}`,
      stageMask: rule.stageMask,
    });
  }
};
const collectSettlementEffects = (
  ctx: AmbientCollectContext,
  attach: (prop: PropPose, key: string, lightRef?: string, allowSmoke?: boolean) => void,
  out: WorldAmbientEmitter[],
): void => {
  const { ambient } = ctx;
  for (const s of ctx.settlements) {
    collectChimneyEmitters(s, ctx.buildingsBySettlement.get(s.name) ?? [], ambient, out);
    for (const prop of s.village?.props ?? [])
      attach(
        prop,
        `${s.name}_${prop.id}`,
        prop.emitsLight ? `light_${s.name}_${prop.id}` : undefined,
        true,
      );
  }
};
const collectPlacedEffects = (
  ctx: AmbientCollectContext,
  rule: AmbientAreaRule | undefined,
  out: WorldAmbientEmitter[],
): void => {
  const { ambient, heightfield: hf } = ctx;
  const flowers = new Map<string, BoundsDraft>();
  const flower = (prop: Pick<PropPose, 'asset' | 'position'>): void => {
    const asset = prop.asset.includes('/')
      ? (resolveTreeAsset(prop.asset) ?? prop.asset)
      : prop.asset;
    if (!FLOWERING_ASSETS.has(asset)) return;
    addBoundsPoint(flowers, chunkKey(hf, prop.position[0], prop.position[2]), ...prop.position);
  };
  const attach = (prop: PropPose, key: string, lightRef?: string, allowSmoke = false): void => {
    collectPropEmitters(prop, key, lightRef, ambient, out, allowSmoke);
    flower(prop);
  };
  collectSettlementEffects(ctx, attach, out);
  for (const poi of ctx.pois) {
    const lit = isWorldPropAsset(poi.asset) && propSpecOf(poi.asset).emitsLight;
    attach(poi, `poi_${poi.name}`, lit ? `light_poi_${poi.name}` : undefined);
  }
  ctx.scatters.forEach((prop, i) => {
    flower(prop);
    if (!ambient.propRules[prop.asset]) return;
    collectPropEmitters(
      { ...prop, facingDeg: (prop.rotationY * 180) / Math.PI },
      `scatter_${prop.scatterName}_${i}`,
      undefined,
      ambient,
      out,
    );
  });
  if (rule) emitFlowerRegions(hf, flowers, rule, out);
};
const collectWeatherEmitters = (
  hf: WorldHeightfield,
  weatherPresets: readonly WorldWeatherPresetSpec[],
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
): void => {
  const seen = new Set<AmbientPresetId>();
  const low = worldChunkOrigin(hf, 0);
  const high = worldChunkOrigin(hf, hf.chunksPerAxis);
  for (const w of weatherPresets) {
    if (w.precipIntensity <= 0) continue;
    const preset = ambient.weatherRules[w.preset];
    if (!preset || seen.has(preset)) continue;
    seen.add(preset);
    out.push({
      preset,
      shape: 'box',
      min: [low, Math.round(hf.seaLevel), low],
      max: [high, Math.round(hf.heightMax + 24), high],
      rateScale: round2(w.precipIntensity),
      seed: `weather_${w.preset}_${preset}`,
      stageMask: ambient.presets[preset].stageMask,
    });
  }
};
const emitterAnchor = (e: WorldAmbientEmitter): Vec3 =>
  e.shape === 'point'
    ? e.position
    : [(e.min[0] + e.max[0]) * 0.5, (e.min[1] + e.max[1]) * 0.5, (e.min[2] + e.max[2]) * 0.5];

const compareEmitters = (a: WorldAmbientEmitter, b: WorldAmbientEmitter): number => {
  // Stable sort retains the original transparent plume draw order.
  const priority = (e: WorldAmbientEmitter) =>
    e.preset === 'chimney_smoke' ? 0 : e.shape === 'point' ? 1 : 2;
  const pa = priority(a);
  const pb = priority(b);
  if (pa !== pb || pa === 0) return pa - pb;
  const byPreset = compareText(a.preset, b.preset);
  if (byPreset !== 0) return byPreset;
  const [ax, ay, az] = emitterAnchor(a);
  const [bx, by, bz] = emitterAnchor(b);
  return ax - bx || az - bz || ay - by || compareText(a.seed, b.seed);
};
const capPerChunk = (
  hf: WorldHeightfield,
  sorted: readonly WorldAmbientEmitter[],
): readonly WorldAmbientEmitter[] => {
  const counts = new Map<string, number>();
  const kept: WorldAmbientEmitter[] = [];
  for (const e of sorted) {
    const [x, , z] = emitterAnchor(e);
    const key = chunkKey(hf, x, z);
    const count = counts.get(key) ?? 0;
    if (count >= WORLD_AMBIENT_TUNING.maxEmittersPerChunk) continue;
    counts.set(key, count + 1);
    kept.push(e);
  }
  return kept;
};

/** Collects deterministic, chunk-capped point and coarse area emitters from the resolved rules. */
export const collectAmbientEmitters = (
  ctx: AmbientCollectContext,
): readonly WorldAmbientEmitter[] => {
  const { ambient, heightfield, settlements, sunShafts, weatherPresets } = ctx;
  const out: WorldAmbientEmitter[] = [];
  const ruleByKind = new Map<AmbientAreaKind, AmbientAreaRule>(
    ambient.areaRules.map((r) => [r.kind, r]),
  );
  collectBiomeAreaEmitters(heightfield, ruleByKind, out);
  collectSunDustEmitters(heightfield, settlements, sunShafts, ruleByKind.get('sunlit_shaft'), out);
  collectPlacedEffects(ctx, ruleByKind.get('orchard_flower'), out);
  collectWeatherEmitters(heightfield, weatherPresets, ambient, out);
  out.sort(compareEmitters);
  return capPerChunk(heightfield, out);
};
