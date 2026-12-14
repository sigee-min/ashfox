import assert from 'node:assert/strict';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import { createRoomIndex } from '../../src/compiler/structure/ops/roomIndex';
import { facadeFixture } from '../support/facade';

type Target = Parameters<ReturnType<typeof facadeFixture>['place']>[0][number];
const hall: StructureRoomMeta = {
  name: 'hall',
  kind: 'hall',
  acousticSpace: 'timber_room',
  enclosed: true,
  from: [0, 0, 0],
  to: [95, 4, 6],
};
const at = (at: number, width = 1) =>
  ({ kind: 'window', width, height: 1, placement: { mode: 'at', at } }) as const;
const fixture = (count: number) => {
  const { place, result } = facadeFixture(
    Array.from({ length: count }, (_, i) => ({
      ...hall,
      name: String(i),
      from: [(i % 8) * 8, 0, Math.floor(i / 8) * 8],
      to: [(i % 8) * 8 + 6, 4, Math.floor(i / 8) * 8 + 6],
    })),
  );
  return {
    output: result.metadata,
    place: (targets: Target[], ...positions: number[]) =>
      place(
        targets,
        positions.map((n) => at(n)),
      ),
  };
};

const north: Target = { room: '0', wall: 'north' };
const east: Target = { room: '0', wall: 'east' };
const other: Target = { room: '1', wall: 'north' };

{
  const { output, place } = fixture(2);
  assert.throws(() => place([north, other, east, north], 0), /structure\.opening-overlap/);
  assert.equal(output.length, 0);
  place([north, other, east], 0);
  place([north], 1, 4);
  assert.deepEqual(
    output.map(({ room, wall, from }) => [room, wall, from]),
    [
      ['0', 'north', [1, 2, 0]],
      ['1', 'north', [9, 2, 0]],
      ['0', 'east', [6, 2, 1]],
      ['0', 'north', [2, 2, 0]],
      ['0', 'north', [5, 2, 0]],
    ],
  );
  assert.throws(() => place([north], 2, 2), /structure\.opening-overlap/);
  assert.throws(() => place([north], 2, 5), /structure\.facade-out-of-bounds/);
  assert.equal(output.length, 5);
  place([north], 2);
  assert.throws(() => place([north], 2), /structure\.opening-overlap/);
}

for (const count of [32, 64]) {
  const { output, place } = fixture(count);
  let candidates = 0;
  for (let i = 0; i < count; i++) {
    place([{ room: String(i), wall: 'north' }], 0);
    const opening = output[i]!;
    const { room, from } = opening;
    // Count both pre-filter visits and actual rectangle comparisons.
    Object.defineProperties(opening, {
      room: {
        get: () => {
          candidates++;
          return room;
        },
      },
      from: {
        get: () => {
          candidates++;
          return from;
        },
      },
    });
  }
  place([east], 0);
  assert.equal(candidates, 0);
  assert.throws(() => place([north], 0), /structure\.opening-overlap/);
  assert.equal(candidates, 1);
}

{
  const first = { ...north, room: hall.name };
  const start = () =>
    facadeFixture([
      { ...hall, from: [0, 0, 1] },
      { ...hall, name: 'short', from: [2, 0, 0], to: [4, 4, 6] },
    ]);
  const clean = start(),
    retry = start();
  const crossing = { ...east, room: 'short', wall: 'west' } as const;
  const short = { ...crossing, wall: 'north' } as const;
  assert.throws(
    () => retry.place([first, { ...first, room: 'missing' }], [at(1)]),
    /structure\.unknown-room/,
  );
  assert.throws(() => retry.place([first, short], [at(1)]), /structure\.facade-out-of-bounds/);
  assert.throws(() => retry.place([first, first], [at(1)]), /structure\.opening-overlap/);
  assert.deepEqual(retry.result, clean.result);
  for (const run of [clean, retry]) {
    run.place([first], [at(1)]);
    assert.throws(() => run.place([crossing], [at(0)]), /structure\.opening-overlap/);
    run.place([short, first], [at(0)]);
    assert.equal(run.result.metadata.length, 3);
  }
  assert.deepEqual(retry.result, clean.result);
}

const stage = (...specs: ReturnType<typeof at>[]) => {
  const { place, result } = facadeFixture([hall]);
  place([{ ...north, room: hall.name }], specs);
  return result.metadata;
};
{
  let generated = 0;
  const { place, result } = facadeFixture([hall]);
  const repeat = {
    kind: 'window',
    width: 1,
    height: 1,
    placement: { mode: 'repeat', count: 94, margin: 0 },
    get hinge() {
      generated++;
      return undefined;
    },
  } as const;
  assert.throws(
    () =>
      place(
        [{ ...north, room: hall.name }],
        Array.from({ length: 1000 }, () => repeat),
      ),
    /opening-overlap .* at 1,2,0/,
  );
  assert.equal(generated, 2);
  assert.deepEqual(result, { metadata: [], writes: [] });
  place([{ ...north, room: hall.name }], [at(0)]);
  assert.equal(result.metadata.length, 1);
}
{
  assert.throws(() => stage(at(0, 3), at(2, 2)), /opening-overlap .* at 3,2,0/);
  assert.throws(() => stage(at(8, 1), at(8, 1), at(1, 1), at(1, 1)), /opening-overlap .* at 2,2,0/);
  assert.deepEqual(
    stage(at(3, 2), at(0, 3)).map((m) => m.from[0]),
    [1, 4],
  );
}
for (const count of [64, 128]) {
  const index = createRoomIndex([64, 10, 64]);
  let reads = 0;
  for (let i = 0; i < count; i++) {
    const x = (i % 16) * 4,
      z = Math.floor(i / 16) * 4;
    const room: StructureRoomMeta = {
      ...hall,
      name: String(i),
      from: [x, 0, z],
      to: [x + 3, 4, z + 3],
    };
    assert.equal(index.overlappingRoom(room), undefined);
    index.registerRoom(room);
    const { from } = room;
    Object.defineProperty(room, 'from', {
      get() {
        reads++;
        return from;
      },
    });
  }
  assert.equal(reads, 0);
  assert.equal(index.overlappingRoom({ from: [0, 4, 0], to: [3, 8, 3] }), undefined);
  const lastZ = (count / 16) * 4 - 1;
  assert.equal(index.overlappingRoom({ from: [0, 0, lastZ], to: [3, 4, lastZ + 3] }), undefined);
  assert.equal(index.overlappingRoom({ from: [1, 1, 1], to: [8, 5, 8] })?.name, '0');
}
