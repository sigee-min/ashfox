import { readPaletteState as asState } from '../../src/project/structure/block';
import { testStructureCatalog } from '../support/look';
import { IDENTITY_FRAME } from '../../src/compiler/structure/weather/weathering';
import assert from 'node:assert/strict';
import type {
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../src/compiler/structure/contract';
import { stageFacadeTarget } from '../../src/compiler/structure/ops/facade';
import { createOpeningPlan } from '../../src/compiler/structure/ops/openingPlan';
import { createRoomIndex } from '../../src/compiler/structure/ops/roomIndex';
import { runFacadeOp } from '../../src/compiler/structure/ops/jigsaw';

type Target = Parameters<typeof runFacadeOp>[2]['targets'][number];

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
      testStructureCatalog.blocks,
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
      IDENTITY_FRAME,
      rooms,
      output,
      () => {},
      () => {},
      (state) => ({ state: asState(state), assetAlias: null }),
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
  assert.equal(candidates, 1);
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

const hall: StructureRoomMeta = {
  name: 'hall',
  kind: 'hall',
  acousticSpace: 'timber_room',
  enclosed: true,
  from: [0, 0, 0],
  to: [95, 4, 6],
};
const fail = (code: string, message: string): never => {
  throw new Error(code + ' ' + message);
};
const target = {
  room: hall,
  wall: 'north',
  localWall: 'north',
  mirrored: false,
  reverse: false,
  ownerPath: 'fixture',
  blocks: testStructureCatalog.blocks,
  fail,
  resolve: (state: string) => ({ state: asState(state), assetAlias: null }),
} as const;
{
  let writes = 0;
  let generated = 0;
  const cells = new Map();
  const write = () => {
    writes++;
  };
  const plan = createOpeningPlan({ cells, fail, put: write, carve: write });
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
      stageFacadeTarget(
        target,
        Array.from({ length: 1000 }, () => repeat),
        plan,
      ),
    /opening-overlap .* at 1,2,0/,
  );
  assert.equal(generated, 2);
  assert.equal(writes, 0);
  assert.equal(cells.size, 0);
}
{
  const at = (at: number, width: number) =>
    ({ kind: 'window', width, height: 1, placement: { mode: 'at', at } }) as const;
  const stage = (...specs: ReturnType<typeof at>[]) =>
    stageFacadeTarget(
      target,
      specs,
      createOpeningPlan({ cells: new Map(), fail, put: () => {}, carve: () => {} }),
    );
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
