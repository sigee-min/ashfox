import assert from 'node:assert/strict';
import { compileDrapery } from '../../src/compiler/structure/interior/drapery';
import { transformInteriorOpByFrame } from '../../src/compiler/structure/interior/frameOp';
import { expandDraperyForRoom } from '../../src/compiler/structure/interior/lowerProps';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import { applyLinear, type FrameTransform } from '../../src/compiler/structure/weather/weathering';
import type { Vec3 } from '../../src/model/identity';
import type {
  InteriorDraperySpec,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';

const routingRoom: StructureRoomMeta = {
  name: 'routing',
  kind: 'living',
  acousticSpace: 'timber_room',
  from: [0, 0, 0],
  to: [40, 20, 40],
  enclosed: true,
};

const placedDrapery = (spec: InteriorDraperySpec, frame: FrameTransform) => {
  const op = transformInteriorOpByFrame(
    {
      op: 'interior',
      room: routingRoom.name,
      volumes: [],
      groups: [],
      props: [],
      draperies: [spec],
      stories: [],
    },
    frame,
    routingRoom,
  );
  return op.draperies.flatMap((d) =>
    expandDraperyForRoom(d, routingRoom, []).flatMap(compileDrapery),
  );
};

const placePoint16 = (point: Vec3, frame: FrameTransform): Vec3 => {
  const [x, y, z] = applyLinear(point, frame);
  return [x + 16 * frame.offset[0], y + 16 * frame.offset[1], z + 16 * frame.offset[2]];
};

const placeBox16 = (box: SubVoxelBoxIR, frame: FrameTransform): SubVoxelBoxIR => {
  const a = placePoint16(box.from_16, frame);
  const b = placePoint16(box.to_16, frame);
  return {
    ...box,
    from_16: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
    to_16: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
  };
};

const roundBox = (box: SubVoxelBoxIR) => ({
  ...box,
  from_16: box.from_16.map((v) => Math.round(v * 1e8) / 1e8),
  to_16: box.to_16.map((v) => Math.round(v * 1e8) / 1e8),
});

const xPipe: InteriorDraperySpec = {
  id: 'route',
  kind: 'pipes',
  on_target: 'ceiling_span',
  from_16: [32, 64, 48],
  to_16: [96, 80, 48],
  sag_16: 4,
};

const assertCompanionOffset = (spec: InteriorDraperySpec, dx: number, dz: number): void => {
  const cable = compileDrapery({ ...spec, kind: 'cables' });
  const count = cable.length / 2;
  assert.ok(Number.isInteger(count) && count > 1);
  for (let i = 0; i < count; i += 1) {
    const [main, sub] = [cable[i]!, cable[i + count]!];
    assert.equal(main.id, `${spec.id}:main_${i}`);
    assert.equal(sub.id, `${spec.id}:sub_${i}`);
    const centerDelta = (axis: 0 | 2) =>
      (sub.from_16[axis] + sub.to_16[axis] - main.from_16[axis] - main.to_16[axis]) / 2;
    assert.ok(Math.abs(centerDelta(0) - dx) < 1e-8);
    assert.ok(Math.abs(centerDelta(2) - dz) < 1e-8);
  }
};

const testRoutingTopology = (): void => {
  const pipe = compileDrapery(xPipe);
  assert.deepEqual(
    pipe.map((b) => [b.id, b.from_16, b.to_16]),
    [
      ['route:run_a', [31, 63, 47], [65, 65, 49]],
      ['route:elbow', [62.7, 62.7, 46.7], [65.3, 81.3, 49.3]],
      ['route:run_b', [63, 79, 47], [97, 81, 49]],
    ],
  );
  assertCompanionOffset(xPipe, 0, 1);
  assertCompanionOffset({ ...xPipe, to_16: [32, 80, 112] }, -1, 0);
  assertCompanionOffset({ ...xPipe, facing: 'north' }, 0, -1);
};

const assertRoutingFrames = (spec: InteriorDraperySpec): void => {
  const base = compileDrapery(spec);
  const horizontalSpan = spec.from_16[0] !== spec.to_16[0] || spec.from_16[2] !== spec.to_16[2];
  for (const rotate of [0, 90, 180, 270] as const) {
    for (const mirrorX of [false, true]) {
      const frame: FrameTransform = { rotate, mirrorX, offset: [12, 3, 18] };
      const expected = base.map((b) => roundBox(placeBox16(b, frame)));
      const message = `${spec.id} ${spec.kind}, rotate ${rotate}, mirror ${mirrorX}`;
      assert.deepEqual(placedDrapery(spec, frame).map(roundBox), expected, message);
      if (!mirrorX && !spec.facing && horizontalSpan) {
        const direct = compileDrapery({
          ...spec,
          from_16: placePoint16(spec.from_16, frame),
          to_16: placePoint16(spec.to_16, frame),
        });
        assert.deepEqual(direct.map(roundBox), expected, `direct ${message}`);
      }
    }
  }
};

const testRoutingFrames = (): void => {
  const variants: readonly InteriorDraperySpec[] = [
    xPipe,
    { ...xPipe, id: 'z', to_16: [32, 80, 112] },
    { ...xPipe, id: 'reverse', from_16: xPipe.to_16, to_16: xPipe.from_16 },
    { ...xPipe, id: 'diagonal', to_16: [96, 80, 112] },
    { ...xPipe, id: 'vertical', to_16: [32, 80, 48] },
    { ...xPipe, id: 'explicit', to_16: [96, 80, 72], facing: 'north' },
  ];
  for (const spec of variants) {
    assertRoutingFrames(spec);
    assertRoutingFrames({ ...spec, kind: 'cables' });
  }
};

testRoutingTopology();
testRoutingFrames();
console.log('ashfox drapery routing frame tests ok');
