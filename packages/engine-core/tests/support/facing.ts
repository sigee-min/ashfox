import type {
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

export const socketModel = (
  schema: 'std.sit' | 'std.station',
  width = 1,
  depth = 1,
  access: NonNullable<InteriorPropSpec['profile']>['access'] = [],
) => ({
  asset_alias: schema,
  material: 'wood' as const,
  profile: {
    ...boxProfile(width, 1, depth),
    bounds: { min: [-width / 2, 0, -depth / 2] as const, max: [width / 2, 1, depth / 2] as const },
    footprint: [[-width / 2, -depth / 2, width / 2, depth / 2] as const],
    access,
    id: schema,
    sockets: [
      {
        schema,
        id: 'use',
        space: '3d' as const,
        position: [0, 8, 0] as const,
        normal: [0, 0, -1] as const,
        rotation: [0, 0, 0] as const,
        props: { height_offset: 0.5, station_kind: 'work' },
      },
    ],
  },
});
export const propAt = (
  id: string,
  x: number,
  z: number,
  schema?: 'std.sit' | 'std.station',
): InteriorPropSpec => ({
  id,
  ...(schema
    ? socketModel(schema)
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

export const diningSeats = (table: InteriorPropSpec, count: number): InteriorPropSpec[] => {
  const [w, d] = table.size!;
  const [x, y, z] = table.at;
  const sideways = table.facing === 'east' || table.facing === 'west';
  const [width, depth] = sideways ? [d, w] : [w, d];
  const seats: InteriorPropSpec[] = [];
  const add = (cx: number, cz: number, facing: InteriorPropSpec['facing']) =>
    seats.push({
      ...socketModel('std.sit'),
      id: table.id + ':chair_' + seats.length,
      size: [1, 1],
      zone_id: table.zone_id,
      group_id: table.group_id,
      at: [cx, y, cz],
      facing,
      facing_explicit: true,
      at_explicit: true,
    });
  for (let j = 0; j < w; j++) {
    if (sideways) {
      add(x - 1, z + j, 'east');
      add(x + width, z + j, 'west');
    } else {
      add(x + j, z - 1, 'south');
      add(x + j, z + depth, 'north');
    }
  }
  if (sideways) {
    add(x, z - 1, 'south');
    add(x, z + depth, 'north');
  } else {
    add(x - 1, z, 'east');
    add(x + width, z, 'west');
  }
  return seats.slice(0, count);
};
