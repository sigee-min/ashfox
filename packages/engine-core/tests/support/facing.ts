import type {
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorVolumeSpec,
} from '../../src/compiler/structure/interior/contract';
import {
  FacingIndex,
  type InteriorAccessContext,
} from '../../src/compiler/structure/interior/facingSolver';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';
import { planPropPlacements } from '../../src/compiler/structure/interior/solverPlace';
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
  const index = new FacingIndex(room.props);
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
  const ctx: InteriorAccessContext = {
    env: {
      room,
      bounds,
      partitionCells,
      gridSolids: structure.gridSolids,
      unsupportedFloor: structure.unsupportedFloor,
      floorSupports: structure.floorSupports,
    },
    props: room.props ?? [],
    index,
    reachable,
  };
  return { structure, grid: ctx, open };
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

import assert from 'node:assert/strict';

import { hashSeed01 } from '../../src/compiler/structure/interior/zoneRect';
import {
  propFitsBounds,
  propFootprintCoords,
} from '../../src/compiler/structure/interior/propFootprint';
import {
  DIRS_4,
  isCellBlockedAt,
  propSpanY,
  resolveZoneRect,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
} from '../../src/compiler/structure/interior/zoneRect';

export const referenceFallbackPlacement = (
  spec: InteriorPropSpec,
  room: InteriorRoomInput,
  occupied: OccupiedMap,
  stairCells: ReadonlyOccupiedMap,
): {
  readonly placement: readonly [number, number] | undefined;
  readonly candidates: readonly [number, number, number][];
} => {
  const bounds = resolveZoneRect(room, spec.zone_id);
  const span = propSpanY(spec);
  const [sx, sz] = [Math.round(spec.at[0]), Math.round(spec.at[2])];
  const candidates: [number, number, number][] = [];
  for (let z = bounds.z0; z <= bounds.z1; z += 1) {
    for (let x = bounds.x0; x <= bounds.x1; x += 1) {
      if (!propFitsBounds(spec, x, z, bounds)) continue;
      const coords = propFootprintCoords(spec, x, z, bounds);
      const blocked = coords.some(([cx, cz]) => {
        const k = packCellKey(cx, cz);
        return isCellBlockedAt(stairCells, k, span) || isCellBlockedAt(occupied, k, span);
      });
      if (blocked) continue;
      // The profile fixture faces south and has one front approach.
      if (spec.profile?.access.length)
        assert.deepEqual([spec.facing, spec.profile.access], ['south', ['north']]);
      const hasOpen = (spec.profile?.access.length ? [[0, 1] as const] : DIRS_4).some(
        ([dx, dz]) => {
          const [nx, nz] = [x + dx, z + dz];
          if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) return false;
          return !isCellBlockedAt(occupied, packCellKey(nx, nz), span);
        },
      );
      const pen = spec.profile?.access.length ? (hasOpen ? 0 : 120) : hasOpen ? 0 : 25;
      const dist =
        Math.abs(x - sx) +
        Math.abs(z - sz) +
        pen +
        hashSeed01(room.seed, `${spec.id}:${x},${z}`) * 0.1;
      candidates.push([dist, x, z]);
    }
  }
  candidates.sort((a, b) => a[0] - b[0]);
  return {
    placement: candidates.length > 0 ? [candidates[0]![1], candidates[0]![2]] : undefined,
    candidates,
  };
};

export const makeBeamedRoom = (
  props: readonly InteriorPropSpec[],
  volumes: readonly InteriorVolumeSpec[] = [],
): InteriorRoomInput => ({
  ...makeRoom(props, volumes),
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'beamed',
  },
  seed: 42,
});
export const suiteHall = `ashfox 1
structure suite_hall {
  import "std/structure/arrangement/groups" as groups;
  import "std/asset/furniture/fireplace" as f_fireplace;
  import "std/asset/furniture/parlor_sofa" as f_parlor_sofa;
  import "std/asset/furniture/oak_chair" as f_oak_chair;
  import "std/asset/furniture/counter" as f_counter;
  import "std/asset/furniture/tap_stool" as f_tap_stool;
  import "std/asset/furniture/writing_desk" as f_writing_desk;
  import "std/asset/furniture/desk_lamp" as f_desk_lamp;
  import "std/asset/furniture/wardrobe" as f_wardrobe;
  import "std/asset/furniture/single_bed" as f_single_bed;
  import "std/asset/furniture/nightstand" as f_nightstand;
  import "std/asset/furniture/chandelier" as f_chandelier;
  density = 2;
  seed = 101;
  size = (18b, 10b, 18b);
  palette {
    stone = stone_bricks;
    oak = oak_planks;
    plaster = white_terracotta;
    log = dark_oak_log(axis = y);
    beam = dark_oak_log(axis = x);
    stair = dark_oak_stairs;
    ridge = dark_oak_slab(type = bottom);
    glass = glass_pane;
    sill = spruce_slab(type = top);
    shutter = spruce_trapdoor(facing = south, half = bottom, open = true);
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  floor ground {
    at = 0b;
    height = 6b;
    room great_room {
      from = (1b, 1b); size = (15b, 14b); kind = tavern; plinth = stone; floor = oak; wall = plaster; frame = log; ceiling = oak;
      interior {
        dna { arch = rustic; mood = warm_hearth; }
        architecture { floor_pattern = herringbone; baseboard = trim; wainscot = paneled; ceiling = beamed; }
        alcove hearth_niche { kind = display; wall = north; size = (2, 2); }
        place lounge_nw { asset = f_fireplace; group = groups.HearthLounge; at = (4, 1, 3); facing = south; }
        place sofa { asset = f_parlor_sofa; at = (4,1,6); facing = north; }
        platform bar_dais {
          on = east; size = (4, 5); height = 0.25b; step_facing = west;
          place main_bar { asset = f_counter; group = groups.BarSeating; facing = west; }
        }
        place desk_sw { asset = f_writing_desk; group = groups.StudyNook; at = (4, 1, 11); facing = north; }
        place guest_bed { asset = f_single_bed; group = groups.BedroomSuite; at = (11, 1, 3); facing = south; }
        place wardrobe { asset = f_wardrobe; at = (13,1,3); facing = south; }
        scatter bedside { query = { all = [desk_lamp]; }; on = "guest_bed:0:0"; count = 1; }
        place room_lamp { asset = f_chandelier; }
        sun_shaft { enabled = true; sun_dir = (0.35, -0.72, 0.58); intensity = 0.45; shaft_length = 4.5; }
      }
    }
    facade great_room.south {
      door { at = center; size = (1b, 2b); block = door; frame = log; lintel = beam; }
      window { symmetric = 2b; size = (2b, 2b); y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
    facade great_room.north {
      window { symmetric = 2b; size = (2b, 2b); y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
    facade great_room_sides {
      on = [great_room.east, great_room.west];
      window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
  }
  roof { on = great_room; style = gable; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = plaster; under_eave = true; }
}`;
