import { round2 } from '@ashfox/internal-contracts';
import type { WorldSourceUnit } from '../../project/world/contract';
import type {
  WorldCompiledLandmark,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldLivingState,
  WorldNightLight,
  WorldTimeStageSpec,
  WorldWeatherPresetSpec,
} from './contract';

const DEFAULT_TIME_STAGES: readonly WorldTimeStageSpec[] = [
  {
    stage: 'dawn',
    sunElevationDeg: 10,
    sunAzimuthDeg: 95,
    skyColor: '#6f87b2',
    horizonColor: '#f2b88a',
    fogColor: '#dfb89c',
    fogDensity: 0.0024,
    ambientRgb: [0.68, 0.62, 0.72],
  },
  {
    stage: 'noon',
    sunElevationDeg: 58,
    sunAzimuthDeg: 205,
    skyColor: '#5c93d4',
    horizonColor: '#c6dff4',
    fogColor: '#cfe4f7',
    fogDensity: 0.0012,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  {
    stage: 'golden_hour',
    sunElevationDeg: 14,
    sunAzimuthDeg: 238,
    skyColor: '#5c72a4',
    horizonColor: '#f4b572',
    fogColor: '#e8c49e',
    fogDensity: 0.0022,
    ambientRgb: [0.82, 0.72, 0.62],
  },
  {
    stage: 'night',
    sunElevationDeg: -14,
    sunAzimuthDeg: 315,
    skyColor: '#12182b',
    horizonColor: '#243052',
    fogColor: '#1d2642',
    fogDensity: 0.0028,
    ambientRgb: [0.24, 0.3, 0.46],
  },
];

const WEATHER_PRESETS: readonly WorldWeatherPresetSpec[] = [
  {
    preset: 'clear',
    climates: ['temperate', 'arid', 'tropical', 'tundra', 'volcanic'],
    fogMultiplier: 1,
    windSpeed: 2.5,
    precipIntensity: 0,
  },
  {
    preset: 'rain',
    climates: ['temperate', 'tropical'],
    fogMultiplier: 1.6,
    windSpeed: 7.5,
    precipIntensity: 0.72,
  },
  {
    preset: 'snowstorm',
    climates: ['tundra'],
    fogMultiplier: 2.1,
    windSpeed: 12,
    precipIntensity: 0.85,
  },
  {
    preset: 'ashfall',
    climates: ['volcanic'],
    fogMultiplier: 1.9,
    windSpeed: 5.5,
    precipIntensity: 0.6,
  },
];

const collectDeclaredNightLights = (
  settlements: readonly WorldCompiledSettlement[],
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
): readonly WorldNightLight[] => {
  const lights: WorldNightLight[] = [];
  for (const s of settlements) {
    for (const p of s.placements) {
      lights.push({
        id: `light_${s.name}_${p.alias}`,
        sourceKind: 'building',
        position: [round2(p.position[0]), round2(p.padElevation + 2.5), round2(p.position[2])],
        color: '#ffbe6b',
        radius: 14,
        intensity: 1.4,
      });
    }
  }
  for (const poi of pois) {
    lights.push({
      id: `light_poi_${poi.name}`,
      sourceKind: 'poi',
      position: [round2(poi.position[0]), round2(poi.position[1] + 2.2), round2(poi.position[2])],
      color: '#ffd28a',
      radius: 10,
      intensity: 1.1,
    });
  }
  for (const lm of landmarks) {
    if (lm.kind !== 'lighthouse') continue;
    lights.push({
      id: `light_lm_${lm.name}`,
      sourceKind: 'landmark',
      position: [round2(lm.position[0]), round2(lm.peakY), round2(lm.position[2])],
      color: '#ffe09c',
      radius: 42,
      intensity: 2.8,
    });
  }
  return lights;
};

/** Emits 4-stage day/night lighting curves, biome weather presets, and declared-only night lights. */
export const compileLivingWorldState = (
  _source: WorldSourceUnit,
  settlements: readonly WorldCompiledSettlement[],
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
): WorldLivingState => ({
  timeStages: DEFAULT_TIME_STAGES,
  weatherPresets: WEATHER_PRESETS,
  nightLights: collectDeclaredNightLights(settlements, pois, landmarks),
});
