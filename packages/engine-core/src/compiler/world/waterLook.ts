import { standardSpecifier } from '../../project/stdlib/defaults';
import { compareText } from '@ashfox/internal-contracts';
import {
  WATER_BODY_KINDS,
  WORLD_WATER_DEFAULT_SETTINGS,
  type WaterBodyKind,
  type WaterFoamStyle,
  type WaterPresetId,
} from '../../../../../packages/library/sdk/spec/water';
import type { ResolvedWater } from '../../../../../packages/library/sdk/spec/worldManifest';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import {
  createRecordScope,
  type RecordEntry,
  type RecordScope,
} from '../../project/stdlib/records';
import { presetLabel } from '../presetDesignName';
import type { SourceSpan } from '../../project/source/contract';
import { virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import {
  WORLD_BIOME_IDS,
  WORLD_CLIMATES,
  type WorldBiomeId,
  type WorldClimate,
  type WorldSourceUnit,
  type WorldWaterOverrideSpec,
} from '../../project/world/contract';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import type {
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldLake,
  WorldRiver,
  WorldWaterfall,
} from './contract';

type WaterSetting = 'settlement' | 'wild' | 'any';
type WaterBiomeMatch = WorldBiomeId | WorldClimate | 'any';

interface WaterPresetFields {
  readonly preset: WaterPresetId;
  readonly extinctionPerMeter: readonly [number, number, number];
  readonly shoreExtinctionPerMeter: readonly [number, number, number];
  readonly scatterAlbedo: readonly [number, number, number];
  readonly fresnelF0: number;
  readonly fresnelMax: number;
  readonly minSurfaceAlpha: number;
  readonly ggxRoughness: number;
  readonly toksvigDistMeters: number;
  readonly toksvigRoughnessGain: number;
  readonly refractionStrength: number;
  readonly causticStrength: number;
  readonly foamStyle: WaterFoamStyle;
  readonly foamStrength: number;
  readonly foamBandWidthM: number;
  readonly foamPersistenceS: number;
  readonly waveScale: number;
  readonly choppiness: number;
  readonly flowSpeedScale: number;
  readonly clarity: number;
}

export interface ResolvedWorldWaterLibrary {
  readonly select: (id: string, file: string) => WaterPresetFields;
  readonly presets: Readonly<Record<WaterPresetId, WaterPresetFields>>;
  readonly rules: ReadonlyMap<string, WaterPresetId>;
}

interface WaterResolveEnv {
  readonly heightfield: WorldHeightfield;
  readonly rivers: readonly WorldRiver[];
  readonly lakes: readonly WorldLake[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly settlements: readonly WorldCompiledSettlement[];
}

const ZERO_POS = { offset: 0, line: 1, column: 1 } as const;
const ZERO_SPAN: SourceSpan = { start: ZERO_POS, end: ZERO_POS };
const VALID_SETTINGS = new Set<string>(['settlement', 'wild', 'any']);
const VALID_BIOME_MATCHES = new Set<string>(['any', ...WORLD_BIOME_IDS, ...WORLD_CLIMATES]);

const isBodyKind = (v: string): v is WaterBodyKind =>
  (WATER_BODY_KINDS as readonly string[]).includes(v);

const readStr = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  file: string,
  design: string,
): string => {
  const expr = fields.get(key);
  if (!expr || expr.kind !== 'string') {
    return failWorld(
      file,
      expr?.span ?? ZERO_SPAN,
      `${design}.${key} string`,
      expr?.kind ?? 'missing',
    );
  }
  return expr.value;
};

const projectWater = ({ id: design, value: v }: RecordEntry<'water_preset'>): WaterPresetFields => {
  const id = presetLabel(design);
  const extinctionPerMeter = Object.freeze([
    v.extinction_r,
    v.extinction_g,
    v.extinction_b,
  ] as const);
  const { shore_extinction_r: r, shore_extinction_g: g, shore_extinction_b: b } = v;
  let shoreExtinctionPerMeter = extinctionPerMeter;
  if (r !== undefined || g !== undefined || b !== undefined) {
    if (r === undefined || g === undefined || b === undefined)
      throw new Error('Incomplete shore extinction for ' + design);
    shoreExtinctionPerMeter = Object.freeze([r, g, b] as const);
  }
  return Object.freeze({
    preset: id,
    extinctionPerMeter,
    shoreExtinctionPerMeter,
    scatterAlbedo: Object.freeze([v.scatter_r, v.scatter_g, v.scatter_b] as const),
    fresnelF0: v.fresnel_f0,
    fresnelMax: v.fresnel_max,
    minSurfaceAlpha: v.min_surface_alpha,
    ggxRoughness: v.ggx_roughness,
    toksvigDistMeters: v.toksvig_dist_m,
    toksvigRoughnessGain: v.toksvig_roughness_gain,
    refractionStrength: v.refraction_strength,
    causticStrength: v.caustic_strength,
    foamStyle: v.foam_style,
    foamStrength: v.foam_strength,
    foamBandWidthM: v.foam_band_width_m,
    foamPersistenceS: v.foam_persistence_s,
    waveScale: v.wave_scale,
    choppiness: v.choppiness,
    flowSpeedScale: v.flow_speed_scale,
    clarity: v.clarity,
  });
};

const parseDerivationRules = (
  presets: ResolvedWorldWaterLibrary['presets'],
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): ReadonlyMap<string, WaterPresetId> => {
  const rules = new Map<string, WaterPresetId>();
  for (const [key, expr] of fields) {
    const parts = key.split('__');
    const [kind, bio, setting] = parts;
    if (
      parts.length !== 3 ||
      !kind ||
      !isBodyKind(kind) ||
      !bio ||
      !VALID_BIOME_MATCHES.has(bio) ||
      !setting ||
      !VALID_SETTINGS.has(setting)
    ) {
      failWorld(file, expr.span, 'DerivationRules key <kind>__<biome|climate|any>__<setting>', key);
    }
    const preset = readStr(fields, key, file, 'DerivationRules');
    if (!Object.hasOwn(presets, preset)) {
      failWorld(file, expr.span, `DerivationRules.${key} water preset`, preset);
    }
    rules.set(key, preset as WaterPresetId);
  }
  return rules;
};

const parseWaterModule = (scope: RecordScope, modulePath: string): ResolvedWorldWaterLibrary => {
  const entries = scope.records;
  const presets = Object.create(null) as Record<string, WaterPresetFields>;
  for (const entry of entries.all('water_preset')) {
    const row = projectWater(entry);
    presets[row.preset] = row;
  }
  const rules = scope.module(modulePath)?.designs.get('DerivationRules');
  if (!rules) return failWorld(modulePath, ZERO_SPAN, 'exported water derivation rules', 'missing');
  return Object.freeze({
    select(id: string, file: string) {
      if (Object.hasOwn(presets, id)) return presets[id]!;
      if (id.indexOf('.') < 0)
        return failWorld(file, ZERO_SPAN, 'water preset', id, Object.keys(presets));
      const record = entries.get('water_preset', { file, id });
      return presets[presetLabel(record.id)]!;
    },
    presets: Object.freeze(presets),
    rules: parseDerivationRules(presets, rules, modulePath),
  });
};

const WATER_LIB_CACHE = new Map<string, ResolvedWorldWaterLibrary>();
const MAX_WATER_CACHE_ENTRIES = 4;

/** Resolves the implicit `std/core/water/presets` module into presets + derivation rules. */
export const resolveWorldWaterModule = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
): { readonly water: ResolvedWorldWaterLibrary; readonly modulePath: string } => {
  const specifier = standardSpecifier(readSource, 'water');
  const modulePath = virtualLibraryLogicalPath(specifier);
  const source = readSource(modulePath);
  if (source === undefined) {
    return failWorldImport(entryPath, ZERO_SPAN, 'workspace water module', specifier);
  }
  if (workspace?.module(modulePath))
    return { water: parseWaterModule(workspace, modulePath), modulePath };
  const key = `${modulePath}\0${source}`;
  const cached = WATER_LIB_CACHE.get(key);
  if (cached) return { water: cached, modulePath };
  const water = parseWaterModule(
    createRecordScope([modulePath], () => source),
    modulePath,
  );
  if (WATER_LIB_CACHE.size >= MAX_WATER_CACHE_ENTRIES) WATER_LIB_CACHE.clear();
  WATER_LIB_CACHE.set(key, water);
  return { water, modulePath };
};

const round4 = (v: number): number => Math.round(v * 10000) / 10000;

const sampleGridEnv = (
  hf: WorldHeightfield,
  x: number,
  z: number,
): { readonly biome: WorldBiomeId; readonly climate: WorldClimate } => {
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((x + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((z + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  let biome: WorldBiomeId = WORLD_BIOME_IDS[hf.biomes[idx] ?? 2] ?? 'temperate_grass';
  if (biome === 'riverbed') {
    for (const [dx, dz] of [
      [2, 0],
      [-2, 0],
      [0, 2],
      [0, -2],
    ] as const) {
      const nx = Math.max(0, Math.min(hf.gridSize - 1, gx + dx));
      const nz = Math.max(0, Math.min(hf.gridSize - 1, gz + dz));
      const candidate = WORLD_BIOME_IDS[hf.biomes[nz * hf.gridSize + nx] ?? 2];
      if (candidate && candidate !== 'riverbed') {
        biome = candidate;
        break;
      }
    }
  }
  const climate = WORLD_CLIMATES[hf.climates[idx] ?? 1] ?? 'temperate';
  return { biome, climate };
};

const nearSettlement = (settlements: readonly WorldCompiledSettlement[], x: number, z: number) =>
  settlements.some((s) => Math.hypot(x - s.at[0], z - s.at[1]) <= s.radius + 8);

const lookupRulePreset = (
  rules: ReadonlyMap<string, WaterPresetId>,
  kind: WaterBodyKind,
  biome: WorldBiomeId,
  climate: WorldClimate,
  setting: WaterSetting,
): WaterPresetId => {
  const keys: readonly [WaterBiomeMatch, WaterSetting][] = [
    [biome, setting],
    [biome, 'any'],
    [climate, setting],
    [climate, 'any'],
    ['any', setting],
    ['any', 'any'],
  ];
  for (const [b, s] of keys) {
    const hit = rules.get(`${kind}__${b}__${s}`);
    if (hit) return hit;
  }
  throw new Error('Missing water derivation rule for ' + kind);
};

const scaleExtinction = (
  extinction: WaterPresetFields['extinctionPerMeter'],
  baseClarity: number,
  clarity: number | undefined,
): WaterPresetFields['extinctionPerMeter'] => {
  if (clarity === undefined || clarity === baseClarity) return extinction;
  const scale = (1.15 - clarity) / (1.15 - baseClarity);
  return [
    round4(extinction[0] * scale),
    round4(extinction[1] * scale),
    round4(extinction[2] * scale),
  ];
};

const overrideOptical = (
  src: WaterPresetFields,
  ov: WorldWaterOverrideSpec,
): WaterPresetFields => ({
  ...src,
  extinctionPerMeter: scaleExtinction(src.extinctionPerMeter, src.clarity, ov.clarity),
  shoreExtinctionPerMeter: scaleExtinction(src.shoreExtinctionPerMeter, src.clarity, ov.clarity),
  clarity: ov.clarity ?? src.clarity,
  refractionStrength: ov.refractionStrength ?? src.refractionStrength,
  causticStrength: ov.causticStrength ?? src.causticStrength,
  ggxRoughness: ov.ggxRoughness ?? src.ggxRoughness,
  minSurfaceAlpha: ov.minSurfaceAlpha ?? src.minSurfaceAlpha,
});

const overrideSurface = (
  src: WaterPresetFields,
  ov: WorldWaterOverrideSpec,
): WaterPresetFields => ({
  ...src,
  foamStyle: ov.foamStyle ?? src.foamStyle,
  foamStrength: ov.foamStrength ?? src.foamStrength,
  foamBandWidthM: ov.foamBandWidthM ?? src.foamBandWidthM,
  foamPersistenceS: ov.foamPersistenceS ?? src.foamPersistenceS,
  waveScale: ov.waveScale ?? src.waveScale,
  choppiness: ov.choppiness ?? src.choppiness,
  flowSpeedScale: ov.flowSpeedScale ?? src.flowSpeedScale,
});

const bindWaterOverride = (
  lib: ResolvedWorldWaterLibrary,
  file: string,
  ov: WorldWaterOverrideSpec,
) => {
  const preset = ov.preset ? lib.select(ov.preset, file) : undefined;
  return (base: WaterPresetFields) => overrideSurface(overrideOptical(preset ?? base, ov), ov);
};

interface WaterBodyCandidate {
  readonly id: string;
  readonly kind: WaterBodyKind;
  readonly biome: WorldBiomeId;
  readonly climate: WorldClimate;
  readonly setting: WaterSetting;
}

const collectOceanCandidate = (
  source: WorldSourceUnit,
  env: WaterResolveEnv,
): WaterBodyCandidate | null => {
  const { heightfield: hf, settlements } = env;
  let hasOceanCell = source.terrain.edge === 'ocean';
  if (!hasOceanCell) {
    for (let i = 0; i < hf.heights.length; i += 1) {
      if (hf.heights[i]! < hf.seaLevel - 0.05 && hf.waterLevel[i]! >= hf.seaLevel - 0.05) {
        hasOceanCell = true;
        break;
      }
    }
  }
  if (!hasOceanCell) return null;
  const climate = source.regions[0]?.climate ?? 'temperate';
  const coastalSettle = settlements.some((s) => s.padElevation <= hf.seaLevel + 6);
  return {
    id: 'sea',
    kind: 'ocean',
    biome: coastalSettle ? 'beach_sand' : 'ocean_floor',
    climate,
    setting: coastalSettle ? 'settlement' : 'wild',
  };
};

const settingAt = (env: WaterResolveEnv, x: number, z: number): WaterSetting =>
  nearSettlement(env.settlements, x, z) ? 'settlement' : 'wild';

const collectRiverCandidates = (env: WaterResolveEnv): WaterBodyCandidate[] =>
  env.rivers.map((r) => {
    const mid = r.points[Math.floor(r.points.length / 2)] ?? [0, 0, 0];
    const settled = r.points.some((p) => nearSettlement(env.settlements, p[0], p[2]));
    return {
      id: r.id,
      kind: r.width <= 4 ? 'stream' : 'river',
      ...sampleGridEnv(env.heightfield, mid[0], mid[2]),
      setting: settled ? 'settlement' : 'wild',
    };
  });

const collectLakeCandidates = (env: WaterResolveEnv): WaterBodyCandidate[] =>
  env.lakes.map((l) => ({
    id: l.id,
    kind: l.radius <= 14 || l.cellCount <= 120 ? 'pond' : 'lake',
    ...sampleGridEnv(env.heightfield, l.center[0], l.center[1]),
    setting: settingAt(env, l.center[0], l.center[1]),
  }));

const collectHydroCandidates = (
  source: WorldSourceUnit,
  env: WaterResolveEnv,
): WaterBodyCandidate[] => {
  const ocean = collectOceanCandidate(source, env);
  const falls: WaterBodyCandidate[] = env.waterfalls.map((wf) => ({
    id: wf.id,
    kind: 'waterfall',
    ...sampleGridEnv(env.heightfield, wf.top[0], wf.top[2]),
    setting: settingAt(env, wf.top[0], wf.top[2]),
  }));
  const fountains: WaterBodyCandidate[] = source.settlements
    .filter((s) => s.village?.center === 'fountain')
    .map((s) => ({
      id: `fountain_${s.name}`,
      kind: 'fountain',
      ...sampleGridEnv(env.heightfield, s.at[0], s.at[1]),
      setting: 'settlement',
    }));
  return [
    ...(ocean ? [ocean] : []),
    ...collectRiverCandidates(env),
    ...collectLakeCandidates(env),
    ...falls,
    ...fountains,
  ];
};

/** Resolves every water body in a world through derivation rules -> world block -> body block. */
export const resolveWorldWaterBodies = (
  source: WorldSourceUnit,
  env: WaterResolveEnv,
  lib: ResolvedWorldWaterLibrary,
  file = source.id,
): readonly ResolvedWater[] => {
  const candidates = collectHydroCandidates(source, env);
  const world = source.water && bindWaterOverride(lib, file, source.water);
  const bodyOverrides = new Map(
    source.waterBodies?.map((ov) => [ov.bodyId, bindWaterOverride(lib, file, ov)]),
  );
  const resolved: ResolvedWater[] = candidates.map((c) => {
    const rulePreset = lookupRulePreset(lib.rules, c.kind, c.biome, c.climate, c.setting);
    const base = lib.presets[rulePreset];
    const afterWorld = world ? world(base) : base;
    const finalFields = bodyOverrides.get(c.id)?.(afterWorld) ?? afterWorld;
    return Object.freeze({
      id: c.id,
      kind: c.kind,
      ...finalFields,
      godRayStrength: WORLD_WATER_DEFAULT_SETTINGS.godRayStrength,
      underwaterClarity: WORLD_WATER_DEFAULT_SETTINGS.underwaterClarity,
    });
  });
  resolved.sort((a, b) => compareText(a.id, b.id));
  return Object.freeze(resolved);
};
