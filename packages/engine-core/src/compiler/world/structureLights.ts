import { worldLightFixtures } from '../../../../library/sdk/spec/lightFixtures';
import { collectStructureLights } from '../structure/mesh/lighting';
import { describeBlockState } from '../structure/tiles/blocks';
import type {
  WorldCompiledSettlement,
  WorldNightLight,
  WorldCompiledPlacement,
  WorldStructureRef,
} from './contract';
import type { WorldLightEnclosure } from './contractWorldEnv';
import { buildingLightEffects } from './fixtureLights';
import { placementWorldPoint } from './footprint';
import {
  indexLightEnclosures,
  placedLightEnclosure,
  placedBox,
  roomFrameBox,
  type StructureGrid,
} from './lightEnclosure';
import { placementRoofY, stackedPlacements } from './village/towerStack';

import { type RoofedBuilding } from './village/life';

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
  regime: WorldCompiledSettlement['regime'],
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
      ...buildingLightEffects(light.kind, regime),
      ...(enclosure ? { enclosure } : {}),
    });
  }
};

/** Stamp every rendered module, but keep one life and ambience record per building. */
export const collectStructureLighting = (
  settlements: readonly Pick<WorldCompiledSettlement, 'name' | 'regime' | 'placements'>[],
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
      placeStructureLights(prefix, placement, lights, interiorLights, settlement.regime);
      appendSunlitRooms(sunlitRooms, placement, grid);
    }
  }
  return { buildingsBySettlement, interiorLights, sunlitRooms };
};
