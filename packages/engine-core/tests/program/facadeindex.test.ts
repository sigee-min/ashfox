import assert from 'node:assert/strict';
import type {
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../src/compiler/structure/contract';
import { runFacadeOp } from '../../src/compiler/structure/ops/jigsaw';

type Target = Parameters<typeof runFacadeOp>[1]['targets'][number];

const fixture = (count: number) => {
  const rooms = new Map<string, StructureRoomMeta>();
  for (let i = 0; i < count; i++) {
    const name = String(i);
    rooms.set(name, {
      name,
      kind: 'hall',
      acousticSpace: 'timber_room',
      enclosed: true,
      from: [i * 8, 0, 0],
      to: [i * 8 + 6, 4, 6],
    });
  }
  const output: StructureOpeningMeta[] = [];
  const place = (targets: Target[], ...positions: number[]) =>
    runFacadeOp(
      'fixture',
      {
        op: 'facade',
        targets,
        openings: positions.map((at) => ({
          kind: 'window',
          width: 1,
          height: 1,
          placement: { mode: 'at', at },
        })),
      },
      rooms,
      output,
      () => {},
      () => {},
      (state) => ({ state, assetAlias: null }),
      (code) => {
        throw new Error(code);
      },
    );
  return { output, place };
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
  assert.ok(candidates > 0);
}

{
  const { output, place } = fixture(2);
  output.push({
    kind: 'window',
    room: '0',
    wall: 'north',
    from: [1, 2, 0],
    to: [1, 2, 0],
  });
  assert.throws(() => place([north], 0), /structure\.opening-overlap/);
  place([east, other], 0);
  assert.equal(output.length, 3);
}
