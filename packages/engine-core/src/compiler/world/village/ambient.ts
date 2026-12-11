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
import type { AmbientAreaKind, AmbientAreaRule, ResolvedWorldAmbient } from '../ambientDesign';
import {
  WORLD_BIOME_IDS,
  type WorldCompiledPlacement,
  type WorldCompiledSettlement,
  type WorldHeightfield,
  type WorldStructureRef,
} from '../contract';
import type { WorldSunShaft, WorldWeatherPresetSpec } from '../contractWorldEnv';
import { placementWorldPoint } from '../footprint';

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
  savanna: 'orchard_flower',
  tropical_rainforest: 'orchard_flower',
  beach_sand: 'shoreline',
};

const FLOWER_PROPS = new Set(['village_garden', 'flower_trough', 'stone_planter']);

interface Vent {
  readonly at: Vec3;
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
  readonly buildingsBySettlement: ReadonlyMap<string, readonly LitBuilding[]>;
  readonly sunShafts: readonly WorldSunShaft[];
  readonly weatherPresets: readonly WorldWeatherPresetSpec[];
}

const roundPoint = (p: Vec3): Vec3 => [round2(p[0]), round2(p[1]), round2(p[2])];

/** Deterministic 32-bit FNV-1a seed from a canonical emitter key. */
const ambientSeed = (key: string): number => {
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  }
  return h >>> 0;
};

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
  };
};

const openFireVents = (grid: Grid, fires: readonly PlayableLight[]): readonly Vent[] => {
  const [ox, oy, oz] = structureFrameOffset(grid);
  const vents: Vent[] = [];
  for (const { position: at } of fires) {
    const [x, y, z] = [at[0] - ox, at[1] - oy, at[2] - oz].map(Math.floor) as [
      number,
      number,
      number,
    ];
    if (columnTop(grid, x, z) > y) continue;
    if (vents.some((v) => Math.hypot(v.at[0] - at[0], v.at[2] - at[2]) < FIRE_SPACING_M)) continue;
    vents.push({ at: [at[0], at[1] + 0.4, at[2]] });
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
    buildingVents(b).forEach(({ at }, i) => {
      out.push({
        preset,
        shape: 'point',
        position: roundPoint(placementWorldPoint(b.placement, at)),
        rateScale,
        seed: ambientSeed(`smoke_${settlement.name}_${alias}_${i + 1}`),
        stageMask,
        ...(lightRef ? { lightRef } : {}),
      });
    });
  }
};

const collectPropEmitters = (
  settlement: WorldCompiledSettlement,
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
): void => {
  for (const prop of settlement.village?.props ?? []) {
    const rules = ambient.propRules[prop.asset];
    if (!rules) continue;
    for (const rule of rules) {
      const linkLight =
        prop.emitsLight === true && (rule.preset === 'hearth_flame' || rule.preset === 'ember');
      out.push({
        preset: rule.preset,
        shape: 'point',
        position: roundPoint([
          prop.position[0] + rule.offset[0],
          prop.position[1] + rule.offset[1],
          prop.position[2] + rule.offset[2],
        ]),
        rateScale: 1,
        seed: ambientSeed(`prop_${settlement.name}_${prop.id}_${rule.preset}`),
        stageMask: ambient.presets[rule.preset].stageMask,
        ...(linkLight ? { lightRef: `light_${settlement.name}_${prop.id}` } : {}),
      });
    }
  }
};

const addBoundsPoint = (
  map: Map<AmbientPresetId, BoundsDraft>,
  preset: AmbientPresetId,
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

const sampleChunkBiomes = (
  hf: WorldHeightfield,
  cx: number,
  cz: number,
  ruleByKind: ReadonlyMap<AmbientAreaKind, AmbientAreaRule>,
): Map<AmbientPresetId, BoundsDraft> => {
  const drafts = new Map<AmbientPresetId, BoundsDraft>();
  const x0 = cx * hf.chunkSize;
  const z0 = cz * hf.chunkSize;
  const step = hf.chunkSize / SAMPLES_PER_AXIS;
  for (let sz = 0; sz < SAMPLES_PER_AXIS; sz += 1) {
    const wz = z0 + (sz + 0.5) * step;
    const gz = Math.min(hf.gridSize - 1, Math.max(0, Math.floor(wz / hf.cellSize)));
    for (let sx = 0; sx < SAMPLES_PER_AXIS; sx += 1) {
      const wx = x0 + (sx + 0.5) * step;
      const gx = Math.min(hf.gridSize - 1, Math.max(0, Math.floor(wx / hf.cellSize)));
      const idx = gz * hf.gridSize + gx;
      const biome = WORLD_BIOME_IDS[hf.biomes[idx]!] ?? '';
      const areaKind = BIOME_TO_AREA[biome];
      if (!areaKind) continue;
      const h = hf.heights[idx]!;
      if (areaKind === 'meadow' && h <= hf.seaLevel + 1) continue;
      const rule = ruleByKind.get(areaKind);
      if (rule) addBoundsPoint(drafts, rule.preset, wx, h, wz);
    }
  }
  return drafts;
};

const emitChunkBiomeDrafts = (
  cx: number,
  cz: number,
  drafts: ReadonlyMap<AmbientPresetId, BoundsDraft>,
  stageByPreset: ReadonlyMap<AmbientPresetId, number>,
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
      seed: ambientSeed(`area_${cx}_${cz}_${preset}`),
      stageMask: stageByPreset.get(preset)!,
    });
  }
};

const collectBiomeAreaEmitters = (
  hf: WorldHeightfield,
  ruleByKind: ReadonlyMap<AmbientAreaKind, AmbientAreaRule>,
  out: WorldAmbientEmitter[],
): void => {
  const stageByPreset = new Map<AmbientPresetId, number>();
  for (const rule of ruleByKind.values()) stageByPreset.set(rule.preset, rule.stageMask);
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      emitChunkBiomeDrafts(cx, cz, sampleChunkBiomes(hf, cx, cz, ruleByKind), stageByPreset, out);
    }
  }
};

const chunkIndexOf = (hf: WorldHeightfield, x: number, z: number): readonly [number, number] => [
  Math.min(hf.chunksPerAxis - 1, Math.max(0, Math.floor(x / hf.chunkSize))),
  Math.min(hf.chunksPerAxis - 1, Math.max(0, Math.floor(z / hf.chunkSize))),
];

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
    const [cx, cz] = chunkIndexOf(hf, (min[0] + max[0]) * 0.5, (min[2] + max[2]) * 0.5);
    const key = `${cx}_${cz}`;
    const cur = byChunk.get(key);
    if (!cur) {
      byChunk.set(key, {
        minX: min[0],
        minY: min[1],
        minZ: min[2],
        maxX: max[0],
        maxY: max[1],
        maxZ: max[2],
        count: 1,
      });
      return;
    }
    cur.minX = Math.min(cur.minX, min[0]);
    cur.minY = Math.min(cur.minY, min[1]);
    cur.minZ = Math.min(cur.minZ, min[2]);
    cur.maxX = Math.max(cur.maxX, max[0]);
    cur.maxY = Math.max(cur.maxY, max[1]);
    cur.maxZ = Math.max(cur.maxZ, max[2]);
    cur.count += 1;
  };
  for (const shaft of sunShafts) addBox(shaft.roomMin, shaft.roomMax);
  for (const s of settlements) {
    const v = s.village;
    if (!v) continue;
    const [px, pz] = v.plazaCenter;
    const [cx, cz] = chunkIndexOf(hf, px, pz);
    if (byChunk.has(`${cx}_${cz}`)) continue;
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
      seed: ambientSeed(`dust_${key}`),
      stageMask: rule.stageMask,
    });
  }
};

const collectGardenPetalEmitters = (
  hf: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  rule: AmbientAreaRule | undefined,
  existing: readonly WorldAmbientEmitter[],
  out: WorldAmbientEmitter[],
): void => {
  if (!rule) return;
  const covered = new Set<string>();
  for (const e of existing) {
    if (e.preset !== rule.preset || !e.min || !e.max) continue;
    const [cx, cz] = chunkIndexOf(hf, (e.min[0] + e.max[0]) * 0.5, (e.min[2] + e.max[2]) * 0.5);
    covered.add(`${cx}_${cz}`);
  }
  for (const s of settlements) {
    const flowers = (s.village?.props ?? []).filter((p) => FLOWER_PROPS.has(p.asset));
    if (flowers.length === 0) continue;
    const first = flowers[0]!;
    const [cx, cz] = chunkIndexOf(hf, first.position[0], first.position[2]);
    const key = `${cx}_${cz}`;
    if (covered.has(key)) continue;
    covered.add(key);
    let [minX, minY, minZ] = first.position;
    let [maxX, maxY, maxZ] = first.position;
    for (const p of flowers) {
      minX = Math.min(minX, p.position[0]);
      minY = Math.min(minY, p.position[1]);
      minZ = Math.min(minZ, p.position[2]);
      maxX = Math.max(maxX, p.position[0]);
      maxY = Math.max(maxY, p.position[1]);
      maxZ = Math.max(maxZ, p.position[2]);
    }
    out.push({
      preset: rule.preset,
      shape: 'box',
      min: [Math.round(minX - 2), Math.round(minY), Math.round(minZ - 2)],
      max: [Math.round(maxX + 2), Math.round(maxY + 6), Math.round(maxZ + 2)],
      rateScale: 1,
      seed: ambientSeed(`petal_${s.name}_${key}`),
      stageMask: rule.stageMask,
    });
  }
};

const collectWeatherEmitters = (
  hf: WorldHeightfield,
  weatherPresets: readonly WorldWeatherPresetSpec[],
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
): void => {
  const seen = new Set<AmbientPresetId>();
  for (const w of weatherPresets) {
    if (w.precipIntensity <= 0) continue;
    const preset = ambient.weatherRules[w.preset];
    if (!preset || seen.has(preset)) continue;
    seen.add(preset);
    out.push({
      preset,
      shape: 'box',
      min: [0, Math.round(hf.seaLevel), 0],
      max: [Math.round(hf.size), Math.round(hf.heightMax + 24), Math.round(hf.size)],
      rateScale: round2(w.precipIntensity),
      seed: ambientSeed(`weather_${w.preset}_${preset}`),
      stageMask: ambient.presets[preset].stageMask,
    });
  }
};

const emitterAnchor = (e: WorldAmbientEmitter): Vec3 =>
  e.position ?? [
    ((e.min?.[0] ?? 0) + (e.max?.[0] ?? 0)) * 0.5,
    ((e.min?.[1] ?? 0) + (e.max?.[1] ?? 0)) * 0.5,
    ((e.min?.[2] ?? 0) + (e.max?.[2] ?? 0)) * 0.5,
  ];

const compareEmitters = (a: WorldAmbientEmitter, b: WorldAmbientEmitter): number => {
  const pa = a.shape === 'point' ? 0 : 1;
  const pb = b.shape === 'point' ? 0 : 1;
  if (pa !== pb) return pa - pb;
  const byPreset = compareText(a.preset, b.preset);
  if (byPreset !== 0) return byPreset;
  const byShape = compareText(a.shape, b.shape);
  if (byShape !== 0) return byShape;
  const [ax, ay, az] = emitterAnchor(a);
  const [bx, by, bz] = emitterAnchor(b);
  return ax - bx || az - bz || ay - by || a.seed - b.seed;
};

const capPerChunk = (
  hf: WorldHeightfield,
  sorted: readonly WorldAmbientEmitter[],
): readonly WorldAmbientEmitter[] => {
  const counts = new Map<string, number>();
  const kept: WorldAmbientEmitter[] = [];
  for (const e of sorted) {
    const [x, , z] = emitterAnchor(e);
    const [cx, cz] = chunkIndexOf(hf, x, z);
    const key = `${cx}_${cz}`;
    const count = counts.get(key) ?? 0;
    if (count >= WORLD_AMBIENT_TUNING.maxEmittersPerChunk) continue;
    counts.set(key, count + 1);
    kept.push(e);
  }
  return kept;
};

/**
 * Single compiler collector for world ambient emitters: applies prop, chimney-structure,
 * coarse biome/sun-shaft area, and weather rules from `std/core/vfx/ambient`, sorts
 * deterministically, and enforces `WORLD_AMBIENT_TUNING.maxEmittersPerChunk`.
 */
export const collectAmbientEmitters = (
  ctx: AmbientCollectContext,
): readonly WorldAmbientEmitter[] => {
  const { ambient, heightfield, settlements, buildingsBySettlement, sunShafts, weatherPresets } =
    ctx;
  const out: WorldAmbientEmitter[] = [];
  for (const s of settlements) {
    collectChimneyEmitters(s, buildingsBySettlement.get(s.name) ?? [], ambient, out);
    collectPropEmitters(s, ambient, out);
  }
  const ruleByKind = new Map<AmbientAreaKind, AmbientAreaRule>(
    ambient.areaRules.map((r) => [r.kind, r]),
  );
  collectBiomeAreaEmitters(heightfield, ruleByKind, out);
  collectSunDustEmitters(heightfield, settlements, sunShafts, ruleByKind.get('sunlit_shaft'), out);
  collectGardenPetalEmitters(heightfield, settlements, ruleByKind.get('orchard_flower'), out, out);
  collectWeatherEmitters(heightfield, weatherPresets, ambient, out);
  out.sort(compareEmitters);
  return capPerChunk(heightfield, out);
};
