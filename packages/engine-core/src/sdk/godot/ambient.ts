import {
  WORLD_AMBIENT_TUNING,
  WEATHER_VOLUME,
  WEATHER_GRID,
  AMBIENT_STAGE_BITS,
  AMBIENT_SPRITE_SHAPES,
  AMBIENT_EMITTER_SHAPES,
} from '../../../../../packages/library/sdk/spec/ambient';
import { particleAtlas, SPRITE_SIZE } from '../../../../library/sdk/spec/vfx';
import { injectRequiredMarker } from '../worldWire';
import type { SdkMajor } from '../contract';
import { readSdkAdapterFile, readSdkCoreFile } from '../library';

// Remove inactive passes before Godot sees the shader, including sampler declarations.
function particleSource(template: string, bake: string, mode: 'unlit' | 'lit' | 'soft') {
  const lit = mode !== 'unlit';
  const shader = injectRequiredMarker(
    template,
    '// @lighting',
    lit ? bake : '',
    'particles.gdshader',
  );
  return shader
    .replace('ambient_light_disabled', lit ? 'ambient_light_disabled' : 'unshaded')
    .replace(/\/\/ @soft-start\n([\s\S]*?)\/\/ @soft-end\n/g, mode === 'soft' ? '$1' : '')
    .replace(/\/\/ @lit-start\n([\s\S]*?)\/\/ @lit-end\n/g, lit ? '$1' : '');
}

export const ambientTypes = (major: SdkMajor<'godot'>, bake: string): string => {
  const shader = (name: string) => readSdkAdapterFile('godot', major, 'shaders/' + name);
  const a = WORLD_AMBIENT_TUNING;
  const particles = shader('particles.gdshader').replace(/\r\n?/g, '\n');
  const values = {
    PARTICLE_SOURCE: particleSource(particles, bake, 'soft'),
    PARTICLE_LIT_SOURCE: particleSource(particles, bake, 'lit'),
    PARTICLE_UNLIT_SOURCE: particleSource(particles, bake, 'unlit'),
    WEATHER_WIDTH: WEATHER_VOLUME.width,
    WEATHER_HEIGHT: WEATHER_VOLUME.height,
    WEATHER_BELOW: WEATHER_VOLUME.belowCamera,
    EFFECT_SOURCE: shader('effect.gdshader'),
    WEATHER_SOURCE: shader('weather.gdshader'),
    AMBIENT_TUNING: {
      pointRadiusM: a.pointRadiusM,
      volumeAreaM2: a.volumeAreaM2,
      volumeScaleMin: a.volumeScaleMin,
      volumeScaleMax: a.volumeScaleMax,
      pointParticleCap: a.pointParticleCap,
      volumeParticleCap: a.volumeParticleCap,
      particlePeriodS: a.particlePeriodS,
      weatherPeriodS: a.weatherPeriodS,
      intensityEpsilon: a.intensityEpsilon,
      splashShare: a.splashShare,
      splashMaxCount: a.splashMaxCount,
    },
    PARTICLE_SHAPES: AMBIENT_EMITTER_SHAPES,
    PARTICLE_ATLAS: Array.from(particleAtlas()),
    PARTICLE_SIZE: SPRITE_SIZE,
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

export const ambientClasses = (): string => readSdkCoreFile('godot', 'particle_budget.gd');

export const ambientRuntime = (major: SdkMajor<'godot'>): string =>
  [
    readSdkAdapterFile('godot', major, 'particles.gd'),
    readSdkCoreFile('godot', 'ambient.gd'),
    injectRequiredMarker(
      readSdkCoreFile('godot', 'precipitation.gd'),
      '# @ashfox:weather-grid',
      [
        `const COLUMN_RES := ${WEATHER_GRID.resolution}`,
        `const COLUMN_SPAN := ${Number.isInteger(WEATHER_GRID.span) ? WEATHER_GRID.span + '.0' : WEATHER_GRID.span}`,
        `const COLUMN_SLOPE := ${WEATHER_GRID.maxSplashSlope}`,
      ].join('\n\t'),
      'precipitation.gd',
    ),
  ].join('\n');
