import type {
  InteriorPropKind,
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorVolumeSpec,
} from '../../src/compiler/structure/interior/contract';
import { facingOccupancyFor } from '../../src/compiler/structure/interior/facingEnv';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';

import { planPropPlacements } from '../../src/compiler/structure/interior/groupPlacement';
import { boxProfile, structureOf } from './interior';

export const makeRoom = (
  props: readonly InteriorPropSpec[],
  volumes: readonly InteriorVolumeSpec[] = [],
): InteriorRoomInput => ({
  room_id: 'r1',
  kind: 'living',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: { floor_pattern: 'plank', baseboard: 'none', wainscot: 'none', ceiling: 'flat' },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [{ id: 'door_s', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] }],
  volumes,
  props,
  stories: [],
  draperies: [],
  seed: 7,
});

export const propAt = (
  id: string,
  x: number,
  z: number,
  kind?: InteriorPropKind,
): InteriorPropSpec => ({
  id,
  ...(kind
    ? { kind }
    : { asset_alias: 'blocker', profile: boxProfile(1, 0.75), material: 'wood' as const }),
  at: [x, 1, z],
  size: [1, 1],
  facing: 'north',
  facing_explicit: true,
});

/** Reachable floor grid matching facingSolver cell-openness (every empty in-bounds cell is open). */
export const openGridOf = (room: InteriorRoomInput) => {
  const structure = structureOf(room);
  const { bounds, partitionCells } = structure;
  const index = facingOccupancyFor(room.props);
  const reachable = new Set<number>();
  for (let z = bounds.z0; z <= bounds.z1; z += 1) {
    for (let x = bounds.x0; x <= bounds.x1; x += 1) {
      const key = packCellKey(x, z);
      if (!partitionCells.has(key) && !index.atCell(x, z, bounds.floorY, '')) {
        reachable.add(key);
      }
    }
  }
  const open = (x: number, z: number): boolean => reachable.has(packCellKey(x, z));
  return {
    structure,
    grid: {
      bounds,
      partitionCells,
      gridSolids: structure.gridSolids,
      unsupportedFloor: structure.unsupportedFloor,
      floorSupports: structure.floorSupports,
      reachable,
    },
    open,
  };
};

export const placedProps = (
  room: InteriorRoomInput,
  props: readonly InteriorPropSpec[],
  structure: ReturnType<typeof structureOf>,
): readonly InteriorPropSpec[] => {
  const plan = planPropPlacements(props, room, structure);
  if (plan.kind !== 'placed') throw new Error(plan.prop.id);
  return props.map((prop) => plan.specs.get(prop)!);
};
