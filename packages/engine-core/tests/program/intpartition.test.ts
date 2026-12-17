import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type FramedInteriorVolume,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type PartitionVolumeSpec,
} from '../../src/compiler/structure/interior/contract';
import { resolveStyleDna } from '../../src/compiler/structure/interior/lowerAst';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import { transformInteriorOpByFrame } from '../../src/compiler/structure/interior/frameOp';
import { lowerInteriorAstToInput } from '../../src/compiler/structure/interior/lowerAst';
import { applyFrame, type FrameTransform } from '../../src/compiler/structure/weather/weathering';
import type { IntVec3 } from '../../src/project/structure/contract';
import type { InteriorVolumeAst } from '../../src/project/structure/interiorDef';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/hooksBridge';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';

const partition = (id: string, overrides: Partial<PartitionVolumeSpec>): PartitionVolumeSpec => ({
  kind: 'partition',
  id,
  style: 'sliding_shoji',
  axis: 'x',
  at_pos: 4,
  span_from: 2,
  span_to: 7,
  doorway_at: 4,
  doorway_width: 2,
  ...overrides,
});

// Non-zero room origin, both axes, resolved opening intervals including exact clipped
// widths, absent openings/leaves, and both extremes of the slide offset.
const cases: readonly [PartitionVolumeSpec, readonly number[], readonly number[]][] = [
  [partition('default', {}), [4, 5], [4, 5]],
  [
    partition('right_clipped', {
      axis: 'z',
      at_pos: 9,
      span_from: 13,
      span_to: 17,
      doorway_at: 15,
      doorway_width: 1,
      open_ratio: 1,
    }),
    [15],
    [15],
  ],
  [
    partition('left_clipped', {
      style: 'fusuma',
      at_pos: 8,
      span_from: 1,
      doorway_at: 2,
      doorway_width: 2,
      open_ratio: 0,
    }),
    [2, 3],
    [2, 3],
  ],
  [partition('single_cell', { at_pos: 10, doorway_width: 1 }), [4], [4]],
  [partition('closed', { at_pos: 11, doorway_at: 2, doorway_width: 0 }), [], []],
  [partition('glass', { at_pos: 12, style: 'glass_wall' }), [4, 5], []],
  [partition('outside_door', { at_pos: 13, doorway_at: 2, doorway_width: 0 }), [], []],
  [
    partition('outside_default', { at_pos: 14, span_to: 40, doorway_at: 2, doorway_width: 0 }),
    [],
    [],
  ],
  [partition('outside_fixed', { at_pos: 16, doorway_at: 2, doorway_width: 0 }), [], []],
  [
    partition('empty_span', {
      at_pos: 15,
      span_from: 17,
      span_to: 20,
      doorway_at: 17,
      doorway_width: 0,
    }),
    [],
    [],
  ],
];

const room: InteriorRoomInput = {
  room_id: 'partition_room',
  kind: 'living',
  style_dna: resolveStyleDna(testStructureCatalog, { arch: 'japanese' }),
  architecture: {
    floor_pattern: 'tatami',
    baseboard: 'trim',
    wainscot: 'shoji_lattice',
    ceiling: 'slatted',
  },
  bounds_from: [1, 2, 1],
  bounds_to: [16, 8, 16],
  openings: [],
  volumes: cases.map(([spec]) => spec),
  seed: 42,
};

const volumes = buildSculptedVolumes(testStructureCatalog, room);
const ir: InteriorSubVoxelIR = {
  room_id: room.room_id,
  units_per_block: SUBVOXEL_UNITS_PER_BLOCK,
  boxes: volumes.boxes,
  clear_path_cells: [],
  corbel_blocked_cells: [],
};
const meta = emitPlayableInteriorMeta(testStructureCatalog, room, ir, [], 'timber_room');
const expectedDoorways = cases.flatMap(([spec, cells]) =>
  cells.map((u) => (spec.axis === 'x' ? [u, 3, spec.at_pos] : [spec.at_pos, 3, u])),
);
assert.deepEqual(volumes.doorway_clearances, expectedDoorways);
assert.deepEqual(
  meta.hooks.map((hook) => hook.id),
  cases.filter(([, , leaves]) => leaves.length > 0).map(([spec]) => `slide_${spec.id}`),
);

for (const [spec, , expectedCells] of cases) {
  const leaves = volumes.boxes.filter((box) => box.id.startsWith(`pt_${spec.id}_s`));
  const hook = meta.hooks.find((h) => h.id === `slide_${spec.id}`);
  assert.deepEqual(
    leaves.map((box) => box.id),
    expectedCells.map((u) => `pt_${spec.id}_s${u}`),
  );
  if (leaves.length === 0) {
    assert.equal(hook, undefined, spec.id);
    continue;
  }
  assert.ok(hook?.kind === 'slide', spec.id);
  const first = leaves[0]!;
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const [x0, y0, z0] = first.from_16;
  const [x1, , z1] = first.to_16;
  assert.deepEqual(hook.position, [(x0 + x1) / (2 * u), y0 / u, (z0 + z1) / (2 * u)]);
  assert.deepEqual(hook.pivot, hook.position);
  assert.equal(hook.travel, expectedCells.length);
  assert.equal(hook.facing, spec.axis === 'x' ? 'north' : 'west');
  assert.equal(hook.target_id, spec.id);
}

assert.deepEqual(buildSculptedVolumes(testStructureCatalog, room), volumes);
assert.deepEqual(emitPlayableInteriorMeta(testStructureCatalog, room, ir, [], 'timber_room'), meta);

// Authored coordinates are in local room space, including one-sided defaults.
// Keep the room asymmetric and off the origin to expose axis swaps and midpoint rounding.
const localRoom: StructureRoomMeta = {
  name: 'frame_room',
  kind: 'living',
  acousticSpace: 'timber_room',
  from: [2, 1, 3],
  to: [13, 7, 12],
  enclosed: true,
};

type PartitionAst = Extract<InteriorVolumeAst, { kind: 'partition' }>;
const authored = (id: string, patch: Partial<PartitionAst>): PartitionAst => ({
  kind: 'partition',
  id,
  style: 'sliding_shoji',
  axis: 'x',
  at_pos: 0,
  ...patch,
});

const frameCases: readonly [PartitionAst, readonly [number, number], number, readonly number[]][] =
  [
    [authored('from_only', { span_from: 6 }), [6, 12], 7, [9, 10]],
    [authored('to_only', { axis: 'z', at_pos: 8, span_to: 8 }), [4, 8], 8, [6, 7]],
    [
      authored('explicit', {
        at_pos: 9,
        span_from: 3,
        span_to: 10,
        doorway_at: 4,
        doorway_width: 3,
      }),
      [3, 10],
      9,
      [4, 5, 6],
    ],
    [authored('default_even', {}), [3, 12], 7, [7, 8]],
    [authored('high_clip', { doorway_at: 12, doorway_width: 3 }), [3, 12], 7, [12]],
    [authored('low_clip', { axis: 'z', doorway_at: 2, doorway_width: 3 }), [4, 11], 7, [4]],
    [authored('closed', { doorway_at: 5, doorway_width: 0 }), [3, 12], 7, []],
    [authored('narrow', { doorway_width: 1 }), [3, 12], 7, [7, 8]],
    [authored('single_span', { span_from: 5, span_to: 5 }), [5, 5], 7, [5]],
    [authored('outside_door', { doorway_at: 20 }), [3, 12], 7, []],
    [authored('empty_from', { span_from: 14 }), [14, 12], 7, []],
    [authored('empty_to', { axis: 'z', span_to: 2 }), [4, 2], 7, []],
    [authored('outside_fixed', { at_pos: 20 }), [3, 12], 20, []],
    [authored('clipped_default', { span_from: 1, span_to: 20 }), [1, 20], 7, [10, 11]],
  ];

const placeRoom = (frame: FrameTransform): StructureRoomMeta => {
  const a = applyFrame(localRoom.from, frame);
  const b = applyFrame(localRoom.to, frame);
  return {
    ...localRoom,
    from: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
    to: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
  };
};

const lowerPartitions = (frame: FrameTransform) => {
  const placed = placeRoom(frame);
  const op = transformInteriorOpByFrame(
    testStructureCatalog,
    {
      op: 'interior',
      room: placed.name,
      volumes: frameCases.map(([ast]) => ast),
      props: [],
      groups: [],
      stories: [],
      draperies: [],
    },
    frame,
    placed,
  );
  return lowerInteriorAstToInput(testStructureCatalog, op, placed, [], 42).roomInput;
};

const localCell = (axis: 'x' | 'z', fixed: number, u: number): IntVec3 =>
  axis === 'x' ? [u, 2, fixed] : [fixed, 2, u];

const assertPartitionFrame = (frame: FrameTransform): void => {
  const placed = lowerPartitions(frame);
  assert.equal(placed.volumes.length, frameCases.length);
  for (const [ast, [lo, hi], fixed, opening] of frameCases) {
    const spec = placed.volumes.find((v) => v.id === ast.id);
    assert.ok(spec?.kind === 'partition');
    const message = `${ast.id}: ${JSON.stringify(frame)}`;
    const map = (u: number) => applyFrame(localCell(ast.axis, fixed, u), frame);
    const a = map(lo);
    const b = map(lo + 1);
    const k = a[0] === b[0] ? 2 : 0;
    assert.equal(spec.axis, k === 0 ? 'x' : 'z', message);
    assert.equal(spec.at_pos, a[k === 0 ? 2 : 0], message);
    const reversed = b[k] < a[k];
    assert.deepEqual(
      [spec.span_from, spec.span_to],
      reversed ? [map(hi)[k], a[k]] : [a[k], map(hi)[k]],
      message,
    );
    const expected = opening.map(map).sort((p, q) => p[k] - q[k]);
    assert.equal(spec.doorway_width, expected.length, message);
    if (expected.length > 0) assert.equal(spec.doorway_at, expected[0]![k], message);
    const output = buildSculptedVolumes(testStructureCatalog, { ...placed, volumes: [spec] });
    assert.deepEqual(output.doorway_clearances, expected, message);
    if (lo > hi || ast.id === 'outside_fixed') assert.equal(output.boxes.length, 0, message);
  }
  assert.deepEqual(lowerPartitions(frame), placed);
};

assertPartitionFrame({ rotate: 0, mirrorX: false, offset: [0, 0, 0] });
assertPartitionFrame({ rotate: 0, mirrorX: false, offset: [21, 5, 30] });
for (const rotate of [0, 90, 180, 270] as const) {
  for (const mirrorX of [false, true]) {
    assertPartitionFrame({ rotate, mirrorX, offset: [-21, 5, -30] });
  }
}

// Compile-time contract: neither a raw AST nor a fully populated unframed partition
// can reach lowering. Each resolved coordinate is mandatory at both boundaries.
type FramedPartition = Extract<FramedInteriorVolume, { kind: 'partition' }>;
type Coordinate = 'span_from' | 'span_to' | 'doorway_at' | 'doorway_width';
type AssertFalse<T extends false> = T;
type AcceptsMissing<T, K extends keyof T> = K extends keyof T
  ? Omit<T, K> extends T
    ? true
    : false
  : never;
type _RawPartitionRejected = AssertFalse<PartitionAst extends FramedPartition ? true : false>;
type _ExplicitPartitionRejected = AssertFalse<
  PartitionVolumeSpec extends FramedPartition ? true : false
>;
type _FramedCoordinatesRequired = AssertFalse<AcceptsMissing<FramedPartition, Coordinate>>;
type _CompiledCoordinatesRequired = AssertFalse<AcceptsMissing<PartitionVolumeSpec, Coordinate>>;
