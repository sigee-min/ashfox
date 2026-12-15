import { testStructureCatalog } from '../support/look';
import { compileFurnishedRoom } from '../support/camera';
import {
  interactionForAnchor,
  mountAnchors,
} from '../../src/compiler/structure/interior/instanceHooks';
import { socketModel } from '../support/facing';

import assert from 'node:assert/strict';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import type {
  InteriorRoomInput,
  InteriorSubVoxelIR,
  PlayableInteriorMeta,
} from '../../src/compiler/structure/interior/contract';

import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';

import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';
import { boxProfile, testStructure, solidsOf } from '../support/interior';

const makeRoomAndAudit = (
  props: NonNullable<InteriorRoomInput['props']>,
  extraVolumes: InteriorRoomInput['volumes'] = [],
) => {
  const room: InteriorRoomInput = {
    room_id: 'test_room',
    kind: 'living',
    style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
    architecture: {
      floor_pattern: 'plank',
      baseboard: 'trim',
      wainscot: 'paneled',
      ceiling: 'beamed',
    },
    bounds_from: [0, 0, 0],
    bounds_to: [9, 5, 9],
    openings: [{ id: 'door_1', kind: 'door', wall: 'south', from: [4, 1, 9], to: [4, 2, 9] }],
    volumes: extraVolumes,
    props,
    stories: [],
    draperies: [],
    seed: 1,
  };
  const compiled = compileInteriorProps(props);
  const circulation = buildCirculationSnapshot(
    room,
    testStructure(room, []),
    [],
    compiled.custom_mounts,
  );
  const ir: InteriorSubVoxelIR = {
    room_id: room.room_id,
    units_per_block: 16,
    boxes: [],
    clear_path_cells: circulation.clear_path_cells,
    corbel_blocked_cells: [],
  };
  const meta: PlayableInteriorMeta = {
    schema_version: 1,
    room_id: room.room_id,
    acoustic_space: 'timber_room',
    hooks: mountAnchors(room, compiled.custom_mounts).anchors.flatMap(interactionForAnchor),
    clear_path_cells: circulation.clear_path_cells,
    walkable_ratio: circulation.walkable_ratio,
  };
  return evaluateInteriorAudit(testStructureCatalog, {
    room,
    ir,
    mounts: compiled.custom_mounts,
    circulation,
    solids: solidsOf(room),
    sunShafts: [],
    playableMeta: meta,
  });
};

const gate = (rep: ReturnType<typeof evaluateInteriorAudit>, id: string) =>
  rep.hard_gates.find((g) => g.id === id)!;

const testSemanticHardGates = (): void => {
  // 1. chair_facing_wall
  const wallChairRep = makeRoomAndAudit([
    {
      id: 'bad_chair',
      ...socketModel('std.sit', 1, 1),
      at: [1, 1, 1],
      facing: 'north',
      facing_explicit: true,
    },
  ]);
  const wallGate = gate(wallChairRep, 'chair_facing_wall');
  assert.equal(wallGate.passed, false);
  assert.ok(wallGate.message.includes('bad_chair'));
  assert.ok(wallChairRep.score <= 45);

  // 2. backwards_wall_furniture
  const backShelfRep = makeRoomAndAudit([
    {
      id: 'bad_shelf',
      asset_alias: 'shelf',
      material: 'wood',
      profile: { ...boxProfile(2, 28 / 16), access: ['north'] },
      against: 'wall',
      at: [1, 1, 1],
      size: [2, 1],
      facing: 'north',
      facing_explicit: true,
    },
  ]);
  const backGate = gate(backShelfRep, 'backwards_wall_furniture');
  assert.equal(backGate.passed, false);
  assert.ok(backGate.message.includes('bad_shelf'));

  // 3. blocked_seat_entry
  const trappedSeatRep = makeRoomAndAudit([
    {
      id: 'boxed_chair',
      ...socketModel('std.sit', 1, 1),
      at: [1, 1, 1],
      facing: 'east',
      facing_explicit: true,
    },
    {
      id: 'blocker_tbl',
      ...socketModel('std.station', 1, 1),
      at: [2, 1, 1],
      size: [1, 1],
      facing: 'west',
      facing_explicit: true,
    },
    {
      id: 'blocker_cab',
      asset_alias: 'block',
      profile: boxProfile(1, 1.5),
      material: 'wood',
      at: [1, 1, 2],
      size: [1, 1],
      facing: 'east',
      facing_explicit: true,
    },
  ]);
  const seatGate = gate(trappedSeatRep, 'blocked_seat_entry');
  assert.equal(seatGate.passed, false);
  assert.ok(seatGate.message.includes('boxed_chair'));

  // 4. blocked_station_access
  const blockedStationRep = makeRoomAndAudit([
    {
      id: 'bar_c',
      ...socketModel('std.station', 2, 1, ['north']),
      at: [1, 1, 1],
      size: [2, 1],
      facing: 'south',
      facing_explicit: true,
    },
    {
      id: 'wall_blk',
      asset_alias: 'block',
      profile: boxProfile(2, 1.5),
      material: 'wood',
      at: [1, 1, 2],
      size: [2, 1],
      facing: 'south',
      facing_explicit: true,
    },
  ]);
  const stationGate = gate(blockedStationRep, 'blocked_station_access');
  assert.equal(stationGate.passed, false);
  assert.ok(stationGate.message.includes('bar_c'));

  // 5. unpaired_seat_misaligned
  const misRep = makeRoomAndAudit([
    {
      id: 'desk_1',
      ...socketModel('std.station', 2, 1),
      at: [4, 1, 4],
      size: [2, 1],
      facing: 'south',
      facing_explicit: true,
    },
    {
      id: 'side_chair',
      ...socketModel('std.sit', 1, 1),
      at: [4, 1, 5],
      facing: 'east',
      facing_explicit: true,
    },
  ]);
  const alignGate = gate(misRep, 'unpaired_seat_misaligned');
  assert.equal(alignGate.passed, false);
  assert.ok(alignGate.message.includes('side_chair') && alignGate.fix.includes('facing=north'));

  // 6. Structure-level integration catches explicit bad chair orientation in evaluateStructureQuality.
  const badSrc = `ashfox 1
structure bad_int_struct {
 import "std/asset/furniture/oak_chair" as chair;
  size = (11b, 8b, 11b);
  palette { stone = "minecraft:stone_bricks"; oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; torch = "minecraft:torch"; }
  floor f { y = 0b; height = 5b;
    room r { from = (1b, 1b); size = (9b, 9b); kind = living; floor = oak; wall = stone; ceiling = oak;
      interior {
        dna { arch = rustic; organic = 0; }
        place c_wall { asset=chair; at = (2, 1, 2); facing = north; }
      }
    }
    facade r.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
  roof { on = r; style = flat_parapet; axis = x; overhang = 0b; trim = stone; ridge = stone; }
  set { at = (5b, 3b, 5b); block = torch; }
}`;
  const prod = compileFurnishedRoom('bad_int_struct', badSrc);
  const structGate = prod.audit.hardGates.find((g) => g.id === 'chair_facing_wall');
  assert.ok(structGate && !structGate.passed);
  assert.ok(structGate.targets.includes('r:c_wall'));
  assert.ok(prod.audit.score <= 45);

  // 7. Non-square rotated sofa uses single-applied rotation_deg footprint (catches partition in front).
  const rotSofaRep = makeRoomAndAudit(
    [
      {
        id: 'rot_sofa',
        ...socketModel('std.sit', 2, 1),
        at: [1, 1, 3],
        size: [2, 1],
        facing: 'north',
        rotation_deg: 90,
        facing_explicit: true,
      },
    ],
    [
      {
        kind: 'partition',
        id: 'part_front',
        style: 'screen',
        axis: 'z',
        at_pos: 3,
        span_from: 1,
        span_to: 4,
        doorway_at: 2,
        doorway_width: 2,
      },
    ],
  );
  const rotWallGate = gate(rotSofaRep, 'chair_facing_wall');
  assert.equal(rotWallGate.passed, false);
  assert.ok(rotWallGate.message.includes('rot_sofa'));
};

testSemanticHardGates();
console.log('ashfox interior semantic hard audit gates tests ok');
