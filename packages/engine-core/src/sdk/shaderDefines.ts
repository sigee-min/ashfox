import {
  deriveLightBakeRanges,
  waterShaderValues,
  type WaterShaderKey,
  type WaterShaderValue,
} from '../../../library/sdk/spec/water';
import { WETNESS_TUNING } from '../../../library/sdk/spec/wetness';
import { WORLD_FACE_EDGE, WORLD_LIGHT_BAKE } from '../../../library/sdk/spec/worldManifest';
import { DEFAULT_ASHFOX_SETTINGS, WORLD_WATER_TUNING, formatShaderFloat as f } from '../settings';

const T = WORLD_WATER_TUNING;
const W = WETNESS_TUNING;

type Target = 'unity' | 'godot';
type Binding = readonly [name: string, value: string, godotName?: string];
export const shaderDefines = (target: Target, bindings: readonly Binding[]) => {
  const indent = target === 'unity' ? '            ' : '';
  return bindings
    .map(([key, value, gd = key]) => {
      const name = target === 'unity' ? key : gd;
      return `${indent}#define ASHFOX_${name} ${value}`;
    })
    .join('\n');
};

const rgb = (channels: readonly number[]) => channels.map(f).join(', ');
const subterraneanLimits = [
  ['SUB_MAX_OPENINGS', '32'],
  ['SUB_MAX_ZONES', '16'],
] as const;
const ripple = [
  ['WET_RIPPLE_FREQ', f(W.rippleFrequency)],
  ['WET_RIPPLE_SPEED', f(W.rippleSpeed)],
] as const;
const cutoff: Binding = ['WET_DRY_CUTOFF', f(W.skyExposureDryCutoff)];
const toksvig: Binding = ['TOKSVIG_DIST_M', f(T.toksvigDistMeters), 'WATER_TOKSVIG_DIST_M'];
const roughness: Binding = ['WATER_ROUGHNESS', f(T.roughness)];
export const wetnessBindings: readonly Binding[] = [
  ['WET_POROSITY_DARKEN', f(W.porosityDarkening)],
  ['WET_ROUGHNESS_DROP', f(W.roughnessDrop)],
  ['WET_MIN_ROUGHNESS', f(W.minWetRoughness)],
  ['WET_NORMAL_FLATTEN', f(W.normalFlatten)],
  ...ripple,
  ['WET_VERTICAL_SHEEN', f(W.verticalSheenGain)],
  cutoff,
];

const w = DEFAULT_ASHFOX_SETTINGS.water;
const surfaceDefaults: readonly Binding[] = [
  ...subterraneanLimits,
  ['WATER_FLOW_SPEED', w.flowSpeed.toFixed(2)],
  ['WATER_WAVE_HEIGHT', w.waveHeight.toFixed(2)],
  ['WATER_CHOPPINESS', f(0.35)],
  toksvig,
  roughness,
];
export const godotSurfaceConstants = surfaceDefaults.map(
  ([key, value, godot = key]) => 'const ASHFOX_' + godot + ' := ' + value,
);
export const godotTerrainBindings = [...subterraneanLimits];
const defaults: readonly Binding[] = [
  ...surfaceDefaults,
  ['WATER_CLARITY', w.clarity.toFixed(2)],
  ['WATER_REFRACTION', w.refraction.toFixed(2)],
  ['WATER_FOAM_STRENGTH', w.foamStrength.toFixed(2)],
  ['WATER_CAUSTICS_STRENGTH', w.causticsStrength.toFixed(2)],
  ['WATER_GOD_RAY_STRENGTH', w.godRayStrength.toFixed(2)],
  ['WATER_UNDERWATER_CLARITY', w.underwaterClarity.toFixed(2)],
];
const GODOT_WATER_ALIASES: Readonly<Partial<Record<WaterShaderKey, string>>> = {
  DEFAULT_CAUSTICS_STRENGTH: 'WATER_DEFAULT_CAUSTICS',
  DEFAULT_GOD_RAY_STRENGTH: 'WATER_DEFAULT_GOD_RAYS',
  DEFAULT_FOAM_STRENGTH: 'WATER_DEFAULT_FOAM',
  FOAM_RGB: 'WATER_FOAM_COLOR',
  CASCADE_CORE_ALPHA_MIN: 'WATER_CASCADE_ALPHA_MIN',
  CASCADE_CORE_ALPHA_MAX: 'WATER_CASCADE_ALPHA_MAX',
  SNELL_CRIT_MIN: 'WATER_SNELL_CRIT_LO',
  SNELL_CRIT_MAX: 'WATER_SNELL_CRIT_HI',
};
const fmtWater = (v: WaterShaderValue): string => (typeof v === 'number' ? f(v) : rgb(v));
const godotWaterName = (key: WaterShaderKey): string => {
  const alias = GODOT_WATER_ALIASES[key];
  if (alias) return alias;
  const stem = key.endsWith('_RGB') ? key.slice(0, -4) : key;
  return stem.startsWith('WATER_') ? stem : `WATER_${stem}`;
};
export const lightBakeBindings = (target: Target): readonly Binding[] => {
  const b = WORLD_LIGHT_BAKE;
  const r = deriveLightBakeRanges(b);
  const step: Binding = ['TINT_STEP', f(b.tintStep)];
  const top: Binding = ['TINT_MAX', target === 'godot' ? f(r.tintTop) : String(r.tintTop)];
  return [
    ['TINT_BITS', String(WORLD_FACE_EDGE.tintBits)],
    ...(target === 'godot' ? [step, top] : [top, step]),
    [target === 'godot' ? 'BLOCK_MAX' : 'BLOCK_RANGE', f(r.blockRange)],
  ];
};
export const wetnessDefines = (target: Target) => shaderDefines(target, wetnessBindings);
export const waterDefines = (target: Target) => {
  const values = waterShaderValues(T);
  const shared = (Object.keys(values) as WaterShaderKey[])
    .filter((key) => target === 'unity' || (key !== 'TOKSVIG_DIST_M' && key !== 'WATER_ROUGHNESS'))
    .map((key): Binding => [key, fmtWater(values[key]), godotWaterName(key)]);
  return shaderDefines(target, [
    ...(target === 'godot' ? defaults : []),
    ...shared,
    cutoff,
    ...ripple,
  ]);
};
