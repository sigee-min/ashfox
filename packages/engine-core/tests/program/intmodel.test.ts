import assert from 'node:assert/strict';
import type { AssetProfile } from '../../src/compiler/assets/contract';
import type { InteriorPropSpec } from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorAccess } from '../../src/compiler/structure/interior/facingAccess';
import { modelMask } from '../../src/compiler/structure/interior/modelPlacement';
import { propFootprintCoords } from '../../src/compiler/structure/interior/propFootprint';
import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { DEFAULT_TRAITS } from '../../src/project/program/syntax/schemas';
import { makeRoom, openGridOf } from '../support/facing';
import { solveRoom } from '../support/interior';

const elbow: AssetProfile = {
  ...DEFAULT_TRAITS,
  id: 'work:elbow',
  sockets: [],
  supportSurfaces: [],
  bounds: { min: [-2, -0.25, 1], max: [0, 0.75, 3] },
  footprint: [
    [-2, 1, 0, 2],
    [-2, 1, -1, 3],
    [-2, 1, 0, 2],
  ],
};
assert.deepEqual(modelMask(elbow), [
  [-2, 1, 0, 2],
  [-2, 2, -1, 3],
]);
assert.deepEqual(modelMask({ ...elbow, bounds: { ...elbow.bounds, max: [1e8, 1, 2] } }), []);
const model: InteriorPropSpec = {
  kind: 'custom_prop',
  asset_alias: 'test#model',
  profile: { ...elbow, footprint: modelMask(elbow) },
  id: 'work',
  material: 'metal',
  at: [3, 1, 3],
  size: [2, 2],
  facing: 'north',
  facing_explicit: true,
  at_explicit: true,
};
for (const [facing, empty] of [
  ['north', [4, 4]],
  ['east', [3, 4]],
  ['south', [3, 3]],
  ['west', [4, 3]],
] as const) {
  const spec = { ...model, facing };
  const expected = [
    [3, 3],
    [4, 3],
    [3, 4],
    [4, 4],
  ].filter(([x, z]) => x !== empty[0] || z !== empty[1]);
  assert.deepEqual(propFootprintCoords(spec, 3, 3), expected, facing);
  const room = makeRoom([spec]);
  const { open } = openGridOf(room);
  const solved = solveRoom(room);
  const colliders = solved.custom_mounts[0]!.colliders;
  assert.equal(colliders.length, 2);
  const clear = (x: number, z: number) =>
    solved.circulation.clear_path_cells.some(([a, , b]) => a === x && b === z);
  assert.ok(clear(empty[0], empty[1]) && open(empty[0], empty[1]), facing);
  for (const [x, z] of expected) {
    assert.ok(!clear(x!, z!) && !open(x!, z!), facing);
    assert.ok(
      colliders.some(
        ({ from, to }) =>
          from[0] <= x! &&
          x! < to[0] &&
          from[2] <= z! &&
          z! < to[2] &&
          from[1] === 1 &&
          to[1] === 2,
      ),
    );
  }
}

const cube: AssetProfile = {
  ...elbow,
  bounds: { min: [0, 0, 0], max: [1, 1, 1] },
  footprint: [[0, 0, 1, 1]],
  access: ['north'],
};
const placing = (profile: AssetProfile): InteriorPropSpec => ({ ...model, profile, size: [1, 1] });
for (const join of ['run', 'corner', 'none'] as const) {
  const a = placing({ ...cube, join });
  for (const facing of ['east', 'north'] as const) {
    const b: InteriorPropSpec = { ...a, id: 'next', at: [4, 1, 3], facing };
    const { custom_mounts, boxes } = compileInteriorProps([a, b], makeRoom([]).style_dna, 0);
    assert.equal(boxes.length, 0);
    const connected = join === 'corner' || (join === 'run' && facing === 'north');
    assert.equal(Boolean(custom_mounts[0]!.joins?.right), connected);
    assert.equal(
      Boolean(custom_mounts[1]!.joins?.[facing === 'east' ? 'back' : 'left']),
      connected,
    );
  }
}
const desk: InteriorPropSpec = { ...placing(cube), facing: 'east' };
for (const collision of ['solid', 'flat', 'none'] as const) {
  const blocker: InteriorPropSpec = {
    ...placing({ ...cube, collision, access: [] }),
    id: 'block',
    at: [4, 1, 3],
  };
  const room = makeRoom([desk, blocker]);
  assert.deepEqual(
    evaluateInteriorAccess(room, openGridOf(room).grid).blocked_station_ids,
    collision === 'solid' ? ['work'] : [],
  );
}

const hinged = placing({
  ...cube,
  sockets: [
    {
      id: 'hinge',
      schema: 'std.door_hinge',
      position: [8, 8, 0],
      normal: [0, 0, -1],
      rotation: [0, 0, 0],
      space: '3d',
      props: { target_id: 'panel', swing_deg: 90, pivot_offset: [0.25, 0, 0] },
    },
  ],
});
const cabinet = solveRoom(makeRoom([{ ...hinged, facing: 'east' }]));
const hinge = cabinet.hooks.find((h) => h.kind === 'hinge');
assert.ok(hinge?.kind === 'hinge');
assert.deepEqual(hinge.position, [4, 1.5, 3.5]);
assert.deepEqual(hinge.pivot, [4, 1.5, 3.75]);
assert.deepEqual(
  cabinet.anchors.find((a) => a.schema === 'std.door_hinge')!.props.pivot_offset,
  [0, 0, 0.25],
);
