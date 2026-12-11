import { round2 } from '@ashfox/internal-contracts';
import type { WorldAmbienceWire } from '../../../../../library/sdk/spec/ambience';
import type { ResolvedLook } from '../../../../../library/sdk/spec/look';
import { structureFrameOffset } from '../structure/meta/frame';
import { computeStructureLighting } from '../structure/mesh/lighting';
import { describeBlockState } from '../structure/tiles/blocks';
import type { Vec3 } from '../../model/identity';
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
import type { WorldSunShaft } from './contractWorldEnv';
import {
  buildPropGlowLight,
  buildUrbanNightLight,
  resolveUrbanNightLightProfile,
} from './fixtureLights';
import { placementWorldDirection, placementWorldPoint } from './footprint';
import { lightEnclosure, placedBox, roomFrameBox, type StructureGrid } from './lightEnclosure';
import { collectCaveSubterraneanLights } from './subExtras';
import { compileWorldLife } from './village/life';
import { isWorldPropAsset, propSpecOf } from './village/propCatalog';
import { collectWorldAmbience, type LitBuilding } from './village/ambient';
import type { BoulevardSection } from './village/boulevard/contract';
import type { ShoreMasks } from './village/shorePaths';
import type { WorldWalkContext } from './walkability';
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
      fixture: 'accent',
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
      fixture: 'beacon',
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

const INWARD: Readonly<Record<string, Vec3>> = {
  north: [0, 0, 1],
  south: [0, 0, -1],
  east: [-1, 0, 0],
  west: [1, 0, 0],
};

const appendSunShafts = (
  shafts: WorldSunShaft[],
  placement: WorldCompiledPlacement,
  grid: StructureGrid,
): void => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const point = ([x, y, z]: Vec3) => placementWorldPoint(placement, [x + dx, y + dy, z + dz]);
  for (const room of grid.interiors ?? []) {
    const walls = new Map(room.input.openings.map((opening) => [opening.id, opening.wall]));
    const { min, max: roomMax } = placedBox(placement, roomFrameBox(grid, room));
    const roomMin: Vec3 = [min[0], min[1] + 1, min[2]];
    for (const shaft of room.sun_shafts) {
      const wall = walls.get(shaft.opening_id);
      if (!wall) continue;
      const [a, b, c, d] = shaft.corners;
      shafts.push({
        corners: [point(a), point(b), point(c), point(d)],
        inward: placementWorldDirection(placement, INWARD[wall]!),
        roomMin,
        roomMax,
        alpha: shaft.alpha_top,
      });
    }
  }
};

const localStructureLights = (ref: WorldStructureRef): LitBuilding['lights'] => {
  if (!ref.grid) return [];
  const blocks = ref.blockDescriptors ?? ref.grid.states.map(describeBlockState);
  return computeStructureLighting(ref.grid, blocks).lights;
};

/** Flame flicker of a structure light by kind; modern urban settlements hold every light steady. */
const STRUCTURE_LIGHT_FLICKER: Readonly<Record<string, number>> = {
  hearth: 0.1,
  torch: 0.045,
  emissive_prop: 0.045,
};

const placeStructureLights = (
  prefix: string,
  { placement, grid, lights: descriptors }: LitBuilding,
  out: WorldNightLight[],
  modernUrban: boolean,
): void => {
  for (const light of descriptors) {
    const key = light.kind === 'hearth';
    const enclosure = lightEnclosure(grid, placement, light.position);
    const flicker = modernUrban ? 0 : (STRUCTURE_LIGHT_FLICKER[light.kind] ?? 0);
    out.push({
      id: `${prefix}/${light.id}`,
      sourceKind: 'building',
      fixture: 'interior',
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

/** Finds the compiled buildings of a settlement, lighting each distinct structure once. */
const createBuildingIndex = (
  settlements: readonly WorldCompiledSettlement[],
  structures: Readonly<Record<string, WorldStructureRef>> | undefined,
): ReadonlyMap<string, readonly LitBuilding[]> => {
  const localLights = new Map<WorldStructureRef, LitBuilding['lights']>();
  return new Map(
    settlements.map((s) => [
      s.name,
      s.placements.flatMap((placement) => {
        const ref = structures?.[placement.structure];
        if (!ref?.grid) return [];
        const lights = localLights.get(ref) ?? localStructureLights(ref);
        localLights.set(ref, lights);
        return [{ placement, grid: ref.grid, lights }];
      }),
    ]),
  );
};

const collectStructureLighting = (
  settlements: readonly WorldCompiledSettlement[],
  buildingsBySettlement: ReturnType<typeof createBuildingIndex>,
): Pick<WorldLivingState, 'interiorLights' | 'sunShafts'> => {
  const interiorLights: WorldNightLight[] = [];
  const sunShafts: WorldSunShaft[] = [];
  for (const settlement of settlements) {
    const modernUrban = settlement.regime === 'modern_urban';
    for (const building of buildingsBySettlement.get(settlement.name) ?? []) {
      const prefix = `${settlement.name}/${building.placement.alias}`;
      placeStructureLights(prefix, building, interiorLights, modernUrban);
      appendSunShafts(sunShafts, building.placement, building.grid);
    }
  }
  return {
    ...(interiorLights.length ? { interiorLights } : {}),
    ...(sunShafts.length ? { sunShafts } : {}),
  };
};

const presentClimates = (climates: Uint8Array): ReadonlySet<string> => {
  const seen = new Set<string>();
  for (const idx of new Set(climates)) seen.add(climateAt(idx));
  return seen;
};

interface WorldAmbienceFeatures {
  readonly rivers: readonly WorldRiver[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly shoreMasks: ShoreMasks;
  readonly boulevards: readonly BoulevardSection[];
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
  walk: WorldWalkContext,
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
  scatters: readonly WorldScatterInstance[],
  features: WorldAmbienceFeatures,
  caves: readonly WorldCompiledCave[] = [],
  structures?: Readonly<Record<string, WorldStructureRef>>,
): { readonly worldState: WorldLivingState; readonly ambience: WorldAmbienceWire } => {
  const { settlements, heightfield } = walk;
  const present = presentClimates(heightfield.climates);
  const buildingsBySettlement = createBuildingIndex(settlements, structures);
  const weatherPresets = Object.values(WORLD_WEATHER_PRESETS).filter((w) =>
    w.climates.some((c) => present.has(c)),
  );
  const structureLighting = collectStructureLighting(settlements, buildingsBySettlement);
  const life = compileWorldLife(
    walk,
    buildingsBySettlement,
    ambient,
    pois,
    scatters,
    structureLighting.sunShafts,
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
  const worldState: WorldLivingState = {
    defaultStage: look.anchorStage,
    timeStages: deriveTimeStages(look, isModernUrban),
    weatherPresets,
    nightLights: collectDeclaredNightLights(settlements, pois, landmarks),
    ...structureLighting,
    ...(subterraneanLights.length > 0 ? { subterraneanLights } : {}),
    ...(isModernUrban ? { atmosphereProfile: 'modern_urban' as const, maxPointLights: 24 } : {}),
    ...(life ? { life } : {}),
  };
  return { worldState, ambience };
};
