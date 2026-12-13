import { worldLightFixtures } from '../../../../library/sdk/spec/lightFixtures';
import { round2 } from '@ashfox/internal-contracts';
import type { WorldAmbienceWire } from '../../../../../packages/library/sdk/spec/ambience';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import { collectStructureLights } from '../structure/mesh/lighting';
import { describeBlockState } from '../structure/tiles/blocks';
import type { ResolvedWorldAmbience } from './ambienceDesign';
import type { ResolvedWorldAmbient } from './ambientDesign';
import { climateAt } from './biome';
import { deriveTimeStages } from './atmoLook';
import type {
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldLivingState,
  WorldNightLight,
  WorldCompiledPlacement,
  WorldRiver,
  WorldStructureRef,
  WorldScatterInstance,
  WorldWaterfall,
} from './contract';
import type { WorldLightEnclosure } from './contractWorldEnv';
import {
  buildPropGlowLight,
  buildUrbanNightLight,
  resolveUrbanNightLightProfile,
} from './fixtureLights';
import { placementWorldPoint } from './footprint';
import {
  indexLightEnclosures,
  placedLightEnclosure,
  placedBox,
  roomFrameBox,
  type StructureGrid,
} from './lightEnclosure';
import { collectCaveSubterraneanLights } from './subExtras';
import { placementRoofY, stackedPlacements } from './village/towerStack';
import { compileWorldLife, type RoofedBuilding } from './village/life';
import { isWorldPropAsset, propSpecOf } from './village/propCatalog';
import { collectWorldAmbience } from './village/ambient';
import type { BoulevardSection } from './village/boulevard/contract';
import type { ShoreMasks } from './village/shorePaths';
import type { VillageWalkContext } from './village/walkGrid';
import { WORLD_WEATHER_PRESETS } from './weather';

const appendSettlementLights = (s: WorldCompiledSettlement, lights: WorldNightLight[]): void => {
  for (const prop of s.village?.props ?? []) {
    if (!prop.emitsLight) continue;
    const id = `light_${s.name}_${prop.id}`;
    const urban = resolveUrbanNightLightProfile(prop.asset, prop.kind, prop.position, prop.id);
    lights.push(urban ? buildUrbanNightLight(id, prop, urban) : buildPropGlowLight(id, prop));
  }
};

const POI_LIGHT_ASSETS: ReadonlySet<string> = new Set([
  'lantern',
  'brazier',
  'siege_brazier',
  'torch',
  'fireplace',
  'watch_beacon',
  'modern_streetlight',
  'modern_bollard',
  'neon_sign_vertical',
  'neon_sign_horizontal',
  'vending_machine',
]);

const appendLandmarkAndPoiLights = (
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
  lights: WorldNightLight[],
): void => {
  for (const poi of pois) {
    const emitsLight = isWorldPropAsset(poi.asset)
      ? propSpecOf(poi.asset).emitsLight
      : POI_LIGHT_ASSETS.has(poi.asset);
    if (!emitsLight) continue;
    const urban = resolveUrbanNightLightProfile(poi.asset, poi.asset, poi.position, poi.name);
    if (urban) {
      lights.push(buildUrbanNightLight(`light_poi_${poi.name}`, poi, urban));
      continue;
    }
    lights.push({
      id: `light_poi_${poi.name}`,
      sourceKind: 'poi',
      fixture: worldLightFixtures.require('accent').id,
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
      fixture: worldLightFixtures.require('beacon').id,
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

// Dust uses the bounds of rooms with lit openings. No draw geometry is serialized.
const appendSunlitRooms = (
  bounds: WorldLightEnclosure[],
  placement: WorldCompiledPlacement,
  grid: StructureGrid,
): void => {
  for (const room of grid.interiors ?? []) {
    if (room.sun_shafts.length === 0) continue;
    const { min, max } = placedBox(placement, roomFrameBox(grid, room));
    bounds.push({ min: [min[0], min[1] + 1, min[2]], max });
  }
};

const localStructureLights = (grid: StructureGrid, ref: WorldStructureRef) => {
  const blocks = ref.blockDescriptors ?? grid.states.map(describeBlockState);
  const lights = collectStructureLights(grid, blocks);
  if (!lights.length) return [];
  const enclosure = indexLightEnclosures(grid);
  return lights.map((light) => ({ ...light, box: enclosure(light.position) }));
};

/** Flame flicker of a structure light by kind; modern urban settlements hold every light steady. */
const STRUCTURE_LIGHT_FLICKER: Readonly<Record<string, number>> = {
  hearth: 0.1,
  torch: 0.045,
  emissive_prop: 0.045,
};

const placeStructureLights = (
  prefix: string,
  placement: WorldCompiledPlacement,
  descriptors: ReturnType<typeof localStructureLights>,
  out: WorldNightLight[],
  modernUrban: boolean,
): void => {
  for (const light of descriptors) {
    const key = light.kind === 'hearth';
    const enclosure = light.box && placedLightEnclosure(placement, light.box);
    const flicker = modernUrban ? 0 : (STRUCTURE_LIGHT_FLICKER[light.kind] ?? 0);
    out.push({
      id: `${prefix}/${light.id}`,
      sourceKind: 'building',
      fixture: worldLightFixtures.require('interior').id,
      position: placementWorldPoint(placement, light.position),
      color: light.color,
      intensity: light.intensity,
      radius: light.radius,
      ...(key ? { shadow: true } : {}),
      ...(flicker ? { flicker } : {}),
      ...(enclosure ? { enclosure } : {}),
    });
  }
};

/** Stamp every rendered module, but keep one life and ambience record per building. */
export const collectStructureLighting = (
  settlements: readonly Pick<WorldCompiledSettlement, 'name' | 'regime' | 'placements'>[],
  structures: Readonly<Record<string, WorldStructureRef>> | undefined,
) => {
  const cache = new Map<StructureGrid, ReturnType<typeof localStructureLights>>();
  const buildingsBySettlement = new Map<string, RoofedBuilding[]>();
  const interiorLights: WorldNightLight[] = [];
  const sunlitRooms: WorldLightEnclosure[] = [];
  for (const settlement of settlements) {
    const buildings: RoofedBuilding[] = [];
    buildingsBySettlement.set(settlement.name, buildings);
    if (!structures) continue;
    const bases = new Set(settlement.placements);
    for (const placement of stackedPlacements(settlement.placements)) {
      const ref = structures[placement.structure];
      if (!ref?.grid) continue;
      const grid = ref.grid;
      let lights = cache.get(grid);
      if (!lights) {
        lights = localStructureLights(grid, ref);
        cache.set(grid, lights);
      }
      if (bases.has(placement))
        buildings.push({ placement, grid, lights, roofY: placementRoofY(placement, structures) });
      const prefix = `${settlement.name}/${placement.alias}`;
      placeStructureLights(
        prefix,
        placement,
        lights,
        interiorLights,
        settlement.regime === 'modern_urban',
      );
      appendSunlitRooms(sunlitRooms, placement, grid);
    }
  }
  return { buildingsBySettlement, interiorLights, sunlitRooms };
};

const presentClimates = (climates: Uint8Array): ReadonlySet<string> => {
  const seen = new Set<string>();
  for (const idx of new Set(climates)) seen.add(climateAt(idx));
  return seen;
};

const weatherPresetsForClimates = (present: ReadonlySet<string>) =>
  Object.values(WORLD_WEATHER_PRESETS).filter((preset) =>
    preset.climates.some((climate) => present.has(climate)),
  );

interface WorldAmbienceFeatures {
  readonly rivers: readonly WorldRiver[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly shoreMasks: ShoreMasks;
  readonly boulevards: readonly BoulevardSection[];
}

interface LivingWorldResult {
  readonly worldState: WorldLivingState;
  readonly ambience: WorldAmbienceWire;
}

/**
 * Emits day/night time stages derived from the authored atmosphere, the weather presets
 * whose climates occur in the compiled world, declared-only night lights, the life of its
 * settlements, and the closed declarative `ambience` section.
 */
export const compileLivingWorldState = (
  look: ResolvedLook,
  ambient: ResolvedWorldAmbient,
  ambienceRules: ResolvedWorldAmbience,
  walk: VillageWalkContext,
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
  scatters: readonly WorldScatterInstance[],
  features: WorldAmbienceFeatures,
  caves: readonly WorldCompiledCave[] = [],
  structures?: Readonly<Record<string, WorldStructureRef>>,
): LivingWorldResult => {
  const { settlements, heightfield } = walk;
  const present = presentClimates(heightfield.climates);
  const weatherPresets = weatherPresetsForClimates(present);
  const { buildingsBySettlement, interiorLights, sunlitRooms } = collectStructureLighting(
    settlements,
    structures,
  );
  const life = compileWorldLife(
    walk,
    buildingsBySettlement,
    ambient,
    pois,
    scatters,
    sunlitRooms,
    weatherPresets,
  );
  const ambience = collectWorldAmbience({
    ambience: ambienceRules,
    heightfield,
    settlements,
    buildingsBySettlement,
    pois,
    scatters,
    rivers: features.rivers,
    waterfalls: features.waterfalls,
    shoreMasks: features.shoreMasks,
    boulevards: features.boulevards,
    caves,
    animals: life?.animals ?? [],
    weatherPresets,
  });
  const subterraneanLights = collectCaveSubterraneanLights(caves);
  const isModernUrban = settlements.some((s) => s.regime === 'modern_urban');
  const policy = { urbanStageLighting: isModernUrban };
  const worldState: WorldLivingState = {
    ...policy,
    defaultStage: look.anchorStage,
    timeStages: deriveTimeStages(look, policy.urbanStageLighting),
    weatherPresets,
    nightLights: collectDeclaredNightLights(settlements, pois, landmarks),
    ...(interiorLights.length ? { interiorLights } : {}),
    ...(subterraneanLights.length > 0 ? { subterraneanLights } : {}),
    ...(isModernUrban ? { atmosphereProfile: 'modern_urban' as const, maxPointLights: 24 } : {}),
    ...(life ? { life } : {}),
  };
  return { worldState, ambience };
};
