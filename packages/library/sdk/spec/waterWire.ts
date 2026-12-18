import {
  WATER_BODY_KINDS,
  WATER_FOAM_STYLES,
  type WaterBodyKind,
  type WaterFoamStyle,
  type WaterPresetId,
} from './water.ts';
import { wireRequired, type WireTable } from './wire.ts';

/**
 * Closed key set of one `water[]` entry (`ResolvedWater`), including explicit
 * bounds, units and shader uniform destinations across Three, Godot and Unity.
 */
export const WORLD_WATER_WIRE = {
  id: wireRequired('text'),
  kind: wireRequired('enum', WATER_BODY_KINDS),
  preset: wireRequired('text'),
  extinctionPerMeter: wireRequired('vec3', undefined, {
    unit: '1/m',
    binding: { three: 'uWaterAbsorbCoeff', godot: 'uWaterAbsorbCoeff', unity: '_Extinction' },
  }),
  shoreExtinctionPerMeter: wireRequired('vec3', undefined, {
    unit: '1/m',
    binding: {
      three: 'uWaterShoreAbsorbCoeff',
      godot: 'uWaterShoreAbsorbCoeff',
      unity: '_ShoreExtinction',
    },
  }),
  scatterAlbedo: wireRequired('vec3', undefined, {
    binding: { three: 'uWaterShallowCol', godot: 'uWaterShallowCol', unity: '_ScatterAlbedo' },
  }),
  fresnelF0: wireRequired('nonneg', undefined, {
    binding: { godot: 'fresnel_f0', unity: '_FresnelF0' },
  }),
  fresnelMax: wireRequired('nonneg', undefined, {
    binding: { godot: 'fresnel_max', unity: '_FresnelMax' },
  }),
  minSurfaceAlpha: wireRequired('nonneg', undefined, {
    binding: { godot: 'min_alpha', unity: '_MinAlpha' },
  }),
  ggxRoughness: wireRequired('nonneg', undefined, {
    binding: { godot: 'ggx_roughness', unity: '_Roughness' },
  }),
  toksvigDistMeters: wireRequired('positive', undefined, {
    unit: 'm',
    binding: { godot: 'toksvig_m', unity: '_ToksvigDistance' },
  }),
  toksvigRoughnessGain: wireRequired('nonneg', undefined, {
    binding: { godot: 'toksvig_gain', unity: '_ToksvigGain' },
  }),
  refractionStrength: wireRequired('nonneg', undefined, {
    binding: { three: 'uRefraction', godot: 'refraction', unity: '_Refraction' },
  }),
  causticStrength: wireRequired('nonneg', undefined, {
    binding: { three: 'uCausticsStrength', godot: 'caustics_strength', unity: '_CausticsStrength' },
  }),
  foamStyle: wireRequired('enum', WATER_FOAM_STYLES, {
    binding: { three: 'uFoamStyle', godot: 'uFoamStyle', unity: '_FoamStyle' },
  }),
  foamStrength: wireRequired('nonneg', undefined, {
    binding: { three: 'uFoamStrength', godot: 'foam_strength', unity: '_FoamStrength' },
  }),
  foamBandWidthM: wireRequired('nonneg', undefined, {
    unit: 'm',
    binding: { three: 'uFoamBandWidthM', godot: 'uFoamBandWidthM', unity: '_FoamBand' },
  }),
  foamPersistenceS: wireRequired('nonneg', undefined, {
    unit: 's',
    binding: { three: 'uFoamPersistenceS', godot: 'uFoamPersistenceS', unity: '_FoamPersistence' },
  }),
  waveScale: wireRequired('nonneg', undefined, {
    binding: { three: 'uWaveHeight', godot: 'wave_height', unity: '_WaveHeight' },
  }),
  choppiness: wireRequired('nonneg', undefined, {
    binding: { three: 'uChoppiness', godot: 'uChoppiness', unity: '_Choppiness' },
  }),
  flowSpeedScale: wireRequired('nonneg', undefined, {
    binding: { godot: 'flow_speed', unity: '_FlowSpeed' },
  }),
  clarity: wireRequired('nonneg', undefined, {
    max: 1,
    binding: { three: 'uClarity', godot: 'clarity', unity: '_Clarity' },
  }),
  godRayStrength: wireRequired('nonneg', undefined, {
    binding: { three: 'uGodRayStrength', godot: 'god_ray_strength', unity: '_GodRayStrength' },
  }),
  underwaterClarity: wireRequired('nonneg', undefined, {
    max: 1,
    binding: {
      three: 'uUnderwaterClarity',
      godot: 'underwater_clarity',
      unity: '_UnderwaterClarity',
    },
  }),
} as const satisfies WireTable;

/** Closed resolved water-body look record emitted once per body into manifest `water[]`. */
export interface ResolvedWater {
  readonly id: string;
  readonly kind: WaterBodyKind;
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
  readonly godRayStrength: number;
  readonly underwaterClarity: number;
}
