/** The water presets of the std world and the rules that derive one for a body of water. */
import {
  WATER_BODY_KINDS,
  type WaterBodyKind,
  type WaterFoamStyle,
  type WaterPresetId,
} from '../../../../../packages/library/sdk/spec/water';
import { type RecordEntry, type RecordScope } from '../../project/stdlib/records';
import { failWorld } from '../../project/world/failure';
import { presetLabel } from '../look/resolve';
import { presetScope, ZERO_SPAN } from './presetScope';

export interface WaterPresetFields {
  readonly preset: WaterPresetId;
  readonly extinctionPerMeter: readonly [number, number, number];
  readonly shoreExtinctionPerMeter: readonly [number, number, number];
  readonly scatterAlbedo: readonly [number, number, number];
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
  readonly waveLengthM: number;
  readonly waveAmplitudeM: number;
  readonly waveSteepness: number;
  readonly rippleSlope: number;
  readonly flowSpeedMps: number;
  readonly clarity: number;
  readonly foamColor: readonly [number, number, number];
  readonly godRayStrength: number;
  readonly underwaterClarity: number;
}

export interface ResolvedWorldWaterLibrary {
  readonly select: (id: string, file: string) => WaterPresetFields;
  readonly presets: Readonly<Record<WaterPresetId, WaterPresetFields>>;
  readonly rules: ReadonlyMap<string, WaterPresetId>;
}

export const isBodyKind = (v: string): v is WaterBodyKind =>
  (WATER_BODY_KINDS as readonly string[]).includes(v);

const VALID_SETTINGS = new Set<string>(['settlement', 'wild', 'any']);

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
    waveLengthM: v.wave_length_m,
    waveAmplitudeM: v.wave_amplitude_m,
    waveSteepness: v.wave_steepness,
    rippleSlope: v.ripple_slope,
    flowSpeedMps: v.flow_speed_m_s,
    clarity: v.clarity,
    foamColor: Object.freeze([v.foam_r, v.foam_g, v.foam_b] as const),
    godRayStrength: v.god_rays,
    underwaterClarity: v.underwater_clarity,
  });
};

const bindWaterRules = (
  valid: ReadonlySet<string>,
  rules: Map<string, WaterPresetId>,
  entry: RecordEntry<'water_preset'>,
  preset: WaterPresetId,
) => {
  for (const key of entry.value.derive) {
    const [kind, biome, setting, extra] = key.split('__');
    if (
      !kind ||
      !isBodyKind(kind) ||
      !biome ||
      !valid.has(biome) ||
      !setting ||
      !VALID_SETTINGS.has(setting) ||
      extra !== undefined
    ) {
      failWorld(entry.file, ZERO_SPAN, 'water rule <kind>__<biome|climate|any>__<setting>', key);
    }
    if (rules.has(key)) failWorld(entry.file, ZERO_SPAN, 'unique water rule', key);
    rules.set(key, preset);
  }
};

const parseWaterModule = (scope: RecordScope, modulePath: string): ResolvedWorldWaterLibrary => {
  const entries = scope.records;
  const valid = new Set([
    'any',
    ...entries.all('biome').map((b) => b.id),
    ...entries.all('climate_profile').map((c) => c.value.label),
  ]);
  const rules = new Map<string, WaterPresetId>();
  const presets = Object.create(null) as Record<string, WaterPresetFields>;
  for (const entry of entries.all('water_preset')) {
    const row = projectWater(entry);
    presets[row.preset] = row;
    if (entry.file === modulePath) bindWaterRules(valid, rules, entry, row.preset);
  }
  if (!rules.size)
    return failWorld(modulePath, ZERO_SPAN, 'exported water derivation rules', 'missing');
  return Object.freeze({
    select(id: string, file: string) {
      if (Object.hasOwn(presets, id)) return presets[id]!;
      if (id.indexOf('.') < 0)
        return failWorld(file, ZERO_SPAN, 'water preset', id, Object.keys(presets));
      const record = entries.get('water_preset', { file, id });
      return presets[presetLabel(record.id)]!;
    },
    presets: Object.freeze(presets),
    rules,
  });
};

/** Resolves the implicit `std/core/water/presets` module into presets + derivation rules. */
export const resolveWorldWaterModule = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
): { readonly water: ResolvedWorldWaterLibrary; readonly modulePath: string } => {
  const { scope, modulePath } = presetScope('water', entryPath, readSource, workspace);
  return { water: parseWaterModule(scope, modulePath), modulePath };
};
