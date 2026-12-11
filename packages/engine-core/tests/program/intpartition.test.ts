import assert from 'node:assert/strict';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type PartitionVolumeSpec,
} from '../../src/compiler/structure/interior/contract';
import { parseClosedStyleDna } from '../../src/compiler/structure/interior/styleDna';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/metaHooks';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';

const partition = (id: string, overrides: Partial<PartitionVolumeSpec>): PartitionVolumeSpec => ({
  kind: 'partition',
  id,
  style: 'sliding_shoji',
  axis: 'x',
  at_pos: 4,
  span_from: 2,
  span_to: 7,
  ...overrides,
});

// Non-zero room origin, both axes, rounded default midpoint, clipped doors, width
// normalization, absent openings/leaves, and both extremes of the slide offset.
const cases: readonly [PartitionVolumeSpec, readonly number[], readonly number[]][] = [
  [partition('default', {}), [4, 5], [4, 5]],
  [
    partition('right_clipped', { axis: 'z', at_pos: 9, span_from: 13, span_to: 17, open_ratio: 1 }),
    [15],
    [15],
  ],
  [
    partition('left_clipped', {
      style: 'fusuma',
      at_pos: 8,
      span_from: 1,
      doorway_at: 1,
      doorway_width: 3,
      open_ratio: 0,
    }),
    [2, 3],
    [2, 3],
  ],
  [partition('narrow', { at_pos: 10, doorway_width: 1 }), [4, 5], [4, 5]],
  [partition('closed', { at_pos: 11, doorway_width: 0 }), [], []],
  [partition('glass', { at_pos: 12, style: 'glass_wall' }), [4, 5], []],
  [partition('outside_door', { at_pos: 13, doorway_at: 16 }), [], []],
  [partition('outside_default', { at_pos: 14, span_to: 40 }), [], []],
  [partition('outside_fixed', { at_pos: 16 }), [], []],
  [partition('empty_span', { at_pos: 15, span_from: 17, span_to: 20 }), [], []],
];

const room: InteriorRoomInput = {
  room_id: 'partition_room',
  kind: 'living',
  style_dna: parseClosedStyleDna({ arch: 'japanese' }),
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

const volumes = buildSculptedVolumes(room);
const ir: InteriorSubVoxelIR = {
  room_id: room.room_id,
  units_per_block: SUBVOXEL_UNITS_PER_BLOCK,
  boxes: volumes.boxes,
  clear_path_cells: [],
  corbel_blocked_cells: [],
};
const meta = emitPlayableInteriorMeta(room, ir, [], 'timber_room');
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

assert.deepEqual(buildSculptedVolumes(room), volumes);
assert.deepEqual(emitPlayableInteriorMeta(room, ir, [], 'timber_room'), meta);
