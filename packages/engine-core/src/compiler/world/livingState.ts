import { round2 } from '@ashfox/internal-contracts';
import type { WorldAmbienceWire } from '../../../../library/sdk/spec/ambience';
import { worldLightFixtures } from '../../../../library/sdk/spec/lightFixtures';
import type { ResolvedLook } from '../../../../library/sdk/spec/look';
import { createLazyValue } from '../../lazy';
import type { WorldClimate } from '../../project/world/contract';
import type { StructureGrid } from '../structure/contract';
import { collectStructureLights } from '../structure/mesh/lighting';
import { describeBlockState } from '../structure/tiles/blocks';
import {
  deriveTimeStages,
  type ResolvedWorldAmbience,
  type ResolvedWorldAmbient,
} from './ambientDesign';
import type {
  BoulevardSection,
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledPlacement,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldLightEnclosure,
  WorldLivingState,
  WorldNightLight,
  WorldRiver,
  WorldScatterInstance,
  WorldStructureRef,
  WorldWaterfall,
} from './contract';
import {
  indexLightEnclosures,
  placedBox,
  placedLightEnclosure,
  placementWorldPoint,
  roomFrameBox,
} from './footprint';
import { collectCaveSubterraneanLights } from './subterranean';
import {
  collectAmbientEmitters,
  collectWorldAmbience,
  pickWorldAmbientPresets,
} from './village/ambient';
import type { FixtureCatalog } from './contract';
import { buildingLightEffects } from './village/dressing';
import {
  buildPropGlowLight,
  buildUrbanNightLight,
  fixtureSpecOf,
  resolveUrbanNightLightProfile,
} from './village/fixtures';
import type { ShoreMasks } from './village/lanes';
import {
  birdsOver,
  type LifeThemes,
  lifeSites,
  planAnimals,
  planResidents,
  planVehicles,
  type RoofedBuilding,
} from './village/life';
import { createVillageWalk, type VillageWalkContext } from './village/nav';
import { placementRoofY, stackedPlacements } from './village/contract';

const appendSettlementLights = (
  fixtures: FixtureCatalog,
  s: WorldCompiledSettlement,
  lights: WorldNightLight[],
): void => {
  for (const prop of s.village?.props ?? []) {
    if (!prop.emitsLight) continue;
    const id = `light_${s.name}_${prop.id}`;
    const urban = resolveUrbanNightLightProfile(fixtures, prop.asset, prop.position, prop.id);
    lights.push(urban ? buildUrbanNightLight(id, prop, urban) : buildPropGlowLight(id, prop));
  }
};

const accentFixture = worldLightFixtures.require('accent').id;

const appendModelLights = (
  lights: WorldNightLight[],
  fixtures: FixtureCatalog,
  prop: WorldCompiledPoi | WorldScatterInstance,
  key: string,
) => {
  const { position, scale } = prop;
  const facingDeg = 'rotationY' in prop ? (prop.rotationY * 180) / Math.PI : prop.facingDeg;
  for (const {
    id,
    position: [x, y, z],
    color,
  } of fixtureSpecOf(fixtures, prop.asset)?.lights ?? []) {
    lights.push({
      id: 'light_' + key + '_' + id,
      sourceKind: 'poi',
      fixture: accentFixture,
      position: placementWorldPoint({ position, facingDeg }, [x * scale, y * scale, z * scale]),
      color,
      radius: 10,
      intensity: 1.1,
    });
  }
};

const appendLandmarkAndPoiLights = (
  fixtures: FixtureCatalog,
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
  lights: WorldNightLight[],
): void => {
  for (const poi of pois) {
    appendModelLights(lights, fixtures, poi, 'poi_' + poi.name);
    if (!fixtureSpecOf(fixtures, poi.asset)?.emitsLight) continue;
    const urban = resolveUrbanNightLightProfile(fixtures, poi.asset, poi.position, poi.name);
    if (urban) {
      lights.push(buildUrbanNightLight(`light_poi_${poi.name}`, poi, urban));
      continue;
    }
    lights.push({
      id: `light_poi_${poi.name}`,
      sourceKind: 'poi',
      fixture: accentFixture,
      position: [poi.position[0], poi.position[1] + 2.2 * poi.scale, poi.position[2]],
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
  fixtures: FixtureCatalog,
  scatters: readonly WorldScatterInstance[],
  settlements: readonly WorldCompiledSettlement[],
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
): readonly WorldNightLight[] => {
  const lights: WorldNightLight[] = [];
  for (const s of settlements) appendSettlementLights(fixtures, s, lights);
  appendLandmarkAndPoiLights(fixtures, pois, landmarks, lights);
  scatters.forEach((p, index) => appendModelLights(lights, fixtures, p, 'scatter_' + index));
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

const localStructureLights = (ref: WorldStructureRef & { readonly grid: StructureGrid }) => {
  const { grid, emissiveAliases } = ref;
  const blocks = ref.blockDescriptors ?? grid.states.map(describeBlockState);
  const lights = collectStructureLights(grid, blocks, emissiveAliases);
  if (!lights.length) return [];
  const enclosure = indexLightEnclosures(grid);
  return lights.map((light) => ({ ...light, box: enclosure(light.position) }));
};

const placeStructureLights = (
  prefix: string,
  placement: WorldCompiledPlacement,
  descriptors: ReturnType<typeof localStructureLights>,
  out: WorldNightLight[],
  theme: WorldCompiledSettlement['theme'],
): void => {
  for (const light of descriptors) {
    const enclosure = light.box && placedLightEnclosure(placement, light.box);
    out.push({
      id: `${prefix}/${light.id}`,
      sourceKind: 'building',
      fixture: worldLightFixtures.require('interior').id,
      position: placementWorldPoint(placement, light.position),
      color: light.color,
      intensity: light.intensity,
      radius: light.radius,
      ...buildingLightEffects(light.kind, theme),
      ...(enclosure ? { enclosure } : {}),
    });
  }
};

/** Stamp every rendered module, but keep one life and ambience record per building. */
export const collectStructureLighting = (
  settlements: readonly Pick<WorldCompiledSettlement, 'name' | 'theme' | 'placements'>[],
  structures: Readonly<Record<string, WorldStructureRef>> | undefined,
) => {
  const cache = new Map<WorldStructureRef, ReturnType<typeof localStructureLights>>();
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
      let lights = cache.get(ref);
      if (!lights) {
        lights = localStructureLights(ref);
        cache.set(ref, lights);
      }
      if (bases.has(placement))
        buildings.push({ placement, grid, lights, roofY: placementRoofY(placement, structures) });
      const prefix = `${settlement.name}/${placement.alias}`;
      placeStructureLights(prefix, placement, lights, interiorLights, settlement.theme);
      appendSunlitRooms(sunlitRooms, placement, grid);
    }
  }
  return { buildingsBySettlement, interiorLights, sunlitRooms };
};

const weatherPresetsForClimates = (
  present: ReadonlySet<WorldClimate>,
  ambient: ResolvedWorldAmbient,
): WorldLivingState['weatherPresets'] =>
  [...ambient.weather.values()]
    .map(({ profile }) => profile)
    .filter((preset) => preset.climates.some((climate) => present.has(climate)));

interface WorldAmbienceFeatures {
  readonly themes?: import('./village/life').LifeThemes;
  readonly presentClimates: ReadonlySet<WorldClimate>;
  readonly rivers: readonly WorldRiver[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly shoreMasks: ShoreMasks;
  readonly steadyLights?: boolean;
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
const compileWorldLife = (
  walkCtx: VillageWalkContext,
  buildingsBySettlement: ReadonlyMap<string, readonly RoofedBuilding[]>,
  ambient: ResolvedWorldAmbient,
  pois: readonly WorldCompiledPoi[],
  scatters: readonly WorldScatterInstance[],
  sunlitRooms: readonly WorldLightEnclosure[] = [],
  weatherPresets: WorldLivingState['weatherPresets'] = [],
  themes?: LifeThemes,
  sections: readonly BoulevardSection[] = [],
) => {
  const remaining = new Map(themes && [...themes.life].map(([t, life]) => [t, life.budget]));
  const parts = lifeSites(walkCtx.settlements, sections, themes).map((s) => {
    const binding = s.theme && themes?.life.get(s.theme);
    const budget = s.theme && remaining.get(s.theme);
    const getWalk =
      'section' in s ? undefined : createLazyValue(() => createVillageWalk(walkCtx, s));
    const residents = planResidents(s, getWalk, walkCtx.fixtures, budget);
    if (s.theme && budget !== undefined) remaining.set(s.theme, budget - residents.length);
    return {
      residents,
      animals: 'section' in s ? [] : planAnimals(s, getWalk!),
      flocks: birdsOver(s, buildingsBySettlement.get(s.name) ?? [], binding?.flock),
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
    residentModels: [...new Set(residents.map((r) => r.model))].sort(),
    animals: parts.flatMap((p) => p.animals),
    flocks: parts.flatMap((p) => p.flocks),
    ...(vehicles.length > 0 ? { vehicles } : {}),
  };
};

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
  lighting = collectStructureLighting(walk.settlements, undefined),
): LivingWorldResult => {
  const { settlements, heightfield } = walk;
  const weatherPresets = weatherPresetsForClimates(features.presentClimates, ambient);
  const { buildingsBySettlement, interiorLights, sunlitRooms } = lighting;
  const life = compileWorldLife(
    walk,
    buildingsBySettlement,
    ambient,
    pois,
    scatters,
    sunlitRooms,
    weatherPresets,
    features.themes,
    features.boulevards,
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
  const isModernUrban =
    features.steadyLights === true || settlements.some((s) => s.theme?.features.steady_lights);
  const policy = { urbanStageLighting: isModernUrban };
  const worldState: WorldLivingState = {
    ...policy,
    defaultStage: look.anchorStage,
    timeStages: deriveTimeStages(look, policy.urbanStageLighting),
    weatherPresets,
    nightLights: collectDeclaredNightLights(walk.fixtures, scatters, settlements, pois, landmarks),
    ...(interiorLights.length ? { interiorLights } : {}),
    ...(subterraneanLights.length > 0 ? { subterraneanLights } : {}),
    ...(isModernUrban ? { maxPointLights: 24 } : {}),
    ...(life ? { life } : {}),
  };
  return { worldState, ambience };
};
