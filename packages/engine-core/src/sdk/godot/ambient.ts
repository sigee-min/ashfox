import {
  WORLD_AMBIENT_TUNING,
  AMBIENT_STAGE_BITS,
  AMBIENT_SPRITE_SHAPES,
  AMBIENT_EMITTER_SHAPES,
  VOLUMETRIC,
  AMBIENT_PRESET_IDS,
} from '../../../../../packages/library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS } from '../../../../../packages/library/sdk/spec/look';
import { injectRequiredMarker } from '../worldWire';
import type { SdkMajor } from '../contract';
import { readSdkAdapterFile, readSdkCoreFile } from '../library';

// Initial vertical speed and horizontal spread, in metres per second.
// Positional projection uses the canonical preset order. SDK tests compare every pair.
type SpeedTable<T extends readonly string[]> = {
  readonly [I in keyof T]: readonly [number, number];
};
const speeds: SpeedTable<typeof AMBIENT_PRESET_IDS> = [
  [0.35, 0.14],
  [0.55, 0.32],
  [0.35, 0.12],
  [0.05, 0.18],
  [0, 0.06],
  [-0.1, 0.22],
  [-0.08, 0.24],
  [0.25, 0.36],
  [0.08, 0.22],
  [1.85, 0.85],
  [-2.5, 0.15],
  [-0.2, 0.25],
];

export const ambientTypes = (major: SdkMajor<'godot'>, bake: string): string => {
  const shader = (name: string) => readSdkAdapterFile('godot', major, 'shaders/' + name);
  const a = WORLD_AMBIENT_TUNING;
  const volume = VOLUMETRIC;
  const values = {
    PARTICLE_SOURCE: shader('particles.gdshader').replace('// @lighting', bake),
    WEATHER_SOURCE: shader('weather.gdshader'),
    VOLUME_SOURCE: shader('volume.glsl'),
    HALO_CAP: Math.max(...Object.values(LOOK_QUALITY_TIERS).map((t) => t.haloLightsMax)),
    VOLUME_PHASE: volume.anisotropy,
    VOLUME_DENSITY: volume.extinctionScale,
    VOLUME_JITTER: volume.jitterSequenceLength,
    HALO_RADIUS: volume.haloRadiusMaxM,
    PARTICLE_SPEEDS: Object.fromEntries(AMBIENT_PRESET_IDS.map((id, i) => [id, speeds[i]])),
    PARTICLE_SHAPES: AMBIENT_EMITTER_SHAPES,
    PARTICLE_SPRITES: AMBIENT_SPRITE_SHAPES,
    PARTICLE_STAGES: AMBIENT_STAGE_BITS,
    PARTICLE_WIND: a.windCouplingScale,
    PARTICLE_CURL: a.curlFrequency,
    PARTICLE_NEAR: [a.softFadeStartM, a.softFadeEndM],
    PARTICLE_FADE: a.distanceFadeStartM / a.distanceFadeEndM,
  };
  return Object.entries(values)
    .map(([key, value]) => 'const ' + key + ' := ' + JSON.stringify(value))
    .join('\n');
};

export const ambientClasses = (major: SdkMajor<'godot'>): string =>
  [
    readSdkCoreFile('godot', 'particle_budget.gd'),
    injectRequiredMarker(
      readSdkAdapterFile('godot', major, 'volume.gd'),
      '# @ashfox:volume-frame',
      readSdkCoreFile('godot', 'volume_frame.gd').trimEnd(),
      'volume.gd',
    ),
  ].join('\n');

export const ambientRuntime = (major: SdkMajor<'godot'>): string =>
  [
    readSdkAdapterFile('godot', major, 'particles.gd'),
    readSdkCoreFile('godot', 'ambient.gd'),
    readSdkCoreFile('godot', 'precipitation.gd'),
    readSdkCoreFile('godot', 'scattering.gd'),
    readSdkAdapterFile('godot', major, 'scattering.gd'),
  ].join('\n');
