import { readPaletteState as asState } from '../../src/project/structure/block';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import * as gridQuery from '../../src/compiler/structure/gridQuery';
import { compileEvaluatedInteriors } from '../../src/compiler/structure/interior/compile';
import * as blockPhysics from '../../src/compiler/structure/meta/blockPhysics';
import { putVoxel } from '../../src/compiler/structure/ops/jigsaw';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { createEvalState, type EvalState } from '../../src/compiler/structure/weather/weathering';
import type { IntVec3 } from '../../src/project/structure/contract';
import type { InteriorRoomOp } from '../../src/project/structure/interiorDef';
import { parseStructureSource } from '../../src/project/structure/parse';

const FILE = 'truss.ashfox';
const CEILING = 4;
const PLANK = 'minecraft:oak_planks';
const CHAIN = 'minecraft:chain';
const AIR = 'minecraft:air';
const LANTERN = 'minecraft:lantern[hanging=true]';
const roomMeta = (name: string, from: IntVec3, to: IntVec3): StructureRoomMeta => ({
  name,
  kind: 'tavern',
  acousticSpace: 'timber_room',
  from,
  to,
  enclosed: true,
});
const hall = roomMeta('hall', [1, 0, 1], [5, CEILING, 5]);
const upper = roomMeta('upper', [4, CEILING, 4], [6, 8, 6]);
const above = roomMeta('above', [2, CEILING + 1, 2], [4, 9, 4]);
const columns = [
  [2, 7, 2],
  [3, 5, 2],
  [4, 8, 2],
  [2, 7, 3],
  [3, 6, 3],
  [4, 9, 3],
  [2, 7, 4],
  [3, 6, 4],
  [4, 7, 4],
] as const satisfies readonly IntVec3[];

const put = (state: EvalState, pos: IntVec3, block: string): void => {
  putVoxel(state, FILE, pos, asState(block), null, true);
};

const makeState = (): EvalState => {
  const unit = parseStructureSource(
    `ashfox 1 structure truss {
    size = (8b, 10b, 8b);
    palette { oak = "minecraft:oak_planks"; }
    set { at = (1b, 0b, 1b); block = oak; }
  }`,
    FILE,
  );
  const relative = (_owner: string, spec: string) => spec;
  const { units } = resolveStructureUnitDesigns(new Map([[FILE, unit]]), relative);
  const state = createEvalState(testStructureCatalog, FILE, units, relative);
  for (let z = 1; z <= 5; z += 1) {
    for (let x = 1; x <= 5; x += 1) {
      put(state, [x, 0, z], PLANK);
      put(state, [x, CEILING, z], PLANK);
    }
  }
  for (const pos of columns) put(state, pos, PLANK);
  put(state, [3, CEILING - 1, 2], LANTERN); // adjacent roof: leave the ceiling alone
  put(state, [4, CEILING - 1, 2], LANTERN);
  put(state, [2, CEILING - 1, 3], CHAIN);
  put(state, [3, CEILING - 1, 3], LANTERN);
  put(state, [3, CEILING, 3], AIR); // already open: do not grow a hanging chain
  // The nearest roof, not a higher voxel in the same column, must terminate the chain.
  put(state, [4, 9, 2], PLANK);
  return state;
};

const interior = (explicitVolume: boolean): InteriorRoomOp => ({
  op: 'interior',
  room: hall.name,
  dna: { arch: 'rustic', organic: 0 },
  architecture: { ceiling: explicitVolume ? 'flat' : 'open_truss' },
  volumes: explicitVolume
    ? [{ kind: 'open_truss', id: 'truss', style: 'king_post', axis: 'x' }]
    : [],
  groups: [],
  props: [],
  draperies: [],
  stories: [],
});

const compileWithQueries = (
  state: EvalState,
  rooms: StructureRoomMeta[],
  explicitVolume: boolean,
) => {
  let upperQueries = 0;
  const some = rooms.some.bind(rooms);
  rooms.some = (predicate, thisArg) => {
    upperQueries += 1;
    return some(predicate, thisArg);
  };
  const voxelAt = gridQuery.voxelAt;
  const voxel = mock.fn(voxelAt);
  let roofReads: IntVec3[] = [];
  const bindSolids = blockPhysics.gridOccupancyQuery;
  // Count only reconciliation reads, before the later audit binds its final-grid queries.
  const audit = mock.fn((grid: Parameters<typeof bindSolids>[0]) => {
    roofReads = voxel.mock.calls.flatMap(({ arguments: [, x, y, z] }) =>
      y > CEILING ? [[x, y, z]] : [],
    );
    return bindSolids(grid);
  });
  try {
    assert.ok(Reflect.set(gridQuery, 'voxelAt', voxel));
    assert.ok(Reflect.set(blockPhysics, 'gridOccupancyQuery', audit));
    compileEvaluatedInteriors(
      state,
      [{ ownerPath: FILE, op: interior(explicitVolume) }],
      rooms,
      [],
    );
    assert.equal(audit.mock.callCount(), 1);
    return { upperQueries, roofReads };
  } finally {
    Reflect.set(blockPhysics, 'gridOccupancyQuery', bindSolids);
    Reflect.set(gridQuery, 'voxelAt', voxelAt);
  }
};

const expectedRoofReads = (roofColumns: readonly IntVec3[]): readonly IntVec3[] =>
  roofColumns.flatMap(([x, roofY, z]) =>
    Array.from({ length: roofY - CEILING }, (_, i): IntVec3 => [x, CEILING + 1 + i, z]),
  );

const assertSameGrid = (actual: EvalState, expected: EvalState): void => {
  assert.deepEqual(actual.voxels, expected.voxels);
  assert.deepEqual(actual.states, expected.states);
  assert.deepEqual(actual.protectedAir, expected.protectedAir);
  assert.deepEqual(actual.customTags, expected.customTags);
};

for (const explicitVolume of [false, true]) {
  const state = makeState();
  const expected = makeState();
  for (const [x, z] of [
    [2, 2],
    [4, 3],
    [2, 4],
    [3, 4],
    [4, 4],
  ] as const) {
    put(expected, [x, CEILING, z], AIR);
  }
  for (let y = CEILING; y < 8; y += 1) put(expected, [4, y, 2], CHAIN);
  for (let y = CEILING; y < 7; y += 1) put(expected, [2, y, 3], CHAIN);
  const queries = compileWithQueries(state, [hall, above], explicitVolume);
  assert.equal(queries.upperQueries, columns.length, 'one upper-room check per column');
  assert.deepEqual(
    queries.roofReads,
    expectedRoofReads(columns),
    'each roof searched exactly once',
  );
  assertSameGrid(state, expected);
}

// Fail at the last column, after all earlier carve/chain candidates have been validated.
for (const failure of ['missingRoof', 'upperRoom'] as const) {
  const state = makeState();
  const expected = makeState();
  if (failure === 'missingRoof') {
    put(state, columns[8], AIR);
    put(expected, columns[8], AIR);
  }
  const rooms = failure === 'upperRoom' ? [hall, upper] : [hall, above];
  const queries = compileWithQueries(state, rooms, false);
  assert.equal(queries.upperQueries, columns.length);
  const last: IntVec3[] = failure === 'missingRoof' ? [[4, 9, 4]] : [];
  assert.deepEqual(queries.roofReads, expectedRoofReads([...columns.slice(0, -1), ...last]));
  assertSameGrid(state, expected);
}

console.log('ashfox open-truss preflight tests ok');
