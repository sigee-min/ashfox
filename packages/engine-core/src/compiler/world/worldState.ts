import { round2 } from '@ashfox/internal-contracts';
import type { WorldSourceUnit } from '../../project/world/contract';
import { climateAt } from './biome';
import { deriveTimeStages, WORLD_LIGHT_PRESETS } from './atmoLook';
import type {
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldLivingState,
  WorldNightLight,
  WorldWeatherPresetSpec,
} from './contract';
import { collectCaveSubterraneanLights } from './subExtras';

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

const appendSettlementLights = (s: WorldCompiledSettlement, lights: WorldNightLight[]): void => {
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
  for (const prop of s.village?.props ?? []) {
    if (!prop.emitsLight) continue;
    const isHearth = prop.kind === 'hearth';
    lights.push({
      id: `light_${s.name}_${prop.id}`,
      sourceKind: 'poi',
      position: [
        round2(prop.position[0]),
        round2(prop.position[1] + 2.2),
        round2(prop.position[2]),
      ],
      color: isHearth ? '#ff9d47' : '#ffd28a',
      radius: isHearth ? 16 : 11,
      intensity: isHearth ? 1.6 : 1.2,
    });
  }
};

const appendLandmarkAndPoiLights = (
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
  lights: WorldNightLight[],
): void => {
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
};

const collectDeclaredNightLights = (
  settlements: readonly WorldCompiledSettlement[],
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
): readonly WorldNightLight[] => {
  const lights: WorldNightLight[] = [];
  for (const s of settlements) appendSettlementLights(s, lights);
  appendLandmarkAndPoiLights(pois, landmarks, lights);
  return lights;
};

const presentClimates = (climates: Uint8Array): ReadonlySet<string> => {
  const seen = new Set<string>();
  for (const idx of new Set(climates)) seen.add(climateAt(idx));
  return seen;
};

/**
 * Emits day/night time stages derived from the authored atmosphere, the weather presets
 * whose climates occur in the compiled world, and declared-only night lights.
 */
export const compileLivingWorldState = (
  source: WorldSourceUnit,
  climates: Uint8Array,
  settlements: readonly WorldCompiledSettlement[],
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
  caves: readonly WorldCompiledCave[] = [],
): WorldLivingState => {
  const present = presentClimates(climates);
  const subterraneanLights = collectCaveSubterraneanLights(caves);
  return {
    defaultStage: WORLD_LIGHT_PRESETS[source.atmosphere.preset].anchorStage,
    timeStages: deriveTimeStages(source.atmosphere),
    weatherPresets: WEATHER_PRESETS.filter((w) => w.climates.some((c) => present.has(c))),
    nightLights: collectDeclaredNightLights(settlements, pois, landmarks),
    ...(subterraneanLights.length > 0 ? { subterraneanLights } : {}),
  };
};
