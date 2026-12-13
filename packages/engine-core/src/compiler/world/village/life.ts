import { round2 } from '@ashfox/internal-contracts';
import {
  AMBIENT_PRESET_IDS,
  type AmbientPresetId,
  type WorldAmbientPreset,
  type WorldAmbientPresetMap,
} from '../../../../../../packages/library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../../../packages/library/sdk/spec/worldManifest';
import { createLazyValue } from '../../../lazy';
import type { ResolvedWorldAmbient } from '../ambientDesign';
import type { WorldCompiledSettlement, WorldCompiledPoi, WorldScatterInstance } from '../contract';
import type { WorldLightEnclosure, WorldWeatherPresetSpec } from '../contractWorldEnv';
import type { WorldWalkContext } from '../walkability';
import { collectAmbientEmitters, type LitBuilding } from './ambient';
import { planAnimals } from './fauna';
import type { WorldBirdFlock, WorldLifeState } from './lifeTypes';
import { planResidents } from './residents';
import { planVehicles } from './vehicles';
import { createVillageWalk } from './walkGrid';

export interface RoofedBuilding extends LitBuilding {
  readonly roofY: number;
}

const FLOCK_CLEARANCE_M = 6;

/** Birds wheel around the tallest roof, well above it. */
const birdsOver = (
  s: WorldCompiledSettlement,
  buildings: readonly RoofedBuilding[],
): readonly WorldBirdFlock[] => {
  const tallest = buildings.reduce<RoofedBuilding | null>(
    (a, b) => (a && a.roofY >= b.roofY ? a : b),
    null,
  );
  if (!tallest) return [];
  const [x, , z] = tallest.placement.position;
  return [
    {
      id: `flock_${s.name}`,
      settlement: s.name,
      center: [round2(x), round2(tallest.roofY + FLOCK_CLEARANCE_M), round2(z)],
      radius: round2(Math.min(26, Math.max(10, s.radius * 0.4))),
      count: Math.min(14, 5 + Math.floor(buildings.length / 2)),
      stages: ['dawn', 'noon', 'golden_hour'],
    },
  ];
};

/** Projects resolved authored preset fields for emitters and weather presets in a compiled world. */
export const pickWorldAmbientPresets = (
  ambient: ResolvedWorldAmbient,
  emitters: readonly WorldAmbientEmitter[],
  weatherPresets: readonly WorldWeatherPresetSpec[] = [],
): WorldAmbientPresetMap => {
  const used = new Set<AmbientPresetId>(emitters.map((e) => e.preset));
  for (const w of weatherPresets) {
    if (w.precipIntensity <= 0) continue;
    const mapped = ambient.weatherRules[w.preset];
    if (mapped) used.add(mapped);
    if (w.precipKind === 'rain') {
      used.add('rain');
      used.add('splash');
    } else if (w.precipKind === 'snow') {
      used.add('snow');
    }
  }
  const out: Partial<Record<AmbientPresetId, WorldAmbientPreset>> = {};
  for (const id of AMBIENT_PRESET_IDS) {
    if (!used.has(id)) continue;
    const p = ambient.presets[id];
    out[id] = {
      spawnRate: p.spawnRate,
      lifetime: p.lifetime,
      sizeStart: p.sizeStart,
      sizeEnd: p.sizeEnd,
      colorStart: p.colorStart,
      colorEnd: p.colorEnd,
      alphaStart: p.alphaStart,
      alphaEnd: p.alphaEnd,
      blend: p.blend,
      buoyancy: p.buoyancy,
      drag: p.drag,
      windCoupling: p.windCoupling,
      curlStrength: p.curlStrength,
      lit: p.lit,
      emissiveGain: p.emissiveGain,
      softFade: p.softFade,
      sprite: p.sprite,
    };
  }
  return out;
};

/**
 * Everything that moves, smokes or sounds in the compiled settlements. Each entry is anchored to a
 * building, prop or field that exists, so a village without a fire has no smoke.
 */
export const compileWorldLife = (
  walkCtx: WorldWalkContext,
  buildingsBySettlement: ReadonlyMap<string, readonly RoofedBuilding[]>,
  ambient: ResolvedWorldAmbient,
  pois: readonly WorldCompiledPoi[],
  scatters: readonly WorldScatterInstance[],
  sunlitRooms: readonly WorldLightEnclosure[] = [],
  weatherPresets: readonly WorldWeatherPresetSpec[] = [],
): WorldLifeState | undefined => {
  const parts = walkCtx.settlements.map((s) => {
    const buildings = buildingsBySettlement.get(s.name) ?? [];
    const getWalk = createLazyValue(() => createVillageWalk(walkCtx, s));
    const animals = planAnimals(s, getWalk);
    return {
      residents: planResidents(s, getWalk),
      animals,
      flocks: birdsOver(s, buildings),
      vehicles: planVehicles(s),
    };
  });
  const ambientEmitters = collectAmbientEmitters({
    ambient,
    heightfield: walkCtx.heightfield,
    settlements: walkCtx.settlements,
    buildingsBySettlement,
    pois,
    scatters,
    sunlitRooms,
  });
  const ambientPresets = pickWorldAmbientPresets(ambient, ambientEmitters, weatherPresets);
  if (
    parts.length === 0 &&
    ambientEmitters.length === 0 &&
    Object.keys(ambientPresets).length === 0
  ) {
    return undefined;
  }
  const vehicles = parts.flatMap((p) => p.vehicles);
  const residents = parts.flatMap((p) => p.residents);
  return {
    ...(Object.keys(ambientPresets).length > 0 ? { ambientPresets } : {}),
    ambientEmitters,
    residents,
    archetypes: [...new Set(residents.map((r) => r.archetype))].sort(),
    animals: parts.flatMap((p) => p.animals),
    flocks: parts.flatMap((p) => p.flocks),
    ...(vehicles.length > 0 ? { vehicles } : {}),
  };
};
