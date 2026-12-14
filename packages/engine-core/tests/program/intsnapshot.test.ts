import { diningSeats } from '../support/facing';
import { socketModel } from '../support/facing';
import { compileFurnishedRoom } from '../support/camera';
import { cell } from '../support/./blocks';

import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { testStructureCatalog as std } from '../support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorSubVoxelIR,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/metaHooks';
import { evaluateInteriorCirculationGates } from '../../src/compiler/structure/interior/circulation';
import { compileEvaluatedInteriors } from '../../src/compiler/structure/interior/compile';
import { buildInteriorShell } from '../../src/compiler/structure/interior/shell';
import { resolveStructuralOccupancy } from '../../src/compiler/structure/interior/occupancy';
import { solveInteriorLayout } from '../../src/compiler/structure/interior/solver';
import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';
import { gridOccupancyQuery } from '../../src/compiler/structure/meta/blockPhysics';
import { structureFrameOffset } from '../../src/compiler/structure/meta/frame';
import { indexRoomFixtures } from '../../src/compiler/structure/interior/roomFixtures';
import type {
  StructureOpeningMeta,
  StructureRoomMeta,
  StructureStairMeta,
} from '../../src/compiler/structure/contract';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { createEvalState } from '../../src/compiler/structure/weather/weathering';
import { decodeStructureNbt, parseStructureSource } from '../../src/index';
import type { CardinalFacing, IntVec3 } from '../../src/project/structure/contract';
import { snapshotOf, solidsOf, solveRoom, solidBoxFlags } from '../support/interior';
const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));
const FILE = 'snap.ashfox';
const compileInline = (source: string) => compileFurnishedRoom('house', source);
const STEP: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};
const PLACE_AT: Readonly<Record<number, string>> = {
  0: '(1b, 0b, 1b)',
  90: '(17b, 0b, 1b)',
  180: '(17b, 0b, 17b)',
  270: '(1b, 0b, 17b)',
};
/** Two floors, two partitions, two doors, a window, and a staircase, placed at any rotation. */
const rotatedHouse = (
  rotate: number,
): string => `ashfox 1 structure house { import "std/asset/furniture/tables" as tables; import "std/asset/furniture/seating" as seats; import "std/asset/furniture/lighting" as lights;
  import "std/asset/furniture/nightstand" as side; import "std/asset/furniture/storage" as cupboards; import "std/asset/furniture/beds" as beds; import "std/asset/furniture/rug" as carpet;
  seed = 9; size = (19b, 14b, 19b);
  palette {
    oak = "minecraft:oak_planks"; stair = "minecraft:oak_stairs"; glass = "minecraft:glass_pane";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  prefab wing {
    floor g { y = 0b; height = 5b;
      room hall { from = (1b, 1b); size = (14b, 14b); kind = tavern; floor = oak; wall = oak; ceiling = oak;
        interior {
          dna { arch = rustic; organic = 0; }
          partition a { style = screen; axis = x; at = 6; from = 2; to = 13; doorway_at = 4; doorway_width = 2; }
          partition b { style = fusuma; axis = x; at = 10; from = 2; to = 13; doorway_at = 10; doorway_width = 2; }
          place feast {asset=tables.SpruceDiningTable;at=(5,1,8);facing=north;}
 place a {asset=seats.OakChair;at=(5,1,7);facing=south;}
 place b {asset=seats.OakChair;at=(6,1,7);facing=south;}
 place c {asset=seats.OakChair;at=(5,1,9);facing=north;}
 place d {asset=seats.OakChair;at=(6,1,9);facing=north;}
          place lamp { asset = lights.Pendant; } story scifi_diagnostics { on = feast; }
        }
      }
      facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
      facade hall.west { door { at = 2b; width = 1b; height = 2b; block = door; } }
      facade hall.east { window { at = center; width = 2b; height = 1b; y_offset = 1b; glass = glass; } }
    }
    floor u { y = 5b; height = 5b;
      room loft { from = (1b, 1b); size = (14b, 14b); kind = bedroom; floor = oak; wall = oak; ceiling = oak;
        interior { dna { arch = nordic; organic = 0; } partition c { style = screen; axis = z; at = 4; from = 2; to = 13; } place bed { asset = beds.SingleBed; facing = north; against = wall; } place lamp_table { asset = side; against = wall; facing = west; } place wardrobe { asset = cupboards.Wardrobe; facing = south; against = wall; } place rug { asset = carpet; } place lamp { asset = lights.Chandelier; rotation_deg = 90; } }
      }
    }
    staircase { in_room = hall; style = u_turn; at = (9b, 3b); y_from = 0b; y_to = 5b; facing = east; width = 1b; stair = stair; landing = oak; headroom = 3b; }
  }
  place wing { at = ${PLACE_AT[rotate]}; rotate = ${rotate}; }
}`;
type Product = ReturnType<typeof compileInline>;
const assertNbtMatchesWalkableCells = (product: Product, label: string): void => {
  const decoded = decodeStructureNbt(exportStructureNbt(product));
  const nameAt = new Map(
    decoded.blocks.map((b) => [b.pos.join(','), decoded.palette[b.state]!.Name]),
  );
  for (const room of product.grid.interiors!) {
    for (const vol of room.input.volumes) {
      if (vol.kind !== 'partition') continue;
      const u = Math.max(vol.span_from, room.input.bounds_from[vol.axis === 'x' ? 0 : 2] + 1);
      const at = vol.axis === 'x' ? [u, vol.at_pos] : [vol.at_pos, u];
      const y = room.input.bounds_from[1] + 1;
      const name = nameAt.get(`${at[0]},${y},${at[1]}`);
      assert.ok(name && name !== 'minecraft:air', `${label}: partition ${vol.id} missing in nbt`);
    }
    for (const [x, y, z] of room.playable_meta.clear_path_cells) {
      for (const cell of [`${x},${y},${z}`, `${x},${y + 1},${z}`]) {
        const name = nameAt.get(cell) ?? 'minecraft:air';
        assert.equal(name, 'minecraft:air', `${label}: ${room.room_id} nbt blocks ${cell}`);
      }
    }
  }
};
const testRotatedHouseAgreement = (): void => {
  const structuralCounts = new Set<number>();
  for (const rotate of [0, 90, 180, 270]) {
    const label = `rotate=${rotate}`;
    const product = compileInline(rotatedHouse(rotate));
    const interiors = product.grid.interiors!;
    assert.deepEqual(
      interiors.map((r) => r.room_id),
      ['hall', 'loft'],
    );
    for (const room of interiors) {
      // Solve the authored placements again to compare their resolved footprint and access hooks.
      const shape = product.grid.rooms.find((r) => r.name === room.room_id)?.shape;
      const structure = resolveStructuralOccupancy(
        room.input,
        buildSculptedVolumes(std, room.input).boxes,
        { physics: gridOccupancyQuery(product.grid), shape },
      );
      const solved = solveInteriorLayout(
        std,
        room.input,
        structure,
        buildInteriorShell(std, room.input, structure, []).boxes,
      );
      const isAccessHook = (h: (typeof solved.hooks)[number]) =>
        h.kind === 'sit' || h.kind === 'station';
      assert.deepEqual(
        solved.hooks.filter(isAccessHook),
        room.playable_meta.hooks.filter(isAccessHook),
        label,
      );
      const snapshot = buildCirculationSnapshot(
        solved.resolved_room,
        structure,
        room.ir.boxes,
        room.custom_mounts,
      );
      assert.deepEqual(room.ir.clear_path_cells, snapshot.clear_path_cells, label);
      assert.equal(room.playable_meta.clear_path_cells, room.ir.clear_path_cells);
      assert.equal(room.audit.metrics.min_headroom_b, snapshot.min_headroom_b, label);
      assert.equal(room.audit.metrics.blocked_opening_count, snapshot.blocked_opening_count, label);
      const gates = new Map(room.audit.hard_gates.map((gate) => [gate.id, gate]));
      assert.equal(gates.get('canonical_clearance')?.passed, snapshot.passed, label);
      assert.equal(
        gates.get('vanilla_clearance')?.passed,
        room.nbt_lowering.clearance.passed,
        label,
      );
      for (const g of evaluateInteriorCirculationGates(room.input, snapshot)) {
        assert.deepEqual(gates.get(g.id), g, label);
        assert.equal(g.passed, true, `${label}: ${room.room_id} ${g.message}`);
      }
      assert.equal(room.input.stairs?.length, 1, `${label}: ${room.room_id} owns the staircase`);
    }
    const [hall, loft] = [interiors[0]!, interiors[1]!];
    assert.ok(hall.ir.boxes.at(-1)!.semantic_tag!.startsWith('window_pane_'), label);
    assert.equal(hall.window_panes.length, 1);
    assert.equal(hall.input.openings.length, 3);
    assert.equal(loft.input.openings.length, 0);
    const structure = resolveStructuralOccupancy(hall.input, [], {
      physics: gridOccupancyQuery(product.grid),
    });
    const circulation = buildCirculationSnapshot(hall.input, structure, []);
    structuralCounts.add(circulation.clear_path_cells.length);
    assertNbtMatchesWalkableCells(product, label);
    const metadata = interiors.map((room) => room.playable_meta);
    assert.deepEqual(product.playableMeta.interiors, metadata);
    const lights = new Map(product.playableMeta.lights.map((light) => [light.id, light]));
    for (const room of interiors) {
      const hooks = room.playable_meta.hooks.filter((hook) => hook.kind === 'toggle_light');
      const emitters = room.ir.boxes.filter((box) => box.layer === 'emissive');
      const ids = new Set([
        ...(room.anchors ?? []).filter((a) => a.schema === 'std.toggle_light').map((a) => a.id),
        ...emitters.map((box) => room.room_id + ':' + box.id),
      ]);
      const hookIds = hooks.map((hook) => hook.light_id);
      assert.deepEqual(hookIds, [...ids]);
      const runtimeIds = [...lights.keys()].filter((id) => id.startsWith(`${room.room_id}:`));
      assert.deepEqual(runtimeIds, hookIds);
      const lampIds = hookIds.filter((id) => id.startsWith(`${room.room_id}:lamp:`));
      assert.deepEqual(lampIds, [room.room_id + ':lamp:glow']);
      const story = emitters.filter((box) => box.semantic_tag === 'story:scifi_diagnostics');
      assert.equal(story.length, room === hall ? 5 : 0);
    }
    const globe = hall.anchors!.find((a) => a.id === 'hall:lamp:glow')!;
    const lamp = lights.get(globe.id)!;
    const offset = structureFrameOffset(product.grid);
    const anchor = globe.position.map((v, i) => v + offset[i]!);
    assert.deepEqual([lamp.position, lamp.color], [anchor, globe.props.color]);
    assert.deepEqual(
      exportStructureNbt(compileInline(rotatedHouse(rotate))),
      exportStructureNbt(product),
      'recompile is stable',
    );
  }
  assert.equal(structuralCounts.size, 1, 'partitions and stairs rotate with the placed module');
};
const BASE_ROOM: InteriorRoomInput = {
  room_id: 'r',
  kind: 'hall',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: { floor_pattern: 'plank', baseboard: 'none', wainscot: 'none', ceiling: 'flat' },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [
    { id: 'south', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] },
    { id: 'north', kind: 'door', wall: 'north', from: [8, 1, 0], to: [8, 2, 0] },
  ],
  volumes: [],
  stairs: [
    {
      id: 'st',
      style: 'straight',
      y_from: 0,
      y_to: 5,
      facing: 'east',
      exit_facing: 'east',
      step_cells: [
        [4, 1, 2],
        [5, 2, 2],
      ],
      entry_cells: [
        [3, 1, 2],
        [2, 1, 2],
      ],
      exit_cells: [[6, 6, 2]],
    },
  ],
  seed: 1,
};
const beam = (x: number, z: number, bottom16: number): SubVoxelBoxIR => ({
  id: `beam_${x}_${z}`,
  from_16: [x * 16, 16 + bottom16, z * 16],
  to_16: [(x + 1) * 16, 80, (z + 1) * 16],
  ...solidBoxFlags,
  tile_id: 'oak_planks',
  layer: 'opaque',
  semantic_tag: 'ceiling_beam',
});
const auditGeometry = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) => {
  const circulation = snapshotOf(room, boxes);
  const ir: InteriorSubVoxelIR = {
    room_id: room.room_id,
    units_per_block: 16,
    boxes,
    clear_path_cells: circulation.clear_path_cells,
    corbel_blocked_cells: [],
  };
  const audit = evaluateInteriorAudit(std, {
    room,
    ir,
    circulation,
    solids: solidsOf(room),
    sunShafts: [],
    playableMeta: emitPlayableInteriorMeta(std, room, ir, [], 'timber_room'),
  });
  assert.equal(audit.metrics.min_headroom_b, circulation.min_headroom_b);
  assert.equal(audit.metrics.blocked_opening_count, circulation.blocked_opening_count);
  assert.equal(
    audit.hard_gates.find((g) => g.id === 'canonical_clearance')!.passed,
    circulation.passed,
  );
  assert.ok(!audit.hard_gates.some((g) => g.id.startsWith('vanilla_')), 'no target supplied');
  return { circulation, audit };
};
const testRotatedRequiredHeadroom = (): void => {
  assert.equal(auditGeometry(BASE_ROOM, []).circulation.min_headroom_b, 4);
  // The raw box is south of the second door. Yaw moves it across the inward threshold.
  const overhead = (height16: number, yaw: number): SubVoxelBoxIR => ({
    ...beam(7, 3, height16),
    to_16: [144, 80, 64],
    pivot_16: [144, 16 + height16, 40],
    rotation_y_deg: yaw,
  });
  const unrotated = auditGeometry(BASE_ROOM, [overhead(31, 0)]).circulation;
  assert.equal(unrotated.blocked_opening_count, 0);
  assert.ok(unrotated.passed);
  const exact = auditGeometry(BASE_ROOM, [overhead(32, 90)]).circulation;
  assert.equal(exact.min_headroom_b, 2);
  assert.ok(exact.passed);
  const low = auditGeometry(BASE_ROOM, [overhead(31, 90)]);
  assert.equal(low.circulation.min_headroom_b, 31 / 16);
  assert.equal(low.circulation.blocked_opening_count, 1);
  assert.ok(low.circulation.clear_path_cells.length > 0);
  assert.ok(!low.circulation.clear_path_cells.some(([x, , z]) => x === 8 && z === 1));
  assert.equal(low.audit.hard_gates.find((g) => g.id === 'canonical_headroom')!.passed, false);
  assert.equal(low.audit.hard_gates.find((g) => g.id === 'unblocked_openings')!.passed, false);
  const clearance = low.audit.hard_gates.find((g) => g.id === 'canonical_clearance')!;
  assert.equal(clearance.passed, false);
  assert.match(clearance.message, /1 blocked opening/);
  assert.match(clearance.message, /1.94b headroom/);
  assert.match(clearance.message, /reachable cell/);
};
const testHeadroomAndReachabilityShareOneAnswer = (): void => {
  const verdict = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) => {
    const report = snapshotOf(room, boxes);
    const gates = evaluateInteriorCirculationGates(room, report);
    return {
      report,
      failed: gates.filter((g) => !g.passed).map((g) => g.id),
    };
  };
  // Exactly two blocks of headroom over the doorway and the landing is enough for both readers.
  const exact = verdict(BASE_ROOM, [beam(5, 9, 32), beam(3, 2, 32)]);
  assert.ok(exact.report.passed && exact.report.min_headroom_b === 2);
  assert.deepEqual(exact.failed, []);
  // One sixteenth less over the landing closes it for both.
  const lowStair = verdict(BASE_ROOM, [beam(3, 2, 31)]);
  assert.ok(!lowStair.report.clear_path_cells.some((c) => c[0] === 3 && c[2] === 2));
  assert.deepEqual(lowStair.failed, ['stair_entry_blocked', 'door_to_stair_disconnected']);
  // One sixteenth less over the entry doorway leaves the player outside.
  const lowDoor = verdict(BASE_ROOM, [beam(5, 9, 31)]);
  assert.equal(lowDoor.report.clear_path_cells.length, 0);
  assert.ok(lowDoor.report.blocked_opening_count >= 1);
  assert.deepEqual(lowDoor.failed, ['door_to_stair_disconnected']);
  // Two sealed partitions make three regions; only the region holding the stairs reaches them.
  const wall = (id: string, at_pos: number) =>
    ({
      kind: 'partition',
      id,
      style: 'fusuma',
      axis: 'x',
      at_pos,
      span_from: 1,
      span_to: 9,
      doorway_at: 1,
      doorway_width: 0,
    }) as const;
  const split = { ...BASE_ROOM, volumes: [wall('w1', 4), wall('w2', 7)] };
  const solved = solveRoom(split);
  const { regions } = solved.circulation;
  assert.deepEqual([...new Set(regions)].sort(), [0, 1, 2, 3]);
  assert.ok(solved.circulation.clear_path_cells.every((c) => c[2] > 7));
  assert.equal(solved.circulation.blocked_opening_count, 1);
  const crossZone = auditGeometry(split, solved.boxes);
  assert.equal(crossZone.audit.metrics.blocked_opening_count, 1);
  assert.equal(crossZone.audit.hard_gates.find((g) => g.id === 'clear_path_bfs')!.passed, false);
  assert.equal(crossZone.circulation.passed, false);
  const gate = evaluateInteriorCirculationGates(split, solved.circulation).find(
    (g) => g.id === 'door_to_stair_disconnected',
  )!;
  assert.deepEqual(gate.targets, ['south->st']);
};
const testDiningSeatsSurroundTable = (): void => {
  const room = { ...BASE_ROOM, bounds_to: [14, 5, 14] as const, openings: [], stairs: [] };
  for (const facing of ['north', 'east', 'south', 'west'] as const) {
    for (const [size, seat_count, sides] of [
      [[3, 1], 8, 4],
      [[2, 2], 4, 2],
      [[2, 1], 6, 4],
    ] as const) {
      const label = `${facing} ${size.join('x')}/${seat_count}`;
      const table: InteriorPropSpec = {
        id: 't',
        group_id: 'dining',
        ...socketModel('std.station', ...size),
        at: [6, 1, 6],
        size,
        facing,
      };
      const solved = solveRoom({
        ...room,
        props: [
          table,
          ...diningSeats(table, seat_count),
          { id: 'lone', ...socketModel('std.sit', 1, 1), at: [2, 1, 11], facing: 'north' },
        ],
      });
      const placed = solved.resolved_room.props!.find((p) => p.id === 't')!;
      const [w, d] = facing === 'east' || facing === 'west' ? [size[1], size[0]] : size;
      const inTable = (x: number, z: number): boolean =>
        x > placed.at[0] && x < placed.at[0] + w && z > placed.at[2] && z < placed.at[2] + d;
      const sits = solved.hooks.flatMap((h) => (h.kind === 'sit' ? [h] : []));
      const seats = sits.filter((h) => h.prop_id.startsWith('t:'));
      assert.equal(seats.length, seat_count, label);
      assert.equal(new Set(seats.map((s) => s.position.join(','))).size, seat_count, label);
      assert.equal(new Set(seats.map((s) => s.facing)).size, sides, label);
      for (const seat of seats) {
        const [x, , z] = seat.position;
        const [dx, dz] = STEP[seat.facing];
        assert.equal(inTable(x, z), false, `${label}: seat stands inside the table`);
        assert.equal(inTable(x + dx, z + dz), true, `${label}: seat faces away from the table`);
        assert.ok(
          Object.values(STEP).some(([ax, az]) =>
            solved.circulation.clear_path_cells.some(
              ([cx, , cz]) => cx === Math.floor(x) + ax && cz === Math.floor(z) + az,
            ),
          ),
          `${label}: no walkable cell beside the seat`,
        );
        const chair = solved.custom_mounts.find((m) => m.id === seat.prop_id)!;
        assert.ok(
          chair.colliders.some(
            (b) => b.from[0] <= x && b.to[0] >= x && b.from[2] <= z && b.to[2] >= z,
          ),
          `${label}: seat hook is off its chair`,
        );
      }
      assert.deepEqual(sits.find((h) => h.prop_id === 'lone')?.position, [2.5, 1.5, 11.5]);
    }
  }
};
const roomMeta = (name: string, from: IntVec3, to: IntVec3): StructureRoomMeta => ({
  name,
  kind: 'living',
  acousticSpace: 'timber_room',
  from,
  to,
  enclosed: true,
});
const testRoomFixtureIndex = (): void => {
  const rooms = Array.from({ length: 40 }, (_, i) =>
    roomMeta(`r${i}`, [i * 6, 0, 0], [i * 6 + 5, 5, 8]),
  );
  // Openings are interleaved across rooms so grouping has to preserve source order per room.
  const openings: StructureOpeningMeta[] = (['south', 'north', 'south'] as const).flatMap(
    (wall, pass) =>
      rooms.map((r) => {
        const cell: IntVec3 = [r.from[0] + 1 + pass, 1, wall === 'south' ? 8 : 0];
        return { kind: pass === 1 ? 'window' : 'door', room: r.name, wall, from: cell, to: cell };
      }),
  );
  const stair = (id: string, x: number, z: number, exitX: number): StructureStairMeta => ({
    id,
    style: 'straight',
    yFrom: 0,
    yTo: 5,
    facing: 'east',
    exitFacing: 'east',
    stepCells: [[x, 1, z]],
    entryCells: [[x - 1, 1, z]],
    exitCells: [[exitX, 5, z]],
  });
  // `b` spans r1 and r2, `wall` only touches r3's wall plane, and `a` follows `b` in source order.
  const stairs = [stair('b', 9, 3, 14), stair('wall', 18, 0, 19), stair('a', 8, 5, 9)];
  const index = indexRoomFixtures(rooms, openings, stairs);
  for (const room of rooms) {
    const fixtures = index.get(room.name)!;
    assert.equal(fixtures.room, room);
    assert.deepEqual(
      fixtures.openings,
      openings.filter((o) => o.room === room.name),
    );
  }
  const stairIds = (name: string) => index.get(name)!.stairs.map((s) => s.id);
  assert.deepEqual(
    [stairIds('r0'), stairIds('r1'), stairIds('r2'), stairIds('r3')],
    [[], ['b', 'a'], ['b'], []],
  );
};
const testRepeatedRoomKeepsInstanceIdentity = (): void => {
  const unit = parseStructureSource(rotatedHouse(0), FILE);
  const { units } = resolveStructureUnitDesigns(new Map([[FILE, unit]]), rel);
  const profile = compileInline(rotatedHouse(0)).grid.interiors![0]!.input.props!.find(
    (p) => p.id === 'lamp',
  )!.profile!;
  const op = {
    op: 'interior',
    room: 'r',
    volumes: [],
    groups: [],
    props: [{ id: 'lamp', kind: 'place', model: 'lamp' }],
    draperies: [],
    stories: [],
  } as const;
  const compile = () => {
    const state = createEvalState(
      { ...std, profiles: new Map([[FILE + '#lamp', profile]]) },
      FILE,
      units,
      rel,
    );
    const plank = 'minecraft:oak_planks';
    state.states.push(cell(plank));
    state.stateToIdx.set(plank, 1);
    const layer = state.size[0] * state.size[2];
    state.voxels.fill(1, 0, layer);
    state.voxels.fill(1, 6 * layer, 7 * layer);
    return compileEvaluatedInteriors(
      state,
      [
        { ownerPath: FILE, op },
        { ownerPath: FILE, op },
      ],
      [roomMeta('r', [0, 0, 0], [10, 6, 10])],
      [],
    );
  };
  const [first, second] = compile();
  assert.deepEqual(compile(), [first, second], 'repeated compilation is deterministic');
  assert.deepEqual([first!.room_id, second!.room_id], ['r', 'r']);
  assert.deepEqual(second!.ir, first!.ir);
  assert.deepEqual(second!.nbt_lowering, first!.nbt_lowering);
  const ids = (room: typeof first) =>
    room!.playable_meta.hooks.flatMap((h) => (h.kind === 'toggle_light' ? [h.light_id] : []));
  assert.ok(ids(first).includes('r:lamp:glow'));
  assert.deepEqual(
    ids(second),
    ids(first).map((id) => id.replace(/^r:/u, 'r_1:')),
    'only the instance prefix of a repeated light id changes',
  );
};
testRotatedHouseAgreement();
testHeadroomAndReachabilityShareOneAnswer();
testRotatedRequiredHeadroom();
testDiningSeatsSurroundTable();
testRoomFixtureIndex();
testRepeatedRoomKeepsInstanceIdentity();
console.log('ashfox interior circulation snapshot tests ok');
