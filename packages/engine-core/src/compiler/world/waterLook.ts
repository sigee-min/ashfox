import {
  validateSettingsLayer,
  type AshfoxSettingsOverride,
  type AshfoxWaterSettings,
} from '../../settings';
import { compareText } from '@ashfox/internal-contracts';
import {
  type WaterBodyKind,
  type WaterPresetId,
} from '../../../../../packages/library/sdk/spec/water';
import type { ResolvedWater } from '../../../../../packages/library/sdk/spec/worldManifest';
import {
  type WorldBiomeId,
  type WorldClimate,
  type WorldSourceUnit,
  type WorldWaterOverrideSpec,
} from '../../project/world/contract';
import { SourceFailureError } from '../../project/source/failure';
import { failWorld } from '../../project/world/failure';
import type {
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldLake,
  WorldProduct,
  WorldRiver,
  WorldWaterfall,
} from './contract';
import { isBodyKind, type ResolvedWorldWaterLibrary, type WaterPresetFields } from './waterLibrary';

type WaterSetting = 'settlement' | 'wild' | 'any';
type WaterBiomeMatch = WorldBiomeId | WorldClimate | 'any';

interface WaterResolveEnv {
  readonly heightfield: WorldHeightfield;
  readonly rivers: readonly WorldRiver[];
  readonly lakes: readonly WorldLake[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly settlements: readonly WorldCompiledSettlement[];
}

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
  const climate = hf.climateProfiles[hf.climates[idx]!]!;
  let index = hf.biomes[idx]!;
  if (index === climate.channel) {
    for (const [dx, dz] of [
      [2, 0],
      [-2, 0],
      [0, 2],
      [0, -2],
    ] as const) {
      const nx = Math.max(0, Math.min(hf.gridSize - 1, gx + dx));
      const nz = Math.max(0, Math.min(hf.gridSize - 1, gz + dz));
      const candidate = hf.biomes[nz * hf.gridSize + nx]!;
      if (candidate !== climate.channel) {
        index = candidate;
        break;
      }
    }
  }
  return { biome: hf.biomeProfiles[index]!.id, climate: climate.label };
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
  waveLengthM: ov.waveLengthM ?? src.waveLengthM,
  waveAmplitudeM: ov.waveAmplitudeM ?? src.waveAmplitudeM,
  waveSteepness: ov.waveSteepness ?? src.waveSteepness,
  rippleSlope: ov.rippleSlope ?? src.rippleSlope,
  flowSpeedMps: ov.flowSpeedMps ?? src.flowSpeedMps,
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
  const primary = hf.climateProfiles[hf.primaryClimate]!;
  const climate = source.regions[0]?.climate ?? primary.label;
  const coastalSettle = settlements.some((s) => s.padElevation <= hf.seaLevel + 6);
  return {
    id: 'sea',
    kind: 'ocean',
    biome:
      hf.biomeProfiles[coastalSettle ? (primary.shore ?? primary.submerged) : primary.submerged]!
        .id,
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
  const centers: WaterBodyCandidate[] = [];
  for (const s of source.settlements) {
    const kind = s.village?.center;
    if (!kind || !isBodyKind(kind)) continue;
    centers.push({
      id: kind + '_' + s.name,
      kind,
      ...sampleGridEnv(env.heightfield, s.at[0], s.at[1]),
      setting: 'settlement',
    });
  }
  return [
    ...(ocean ? [ocean] : []),
    ...collectRiverCandidates(env),
    ...collectLakeCandidates(env),
    ...falls,
    ...centers,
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
  const bodyIds = candidates.map((c) => c.id).sort(compareText);
  const knownIds = new Set(bodyIds);
  SourceFailureError.readStatements(source.waterBodies ?? [], (ov) => {
    if (!knownIds.has(ov.bodyId)) failWorld(file, ov.span, 'water body id', ov.bodyId, bodyIds);
  });
  const world = source.water && bindWaterOverride(lib, file, source.water);
  const bodyOverrides = new Map(
    source.waterBodies?.map((ov) => [ov.bodyId, bindWaterOverride(lib, file, ov)]),
  );
  const resolved: ResolvedWater[] = candidates.map((c) => {
    const rulePreset = lookupRulePreset(lib.rules, c.kind, c.biome, c.climate, c.setting);
    const base = lib.presets[rulePreset];
    const afterWorld = world ? world(base) : base;
    const finalFields = bodyOverrides.get(c.id)?.(afterWorld) ?? afterWorld;
    return Object.freeze({ id: c.id, kind: c.kind, ...finalFields });
  });
  resolved.sort((a, b) => compareText(a.id, b.id));
  return Object.freeze(resolved);
};

const WATER_SETTING_MAP: readonly (readonly [
  keyof AshfoxWaterSettings,
  keyof WorldWaterOverrideSpec & keyof ResolvedWater,
])[] = [
  ['clarity', 'clarity'],
  ['waveAmplitude', 'waveAmplitudeM'],
  ['refraction', 'refractionStrength'],
  ['foamStrength', 'foamStrength'],
  ['causticsStrength', 'causticStrength'],
];

const hasWaterBodySettings = (w: AshfoxSettingsOverride['water'] | undefined): boolean =>
  w !== undefined &&
  (WATER_SETTING_MAP.some(([k]) => w[k] !== undefined) ||
    w.godRayStrength !== undefined ||
    w.underwaterClarity !== undefined);

/** One body with the settings an author states, except where its world wrote the field itself. */
export const applyBodyWaterSettings = (
  body: ResolvedWater,
  ov: NonNullable<AshfoxSettingsOverride['water']>,
  worldOv?: WorldWaterOverrideSpec,
  bodyOv?: WorldWaterOverrideSpec,
): ResolvedWater => {
  const isExplicit = (key: keyof WorldWaterOverrideSpec): boolean =>
    bodyOv?.[key] !== undefined || worldOv?.[key] !== undefined;
  const patch: { -readonly [K in keyof ResolvedWater]?: ResolvedWater[K] } = {};
  let changed = false;
  for (const [settingKey, bodyKey] of WATER_SETTING_MAP) {
    const val = ov[settingKey];
    if (val === undefined || isExplicit(bodyKey) || val === body[bodyKey]) continue;
    (patch as Record<string, number>)[bodyKey] = val;
    changed = true;
    if (bodyKey === 'clarity') {
      patch.extinctionPerMeter = scaleExtinction(body.extinctionPerMeter, body.clarity, val);
      patch.shoreExtinctionPerMeter = scaleExtinction(
        body.shoreExtinctionPerMeter,
        body.clarity,
        val,
      );
    }
  }
  for (const key of ['godRayStrength', 'underwaterClarity'] as const) {
    const val = ov[key];
    if (val !== undefined && val !== body[key]) {
      patch[key] = val;
      changed = true;
    }
  }
  return changed ? Object.freeze({ ...body, ...patch }) : body;
};

/** Applies validated water settings with precedence: preset < settings < explicit source. */
export const resolveProductWater = (
  product: WorldProduct,
  settings?: AshfoxSettingsOverride,
): WorldProduct => {
  const ov = settings ? validateSettingsLayer(settings).water : undefined;
  if (!hasWaterBodySettings(ov) || !ov) return product;
  const worldOv = product.source.water;
  const bodyOvs = new Map(product.source.waterBodies?.map((b) => [b.bodyId, b]));
  let changed = false;
  const water = product.water.map((b) => {
    const next = applyBodyWaterSettings(b, ov, worldOv, bodyOvs.get(b.id));
    if (next !== b) changed = true;
    return next;
  });
  return changed ? { ...product, water: Object.freeze(water) } : product;
};
