import { testStructureCatalog } from '../support/look';
import { cell } from './blocks';

import type { StructureGrid } from '../../src/compiler/structure/contract';
import type { LitBuilding } from '../../src/compiler/world/village/contract';
import { publishReadonly } from '../../src/readonlyBuffer';

export const smokeBuilding = (
  alias: string,
  x: number,
  role: string | undefined,
  width: number,
): LitBuilding => {
  const voxels = new Int32Array(5 ** 3);
  const span = (width - 1) / 2;
  if (width > 0)
    for (let z = 2 - span; z <= 2 + span; z++)
      for (let x = 2 - span; x <= 2 + span; x++) voxels[(3 * 5 + z) * 5 + x] = 1;
  const grid: StructureGrid = {
    id: alias,
    trim: testStructureCatalog.trim,
    dataVersion: 1,
    density: 1,
    seed: 1,
    size: [5, 5, 5],
    states: ['minecraft:air', 'minecraft:stone'].map(cell),
    voxels: publishReadonly(voxels),
    customTags: Array.from({ length: voxels.length }, () => null),
    customPlacements: [],
    floors: [],
    rooms: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: width > 0 ? 1 : 0,
    ...(width > 0 ? { chimneyTops: [[2, 3, 2]] as const } : {}),
    semanticStats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  };
  return {
    grid,
    placement: {
      settlement: 'fixtures',
      alias,
      structure: alias,
      building: { tags: role ? [role] : [] },
      position: [x, 10, x],
      facingDeg: 0,
      padElevation: 10,
      footprint: [5, 5],
      maxClearanceDelta: 0,
    },
    lights: [
      {
        id: 'fire',
        position: [0, 1, 0],
        kind: 'hearth',
        radius: 3,
        intensity: 1,
        color: '#ffffff',
      },
    ],
  };
};
