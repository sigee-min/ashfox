import type { WorldWeatherPresetSpec } from './contractWorldEnv';

/** Canonical weather defaults, before filtering by the climates present in a world. */
export const WORLD_WEATHER_PRESETS = {
  clear: {
    preset: 'clear',
    climates: ['temperate', 'arid', 'tropical', 'tundra', 'volcanic'],
    fogMultiplier: 1,
    windSpeed: 2.5,
    precipIntensity: 0,
  },
  rain: {
    preset: 'rain',
    climates: ['temperate', 'tropical'],
    fogMultiplier: 1.6,
    windSpeed: 7.5,
    precipIntensity: 0.72,
  },
  snowstorm: {
    preset: 'snowstorm',
    climates: ['tundra'],
    fogMultiplier: 2.1,
    windSpeed: 12,
    precipIntensity: 0.85,
  },
  ashfall: {
    preset: 'ashfall',
    climates: ['volcanic'],
    fogMultiplier: 1.9,
    windSpeed: 5.5,
    precipIntensity: 0.6,
  },
} as const satisfies {
  readonly [P in WorldWeatherPresetSpec['preset']]: WorldWeatherPresetSpec & { readonly preset: P };
};
