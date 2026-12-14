import { readPaletteState as asState } from '../../src/project/structure/block';
import { literal as toLiteral } from '../support/blocks';
import { facadeFixture } from '../support/facade';
import {
  applyFrame,
  composeFrames,
  mirrorFrame,
  transformBlockState,
  IDENTITY_FRAME,
} from '../../src/compiler/structure/weather/weathering';
import assert from 'node:assert/strict';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import type { CardinalFacing, FacadeOpeningSpec } from '../../src/project/structure/contract';

const pane = (at: number, frame?: string): FacadeOpeningSpec => ({
  kind: 'window',
  width: 2,
  height: 2,
  frame,
  placement: { mode: 'at', at },
});

const fixture = (span = 5, wall: 'north' | 'east' = 'north', frame = IDENTITY_FRAME) => {
  const room: StructureRoomMeta = {
    name: 'hall',
    kind: 'hall',
    acousticSpace: 'timber_room',
    enclosed: true,
    from: [0, 0, 0],
    to: [span + 1, 6, span + 1],
  };
  const { place, result } = facadeFixture([room], frame);
  return {
    place: (openings: FacadeOpeningSpec[], walls: readonly CardinalFacing[] = [wall]) =>
      place(
        walls.map((wall) => ({ room: room.name, wall })),
        openings,
      ),
    result,
  };
};

const reject = (openings: FacadeOpeningSpec[], span = 5) => {
  const conflicts: string[] = [];
  for (const order of [openings, [...openings].reverse()]) {
    const { place, result } = fixture(span);
    assert.throws(
      () => place(order),
      (error: Error) => {
        assert.match(error.message, /structure\.opening-overlap .*hall\.north/);
        conflicts.push(error.message);
        return true;
      },
    );
    assert.deepEqual(result, { metadata: [], writes: [] });
  }
  assert.equal(conflicts[0], conflicts[1]);
};

const left = pane(0, 'rock');
const repeat: FacadeOpeningSpec = {
  ...left,
  placement: { mode: 'repeat', count: 2, margin: 0 },
};
reject([repeat], 4);
reject([left, pane(2, 'rock')]);
reject([left, pane(2)]);
reject([left, pane(3, 'wood')]);
reject([pane(0, 'rock/a'), pane(3, 'rock/b')]);
reject([left, pane(1)]);
reject([
  { ...left, lintel: 'wood', recess: 1 },
  { ...pane(0), yOffset: 3 },
]);

for (const wall of ['north', 'east'] as const) {
  const expected = fixture(5, wall);
  expected.place([repeat]);
  assert.equal(expected.result.metadata.length, 2);
  const puts = expected.result.writes.filter((write) => write.length === 5);
  assert.equal(puts.length, 14);
  for (const y of [2, 3]) {
    for (let u = 0; u <= 6; u++) {
      const pos = wall === 'north' ? [u, y, 0] : [6, y, u];
      const state = u % 3 === 0 ? 'rock' : 'minecraft:glass_pane';
      assert.deepEqual(
        puts.find((write) => pos.every((n, i) => write[i] === n)),
        [...pos, state, null],
      );
    }
  }
  const right = pane(3, 'stone');
  for (const order of [
    [left, right],
    [right, left],
  ]) {
    const { place, result } = fixture(5, wall);
    place(order);
    assert.deepEqual(result, expected.result);
  }
}

{
  const { place, result } = fixture();
  place([left]);
  const before = structuredClone(result);
  assert.throws(() => place([pane(2)]), /structure\.opening-overlap/);
  assert.throws(() => place([pane(3, 'wood')]), /structure\.opening-overlap/);
  assert.deepEqual(result, before);
  place([pane(3, 'stone')]);
  assert.equal(result.writes.length, 22);
}

{
  const { place, result } = fixture(4);
  place([left, { ...pane(2, 'wood'), yOffset: 3 }]);
  assert.equal(result.metadata.length, 2);
}

for (const walls of [
  ['north', 'west'],
  ['west', 'north'],
] as const) {
  const [first, second] = walls;
  const shared = fixture();
  shared.place([left], walls);
  assert.equal(shared.result.metadata.length, 2);
  for (const y of [2, 3]) {
    assert.deepEqual(
      shared.result.writes.filter(([x, h, z]) => x === 0 && h === y && z === 0),
      [[0, y, 0, 'rock', null]],
    );
  }

  const { place, result } = fixture();
  place([left], [first]);
  const before = structuredClone(result);
  assert.throws(() => place([pane(0, 'wood')], [second]), /structure\.opening-overlap/);
  assert.throws(() => place([left], [second, first]), /structure\.opening-overlap/);
  assert.deepEqual(result, before);
  place([pane(0, 'stone')], [second]);
  assert.deepEqual(result, shared.result);
}

const checkFrame = (
  wall: 'north' | 'east',
  rotate: 0 | 90 | 180 | 270,
  axis: 'x' | 'z' | undefined,
) => {
  const frame = composeFrames(
    { ...IDENTITY_FRAME, rotate },
    axis ? mirrorFrame(axis, 0) : IDENTITY_FRAME,
  );
  const specs: FacadeOpeningSpec[] = [
    { kind: 'door', width: 1, height: 2, hinge: 'right', placement: { mode: 'at', at: 0 } },
    { kind: 'door', width: 3, height: 2, placement: { mode: 'at', at: 'center' } },
    { kind: 'door', width: 2, height: 2, placement: { mode: 'at', at: 6 } },
  ];
  const local = fixture(8, wall);
  local.place(specs);
  const world = fixture(8, wall, frame);
  world.place(specs);
  const map = (x: number, y: number, z: number) => {
    const [dx, dy, dz] = applyFrame([x - 4.5, y, z - 4.5], frame);
    return [dx + 4.5, dy, dz + 4.5] as const;
  };
  for (const [x, y, z, state] of local.result.writes) {
    if (typeof state !== 'string') continue;
    const pos = map(Number(x), Number(y), Number(z));
    const match = world.result.writes.find(
      (w) => w.length === 5 && pos.every((v, i) => w[i] === v),
    );
    assert.deepEqual(match, [...pos, toLiteral(transformBlockState(asState(state), frame)), null]);
  }
  for (const m of local.result.metadata) {
    const a = map(...m.from),
      b = map(...m.to);
    const found = world.result.metadata.find((n) =>
      n.from.every((v, i) => v === Math.min(a[i]!, b[i]!)),
    );
    assert.deepEqual(
      found?.to,
      a.map((v, i) => Math.max(v, b[i]!)),
    );
    if (m.hinge) assert.equal(found?.hinge, axis ? 'left' : 'right');
  }
};
for (const wall of ['north', 'east'] as const) {
  for (const rotate of [0, 90, 180, 270] as const) {
    for (const axis of [undefined, 'x', 'z'] as const) checkFrame(wall, rotate, axis);
  }
}

{
  const { place, result } = fixture();
  const bay: FacadeOpeningSpec = { ...pane(1), kind: 'bay_window', width: 3, yOffset: 1 };
  assert.throws(() => place([bay], ['south', 'north']), /structure\.out-of-bounds/);
  assert.deepEqual({ ...result }, { metadata: [], writes: [] });
  place([bay], ['south']);
  assert.deepEqual(
    result.metadata[0]?.bayGlazingFootprint?.map((g) => [g.role, g.from, g.to]),
    [
      ['front', [2, 2, 7], [4, 3, 7]],
      ['side', [2, 2, 6], [2, 3, 6]],
      ['side', [4, 2, 6], [4, 3, 6]],
    ],
  );
}
{
  const { place, result } = fixture();
  const porch = { depth: 2, floor: 'rock/base', steps: 'oak_stairs/step' };
  place([{ ...pane(1), kind: 'door', porch }], ['south']);
  assert.deepEqual(
    result.writes.slice(-4).map((w) => w[4]),
    ['base', 'step', 'step', 'base'],
  );
}
