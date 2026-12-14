import { socketModel } from '../support/facing';
import { compileEntries } from '../support/camera';
import { loadStdLibsCached } from '../support/showcasecache';
import assert from 'node:assert/strict';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorSemanticGates } from '../../src/compiler/structure/interior/facingAudit';
import {
  facingOccupancyFor,
  findFocalAlongRay,
  propCellRect,
  FacingIndex,
} from '../../src/compiler/structure/interior/facingEnv';
import { createFacingScorer } from '../../src/compiler/structure/interior/facingSolver';
import { placedProps } from '../support/facing';
import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';
import { boxProfile, solveRoom, structureOf } from '../support/interior';

const makeRoom = (
  props: InteriorRoomInput['props'],
  volumes: InteriorRoomInput['volumes'] = [],
): InteriorRoomInput => ({
  room_id: 'r1',
  kind: 'living',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'beamed',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [{ id: 'door_s', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] }],
  volumes,
  props,
  stories: [],
  draperies: [],
  seed: 42,
});

const testFacingSolverAndExplicitPreservation = (): void => {
  const room = makeRoom([
    {
      id: 'tbl',
      ...socketModel('std.station', 2, 1),
      at: [5, 1, 5],
      size: [2, 1],
      facing: 'north',
      facing_explicit: true,
    },
    {
      id: 'auto_chair',
      ...socketModel('std.sit', 1, 1),
      at: [4, 1, 5],
      facing: 'north',
      facing_explicit: false,
    },
    {
      id: 'wall_chair',
      ...socketModel('std.sit', 1, 1),
      at: [1, 1, 5],
      facing: 'west',
      facing_explicit: false,
    },
    {
      id: 'wall_shelf',
      asset_alias: 'shelf',
      material: 'wood',
      profile: { ...boxProfile(2, 28 / 16), access: ['north'] },
      at: [1, 1, 2],
      size: [2, 1],
      facing: 'west',
      facing_explicit: false,
    },
    {
      id: 'explicit_bad',
      ...socketModel('std.sit', 1, 1),
      at: [9, 1, 5],
      facing: 'east',
      facing_explicit: true,
    },
  ]);
  const solved = placedProps(room, room.props!, structureOf(room));
  const byId = new Map(solved.map((p) => [p.id, p]));
  assert.equal(
    byId.get('auto_chair')?.facing,
    'east',
    'Auto chair must orient toward adjacent table',
  );
  assert.notEqual(
    byId.get('wall_chair')?.facing,
    'west',
    'Auto chair must never face into west wall',
  );
  assert.equal(
    byId.get('wall_shelf')?.facing,
    'east',
    'Wall-backed shelving must hug west wall and face east',
  );
  assert.equal(
    byId.get('explicit_bad')?.facing,
    'east',
    'Explicit author facing must be preserved for audit',
  );

  const partRoom = makeRoom(
    [
      {
        id: 'p_chair',
        ...socketModel('std.sit', 1, 1),
        at: [4, 1, 5],
        facing: 'north',
        facing_explicit: false,
      },
    ],
    [
      {
        kind: 'partition',
        id: 'div',
        style: 'screen',
        axis: 'x',
        at_pos: 4,
        span_from: 1,
        span_to: 9,
        doorway_at: 1,
        doorway_width: 0,
      },
    ],
  );
  const partSolved = placedProps(partRoom, partRoom.props!, structureOf(partRoom));
  assert.notEqual(partSolved[0]?.facing, 'north', 'Auto chair must avoid facing solid partition');
};

const focalSeat: InteriorPropSpec = {
  id: 'seat',
  ...socketModel('std.sit', 2, 1),
  group_id: 'pair',
  at: [4, 1, 4],
  facing: 'north',
};
const focalTable: InteriorPropSpec = {
  id: 'table',
  ...socketModel('std.station', 1, 1),
  group_id: 'pair',
  at: [4, 1, 2],
  facing: 'north',
};
const focalBlocker: InteriorPropSpec = {
  id: 'cabinet',
  asset_alias: 'unit',
  material: 'wood' as const,
  profile: { ...boxProfile(1, 1.5), access: [] as const },
  size: [1, 1],
  at: [4, 1, 3],
  facing: 'north',
};
const focalPartition: InteriorRoomInput['volumes'] = [
  {
    kind: 'partition',
    id: 'screen',
    style: 'screen',
    axis: 'x',
    at_pos: 3,
    span_from: 4,
    span_to: 4,
    doorway_at: 4,
    doorway_width: 0,
  },
];

const assertFocalVisibility = (
  seat: InteriorPropSpec,
  room: InteriorRoomInput,
  expected: InteriorPropSpec | null,
): void => {
  const structure = structureOf(room);
  const props = room.props!;
  const env = { room, ...structure };
  const rect = propCellRect(seat);
  assert.deepEqual(
    findFocalAlongRay(rect, seat.facing, seat.at[1], seat.id, env, facingOccupancyFor(props)),
    expected === null ? null : { prop: expected, dist: 2 },
  );
  assert.equal(
    findFocalAlongRay(rect, seat.facing, seat.at[1], seat.id, env, facingOccupancyFor(props), 1),
    null,
  );
  const alignment = evaluateInteriorSemanticGates(
    room,
    buildCirculationSnapshot(room, structure, []),
  ).find((gate) => gate.id === 'unpaired_seat_misaligned');
  assert.ok(alignment);
  assert.equal(alignment.passed, expected !== null);
  assert.deepEqual(alignment.targets, expected === null ? [seat.id] : []);
};

const testFocalOcclusion = (): void => {
  const seat = focalSeat;
  const table = focalTable;
  assertFocalVisibility(seat, makeRoom([seat, table]), table);
  assertFocalVisibility(seat, makeRoom([seat, table], focalPartition), null);
  assertFocalVisibility(seat, makeRoom([seat, focalBlocker, table]), null);

  const wide: InteriorPropSpec = { ...seat, size: [2, 1] };
  const visible: InteriorPropSpec = { ...table, id: 'visible', at: [5, 1, 2] };
  // The second ray stays open, but must not make a target on the first ray visible.
  assertFocalVisibility(wide, makeRoom([wide, table], focalPartition), null);
  assertFocalVisibility(wide, makeRoom([wide, focalBlocker, table]), null);
  assertFocalVisibility(wide, makeRoom([wide, table, visible], focalPartition), visible);
  const twoPartitions: InteriorRoomInput['volumes'] = [
    ...focalPartition,
    {
      ...focalPartition[0]!,
      id: 'further_screen',
      kind: 'partition',
      style: 'screen',
      axis: 'x',
      at_pos: 2,
      span_from: 5,
      span_to: 5,
      doorway_at: 5,
      doorway_width: 0,
    },
  ];
  assertFocalVisibility(wide, makeRoom([wide, table, visible], twoPartitions), null);
  assertFocalVisibility(wide, makeRoom([wide, focalBlocker, table, visible]), visible);

  const auto: InteriorPropSpec = { ...wide, facing: 'south', facing_explicit: false };
  const solve = (props: readonly InteriorPropSpec[]) => {
    const room = makeRoom([auto, ...props]);
    return placedProps(room, room.props!, structureOf(room))[0]?.facing;
  };
  assert.equal(solve([table]), 'north');
  assert.equal(solve([focalBlocker, table]), 'south');
  assert.equal(solve([focalBlocker, table, visible]), 'north');
};

const testNearestFocalRay = (): void => {
  const seat: InteriorPropSpec = { ...focalSeat, facing: 'east', size: [2, 1] };
  const far: InteriorPropSpec = { ...focalTable, at: [6, 1, 4] };
  const near: InteriorPropSpec = { ...focalTable, id: 'near', at: [5, 1, 5] };
  const blocker: InteriorPropSpec = { ...focalBlocker, at: [5, 1, 4] };
  const room = makeRoom([seat, far, near, blocker]);
  const env = { room, ...structureOf(room) };
  const rect = propCellRect(seat);
  assert.deepEqual(
    findFocalAlongRay(rect, 'east', 1, seat.id, env, facingOccupancyFor([seat, far, near])),
    { prop: near, dist: 1 },
    'Nearest visible focal wins even when its ray is later in front-cell order',
  );
  assert.deepEqual(
    findFocalAlongRay(rect, 'east', 1, seat.id, env, facingOccupancyFor(room.props), 1),
    { prop: near, dist: 1 },
    'An occluded first ray must not suppress a visible adjacent focal',
  );
};

const testCompositeGroupingsAndCenterpieceRelative = (): void => {
  const src = `ashfox 1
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
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    plaster = "minecraft:white_terracotta";
    log = "minecraft:dark_oak_log[axis=y]";
    beam = "minecraft:dark_oak_log[axis=x]";
    stair = "minecraft:dark_oak_stairs";
    ridge = "minecraft:dark_oak_slab[type=bottom]";
    glass = "minecraft:glass_pane";
    sill = "minecraft:spruce_slab[type=top]";
    shutter = "minecraft:spruce_trapdoor[facing=south,half=bottom,open=true]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor ground {
    y = 0b;
    height = 6b;
    room great_room {
      from = (1b, 1b); size = (15b, 14b); kind = tavern; plinth = stone; floor = oak; wall = plaster; frame = log; ceiling = oak;
      interior {
        dna { arch = rustic; mood = warm_hearth; }
        architecture { floor_pattern = herringbone; baseboard = trim; wainscot = paneled; ceiling = beamed; }
        alcove hearth_niche { kind = display; wall = north; width = 2; height = 2; }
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
      door { at = center; width = 1b; height = 2b; block = door; frame = log; lintel = beam; }
      window { symmetric = 2b; width = 2b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
    facade great_room.north {
      window { symmetric = 2b; width = 2b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
    facade great_room_sides {
      on = [great_room.east, great_room.west];
      window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
  }
  roof { on = great_room; style = gable; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = plaster; under_eave = true; }
}`;
  const compile = () => {
    const result = compileEntries(
      [{ name: 'suite_hall', folder: 'structures', source: src }],
      loadStdLibsCached(),
    );
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
    return result.products.find((p) => p.kind === 'structure')!.structure;
  };
  const prodA = compile();
  const prodB = compile();
  assert.deepEqual(
    prodA.grid.interiors![0]!.ir,
    prodB.grid.interiors![0]!.ir,
    'Must be deterministic',
  );
  assert.equal(
    prodA.audit.hardGates.every((g) => g.passed),
    true,
    JSON.stringify(prodA.audit.hardGates.filter((g) => !g.passed)),
  );
  assert.equal(
    prodA.interiorAudits![0]!.passed,
    true,
    JSON.stringify(prodA.interiorAudits![0]!.hard_gates.filter((g) => !g.passed)),
  );
  assert.ok(prodA.interiorAudits![0]!.score >= 85);

  const room = prodA.grid.interiors![0]!;
  assert.deepEqual(room.custom_mounts, prodB.grid.interiors![0]!.custom_mounts);
  const bar = room.input.props!.filter((p) => p.id.startsWith('main_bar'));
  assert.equal(bar.length, 3);
  assert.ok(bar.every((p) => p.zone_id === 'bar_dais' && p.at[1] === 1.25));
  for (const p of bar) {
    const mount = room.custom_mounts.find((m) => m.id === p.id);
    assert.equal(mount?.colliders?.[0]?.from[1], 1.25);
  }
  const hooks = prodA.playableMeta.interiors![0]!.hooks;
  assert.ok(hooks.some((h) => h.kind === 'sit' && h.prop_id === 'sofa'));
  assert.ok(hooks.some((h) => h.kind === 'sit' && h.prop_id === 'main_bar:0:0'));
  assert.ok(hooks.some((h) => h.kind === 'sit' && h.prop_id === 'desk_sw:0:0'));
  assert.ok(hooks.some((h) => h.kind === 'station' && h.station_kind === 'sleep'));
  assert.ok(
    hooks.some(
      (h) => h.kind === 'hinge' && h.target_id === 'great_room:wardrobe:left' && h.travel === 90,
    ),
  );
  assert.ok(hooks.some((h) => h.kind === 'toggle_light' && h.light_id.includes('lounge_nw:glow')));
  assert.ok(hooks.some((h) => h.kind === 'toggle_light' && h.light_id.includes('bedside:0:glow')));

  // The seat follows its desk, even away from the wall.
  const cpSrc = `ashfox 1
structure cp_test {
 import "std/asset/furniture/writing_desk" as desk;
 import "std/asset/furniture/oak_chair" as seat;
 import "std/asset/furniture/desk_lamp" as lamp;
 import "std/structure/arrangement/groups" as groups;
  size = (12b, 8b, 12b);
  palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; }
  floor f { y = 0b; height = 6b;
    room r { from = (1b, 0b); size = (10b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak;
      interior {
        dna { arch = rustic; organic = 0; }
        place t { asset = desk; group = groups.StudyNook; at = (3, 1, 2); facing = east; }
      }
    }
    facade r.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
}`;
  const cp = compileEntries(
    [{ name: 'cp_test', folder: 'structures', source: cpSrc }],
    loadStdLibsCached(),
  );
  assert.ok(cp.ok, cp.ok ? '' : JSON.stringify(cp.diagnostics));
  const cpProd = cp.products.find((p) => p.kind === 'structure')!.structure;
  const sit = cpProd.playableMeta.interiors![0]!.hooks.find(
    (h) => h.kind === 'sit' && h.prop_id === 't:0:0',
  );
  assert.ok(sit && sit.kind === 'sit');
  assert.deepEqual(
    [Math.floor(sit.position[0]), Math.floor(sit.position[2]), sit.facing],
    [4, 2, 'west'],
  );
  assert.equal(
    cpProd.interiorAudits![0]!.hard_gates.every((g) => g.passed),
    true,
    JSON.stringify(cpProd.interiorAudits![0]!.hard_gates.filter((g) => !g.passed)),
  );

  // Verify the layout solver keeps rug walkable and allows furniture above it.
  const rugSolved = solveRoom(
    makeRoom([
      {
        id: 'r',
        asset_alias: 'cover',
        profile: { ...boxProfile(3, 1 / 16, 3), collision: 'flat' },
        at: [3, 1, 3],
        size: [3, 3],
        facing: 'south',
      },
      {
        id: 'lt',
        asset_alias: 'meal',
        profile: boxProfile(2, 0.5),
        at: [4, 1, 4],
        size: [2, 1],
        facing: 'south',
      },
    ]),
  );
  assert.equal(rugSolved.placed_props.find((p) => p.id === 'lt')?.nudged, false);
  assert.ok(rugSolved.circulation.clear_path_cells.some((c) => c[0] === 3 && c[2] === 3));

  // Verify solver scores effective rotated orientation when rotation_deg is authored and facing is omitted.
  const rotRoom = makeRoom([
    {
      id: 'rot_chair',
      ...socketModel('std.sit', 1, 1),
      at: [1, 1, 1],
      facing: 'south',
      rotation_deg: 90,
      facing_explicit: false,
    },
  ]);
  const rotSolved = placedProps(rotRoom, rotRoom.props!, structureOf(rotRoom));
  const rotChair = rotSolved.find((p) => p.id === 'rot_chair')!;
  const rotFacing = rotChair.facing;
  assert.notEqual(
    rotFacing,
    'south',
    'Base south + 90deg faces west into wall at (1,1,1) and must be avoided',
  );
};

const testIndexedCellParity = (): void => {
  const stack = { ...focalTable, id: 'stack', at: [4, 3, 2] } as const;
  let rotations = 0;
  const turned: InteriorPropSpec = {
    ...focalTable,
    id: 'angled',
    size: [2, 1],
    get rotation_deg() {
      rotations += 1;
      return 45;
    },
  };
  const props: readonly InteriorPropSpec[] = [
    {
      id: 'rug',
      at: focalTable.at,
      facing: focalTable.facing,
      asset_alias: 'cover',
      profile: { ...boxProfile(), collision: 'flat' },
      size: [1, 1],
    },
    {
      id: 'shelf',
      at: focalTable.at,
      facing: focalTable.facing,
      size: [1, 1],
      mount_on: 'wall',
      asset_alias: 'ledge',
      profile: { ...boxProfile(), mount: 'wall', collision: 'none' },
    },
    { ...focalTable, id: 'ceiling', mount_on: 'ceiling' },
    stack,
    turned,
    focalTable,
  ];
  const index = facingOccupancyFor(props);
  assert.equal(rotations, 1, 'Build the authored footprint once');
  const rects = new Map(props.map((p) => [p, propCellRect(p)]));
  const before = rotations;
  for (const y of [0.15, 1, 1.85, 1.850001, 2.15, 3, 4]) {
    for (let x = 2; x <= 7; x += 1) {
      for (let z = 0; z <= 5; z += 1) {
        for (const selfId of ['', 'angled', 'stack']) {
          const expected = props.find((p) => {
            if (
              p.id === selfId ||
              p.profile?.collision === 'flat' ||
              p.profile?.collision === 'none'
            )
              return false;
            if (p.mount_on === 'ceiling' || Math.abs(p.at[1] - y) > 0.85) return false;
            const r = rects.get(p)!;
            return x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1;
          });
          assert.equal(index.atCell(x, z, y, selfId), expected);
        }
      }
    }
  }
  assert.equal(rotations, before, 'Never rotate again during indexed cell queries');
};

const testCommittedFootprint = (): void => {
  const turning = { ...focalTable, size: [2, 1] } as const;
  const overlap = { ...focalBlocker, at: [4, 1, 3] } as const;
  const props = [turning, overlap];
  const index = new FacingIndex(props);
  assert.equal(index.atCell(5, 2, 1, ''), turning);
  assert.equal(index.atCell(4, 3, 1, ''), overlap);
  const rotated = { ...turning, facing: 'east' } as const;
  index.replace(0, rotated);
  assert.equal(index.atCell(5, 2, 1, ''), undefined);
  assert.equal(index.atCell(4, 3, 1, ''), rotated);
  assert.equal(index.atCell(4, 3, 1, turning.id), overlap);
  assert.equal(facingOccupancyFor(props).atCell(5, 2, 1, ''), turning);
};

const measureFacingMisses = (side: number): number => {
  let visits = 0;
  const props = Array.from({ length: side * side }, (_, i): InteriorPropSpec => ({
    get id(): string {
      visits += 1;
      return 'seat_' + i;
    },
    ...socketModel('std.sit', 1, 1),
    group_id: 'missing_focal',
    at: [2 + (i % side) * 4, 1, 2 + Math.floor(i / side) * 4],
    facing: 'north',
    facing_explicit: false,
    rotation_deg: 15,
  }));
  const index = facingOccupancyFor(props);
  let hits = 0;
  let misses = 0;
  const onHit = () => void (hits += 1);
  const onMiss = () => void (misses += 1);
  for (const p of props) {
    assert.equal(index.atCell(p.at[0], p.at[2], p.at[1], '', onHit), p);
    assert.equal(index.atCell(p.at[0] + 2, p.at[2], p.at[1], '', onMiss), undefined);
  }
  assert.deepEqual([hits, misses], [props.length, 0]);
  const room = { ...makeRoom(props), bounds_to: [4 * side + 1, 5, 4 * side + 1] as const };
  const structure = structureOf(room);
  const scorer = createFacingScorer(room, props, structure);
  for (const prop of props) assert.ok(Number.isFinite(scorer.score(prop, prop)));
  const snapshot = buildCirculationSnapshot(room, structure, []);
  const gate = evaluateInteriorSemanticGates(room, snapshot).find(
    (g) => g.id === 'unpaired_seat_misaligned',
  );
  assert.deepEqual(gate?.targets, []);
  return visits;
};

const smallMisses = measureFacingMisses(4);
const largeMisses = measureFacingMisses(8);
assert.ok(largeMisses < smallMisses * 6, `${smallMisses} -> ${largeMisses}`);
testIndexedCellParity();
testCommittedFootprint();
testFacingSolverAndExplicitPreservation();
testFocalOcclusion();
testNearestFocalRay();
testCompositeGroupingsAndCenterpieceRelative();
console.log('ashfox interior facing solver & composite groupings tests ok');
