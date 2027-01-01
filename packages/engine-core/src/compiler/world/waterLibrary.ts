/** The water presets of the std world and the rules that derive one for a body of water. */
import type { WaterBodyKind, WaterPresetId } from '../../../../../packages/library/sdk/spec/water';
import type { ResolvedWater } from '../../../../../packages/library/sdk/spec/waterWire';
import { type RecordEntry, type RecordScope } from '../../project/stdlib/records';
import { failWorld } from '../../project/world/failure';
import type { SourceSpan } from '../../project/source/contract';
import { presetLabel } from '../look/resolve';
import { presetScope, ZERO_SPAN } from './presetScope';

/** One water look before a body of water takes it. */
type WaterPreset = Omit<ResolvedWater, 'id' | 'kind' | 'emission'>;

interface ResolvedWorldWaterLibrary {
  readonly presets: Readonly<Record<WaterPresetId, WaterPreset>>;
  readonly rules: ReadonlyMap<WaterBodyKind, WaterPresetId>;
}

const projectWater = ({ id: design, value: v }: RecordEntry<'water_preset'>): WaterPreset => {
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
  });
};

type Refuse = (expected: string, received: string) => never;

const bindWaterRules = (
  rules: Map<WaterBodyKind, WaterPresetId>,
  entry: RecordEntry<'water_preset'>,
  preset: WaterPresetId,
  refuse: Refuse,
) => {
  for (const kind of entry.value.derive) {
    if (rules.has(kind)) refuse('one preset for a water body', kind);
    rules.set(kind, preset);
  }
};

const parseWaterModule = (
  scope: RecordScope,
  modulePath: string,
  refuse: Refuse,
): ResolvedWorldWaterLibrary => {
  const rules = new Map<WaterBodyKind, WaterPresetId>();
  const presets = Object.create(null) as Record<string, WaterPreset>;
  for (const entry of scope.records.all('water_preset')) {
    if (entry.file !== modulePath) continue;
    const row = projectWater(entry);
    presets[row.preset] = row;
    bindWaterRules(rules, entry, row.preset, refuse);
  }
  if (!rules.size) return refuse('exported water derivation rules', 'missing');
  return Object.freeze({ presets: Object.freeze(presets), rules });
};

/**
 * Resolves one water module into presets + derivation rules: the one that the world names, else
 * the workspace default. Only this function chooses.
 */
export const resolveWorldWaterModule = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
  chosen?: { readonly path: string; readonly span: SourceSpan },
): { readonly water: ResolvedWorldWaterLibrary; readonly modulePath: string } => {
  const { scope, modulePath } = presetScope('water', entryPath, readSource, workspace, chosen);
  /** A named module is refused at the field that names it. */
  const refuse: Refuse = (expected, received) =>
    chosen
      ? failWorld(entryPath, chosen.span, expected, received + ' in ' + modulePath)
      : failWorld(modulePath, ZERO_SPAN, expected, received);
  return { water: parseWaterModule(scope, modulePath, refuse), modulePath };
};
