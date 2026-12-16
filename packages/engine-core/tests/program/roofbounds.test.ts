import { asState } from '../support/blocks';
import { literal as toLiteral } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { createRoomIndex } from '../../src/compiler/structure/ops/roomIndex';
import { runRoofOp } from '../../src/compiler/structure/ops/jigsaw';
import type { IntVec3 } from '../../src/project/structure/contract';

const index = createRoomIndex([24, 32, 24]);
const add = (name: string, from: IntVec3, to: IntVec3) =>
  index.registerRoom({
    name,
    from,
    to,
    kind: 'living',
    acousticSpace: 'timber_room',
    enclosed: true,
  });

const roof = (on?: string, from: IntVec3 | null = null, to: IntVec3 | null = null) =>
  runRoofOp(
    'fixture',
    { op: 'roof', on, style: 'gable', axis: 'x', stair: 'stairs', ridge: 'ridge' },
    from,
    to,
    { ...index, catalog: testStructureCatalog },
    () => {},
    () => {},
    (state) => ({
      state: asState(state),
      assetAlias: null,
      definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
        ?.value,
    }),
    (code, message) => {
      throw new Error(`${code} ${message}`);
    },
  );

let scans = 0;
for (const key of ['values', 'keys', 'entries', 'forEach', Symbol.iterator]) {
  Object.defineProperty(index.rooms, key, {
    get() {
      scans++;
      return Reflect.get(Map.prototype, key);
    },
  });
}

const check = (from: IntVec3, to: IntVec3) => {
  const expected = roof(undefined, from, to);
  assert.ok(expected.peakY > from[1]);
  assert.deepEqual(index.roofBounds('all'), { from, to });
  for (let i = 0; i < 3; i++) assert.deepEqual(roof('all'), expected);
  assert.equal(scans, 0);
};

assert.throws(() => roof('all'), /structure\.unknown-room Unknown roof room "all"/);
add('quartz_nook', [8, 0, 5], [14, 4, 12]);
check([8, 4, 5], [14, 31, 12]);
assert.ok(index.isRoomInterior(9, 1, 6));
assert.ok(!index.isRoomInterior(9, 4, 6));
assert.ok(!index.isRoomInterior(16, 1, 1));
add('east_gallery', [15, 0, 0], [23, 9, 7]);
for (let y = 0; y < 32; y++) assert.equal(index.isRoomInterior(16, y, 1), y > 0 && y < 9);
assert.equal(scans, 0);
check([8, 9, 0], [23, 31, 12]);
add('west_gallery', [0, 0, 13], [7, 6, 23]);
check([0, 9, 0], [23, 31, 23]);
assert.deepEqual(roof('quartz_nook'), roof(undefined, [8, 4, 5], [14, 31, 12]));
assert.throws(() => roof('missing'), /structure\.unknown-room Unknown roof room "missing"/);

const compile = (target: string) => {
  const file = 'aurora.ashfox';
  const source = `ashfox 1
structure aurora {
  density = 2; seed = 42; size = (20b, 24b, 16b);
  palette {
    stone = stone_bricks;
    stairs = spruce_stairs;
    ridge = spruce_slab(type = bottom);
  }
  floor ground {
    at = 0b; height = 4b;
    room quartz_nook { from = (2b, 2b); size = (7b, 9b); kind = living; floor = stone; wall = stone; ceiling = stone; }
    room lunar_annex { from = (10b, 3b); size = (7b, 9b); kind = living; floor = stone; wall = stone; ceiling = stone; }
  }
  roof { ${target} style = gable; axis = x; stair = stairs; ridge = ridge; gable = stone; }
}`;
  const units = new Map([[file, parseStructureSource(source, file)]]);
  return compileStructureUnits(testStructureCatalog, file, units, {}, (_, spec) => spec).grid;
};
const all = compile('on = all;');
assert.equal(all.rooms.length, 2);
const explicit = compile('from = (2b, 4b, 2b); to = (16b, 23b, 11b);');
assert.deepEqual(all.states, explicit.states);
assert.deepEqual(all.voxels, explicit.voxels);

import { emitRoof } from '../../src/compiler/structure/roof/roof';
import type { RoofPitch } from '../../src/project/structure/contract';

function gableWrites(axis: 'x' | 'z', pitch: RoofPitch, span: number) {
  const writes: unknown[] = [];
  const alongX = axis === 'x';
  emitRoof(
    {
      style: 'gable',
      axis,
      pitch,
      from: [1, 1, 1],
      to: alongX ? [6, 15, span] : [span, 15, 6],
      overhang: 1,
      stair: 'minecraft:oak_stairs',
      trim: 'minecraft:spruce_stairs',
      ridge: 'minecraft:stone',
      gable: 'minecraft:bricks',
      blocks: testStructureCatalog.blocks,
    },
    new Map(),
    (x, y, z, state) =>
      writes.push(
        alongX
          ? [x, y, z, toLiteral(state)]
          : [z, y, x, toLiteral(state).replace('east', 'south').replace('west', 'north')],
      ),
    () => {},
    (state) => ({
      state: asState(state),
      assetAlias: null,
      definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
        ?.value,
    }),
    'fixture',
  );
  assert.ok(writes.some((row) => String(row).includes('bricks')));
  assert.ok(writes.some((row) => String(row).includes('spruce_stairs')));
  return writes;
}
for (const pitch of ['shallow', 'standard', 'steep'] as const) {
  for (const span of [6, 7])
    assert.deepEqual(gableWrites('x', pitch, span), gableWrites('z', pitch, span));
}

import { applyFrame, createEvalState } from '../../src/compiler/structure/weather/weathering';
import { getRoofGuard } from '../../src/compiler/structure/ops/frameOps';
function roofState() {
  const file = 'roof.ashfox';
  const unit = parseStructureSource(
    'ashfox 1\nstructure shelter { density = 2; seed = 1; size = (9b, 12b, 9b); palette { stone = stone; } set { at = (0b, 0b, 0b); block = stone; } }',
    file,
  );
  const relative = (_owner: string, specifier: string) => specifier;
  const { units } = resolveStructureUnitDesigns(new Map([[file, unit]]), relative);
  return createEvalState(testStructureCatalog, file, units, relative);
}
function checkSoffits() {
  const state = roofState();
  state.registerRoom({ ...all.rooms[0]!, from: [2, 0, 1], to: [5, 4, 4] });
  state.voxels[(1 * 9 + 2) * 9 + 1] = 1;
  const { access } = getRoofGuard(state, 'fixture', true, {
    rotate: 0,
    offset: [0, 0, 0],
    mirrorX: false,
  });
  const eaves: number[] = [];
  emitRoof(
    {
      style: 'gable',
      axis: 'x',
      pitch: 'standard',
      from: [1, 2, 2],
      to: [6, 6, 6],
      overhang: 0,
      stair: 'minecraft:oak_stairs',
      ridge: 'minecraft:stone',
      blocks: testStructureCatalog.blocks,
      access,
      underEave: true,
    },
    state.rooms,
    (x, y, z) => {
      if (y === 1 && z === 2) eaves.push(x);
    },
    () => {},
    (state) => ({
      state: asState(state),
      assetAlias: null,
      definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
        ?.value,
    }),
    'fixture',
  );
  assert.deepEqual(eaves, [2, 5, 6]);
}
checkSoffits();

import { StructureInputError } from '../../src/index';
function translatedRoof(offset: number, last: number, overhang = 0) {
  const state = roofState();
  const { access } = getRoofGuard(state, 'fixture', false, {
    rotate: 0,
    offset: [0, offset, 0],
    mirrorX: false,
  });
  const writes: string[] = [];
  let calls = 0;
  emitRoof(
    {
      style: 'gable',
      axis: 'x',
      pitch: 'standard',
      from: [0, 2 - offset, 0],
      to: [last, 6 - offset, 2],
      overhang,
      stair: 'minecraft:oak_stairs',
      ridge: 'minecraft:stone',
      blocks: testStructureCatalog.blocks,
      access,
      underEave: true,
    },
    state.rooms,
    (x, y, z, s) => writes.push([x, y + offset, z, toLiteral(s)].join(',')),
    () => {},
    (state) => {
      assert.ok(++calls < 32);
      return {
        state: asState(state),
        assetAlias: null,
        definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
          ?.value,
      };
    },
    'fixture',
  );
  return writes;
}
const world = translatedRoof(0, 2);
assert.ok(world.some((w) => w.startsWith('0,2,0,')));
assert.deepEqual(translatedRoof(5, 2), world);
assert.throws(() => translatedRoof(5, 999999), StructureInputError);
assert.throws(() => translatedRoof(5, 2, 1), StructureInputError);

for (const base of [0, 4]) {
  const below = new Map<string, string>();
  for (let x = 1; x <= 3; x++)
    for (let z = 1; z <= 3; z++) below.set([x, base - 1, z].join(','), 'sentinel');
  const expected = new Map(below);
  const result = emitRoof(
    {
      style: 'hip',
      axis: 'z',
      pitch: 'shallow',
      from: [0, base, 0],
      to: [4, base + 3, 4],
      overhang: 0,
      stair: 'minecraft:oak_stairs',
      ridge: 'minecraft:stone',
      blocks: testStructureCatalog.blocks,
    },
    new Map(),
    (x, y, z, state) => {
      assert.ok(y >= 0);
      if (y < base) below.set([x, y, z].join(','), toLiteral(state));
    },
    () => {},
    (state) => ({
      state: asState(state),
      assetAlias: null,
      definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
        ?.value,
    }),
    'fixture',
  );
  assert.deepEqual(below, expected);
  assert.equal(result.peakY, base + 1);
}

function checkChimneyRoom() {
  let writes = 0;
  const chimney = {
    corner: 'nw',
    width: 1,
    rise: 2,
    offset: [0, 0],
    block: 'minecraft:bricks',
  } as const;
  const run = (room?: string) =>
    emitRoof(
      {
        style: 'gable',
        axis: 'x',
        pitch: 'standard',
        from: [0, 10, 0],
        to: [23, 24, 23],
        overhang: 0,
        stair: 'minecraft:oak_stairs',
        ridge: 'minecraft:stone',
        blocks: testStructureCatalog.blocks,
        chimneys: [chimney, { ...chimney, room }],
      },
      index.rooms,
      () => {
        writes++;
      },
      () => {},
      (state) => ({
        state: asState(state),
        assetAlias: null,
        definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
          ?.value,
      }),
      'fixture',
    );
  assert.throws(
    () => run('quartz_noook'),
    (error: unknown) =>
      error instanceof StructureInputError && error.detail.code === 'structure.unknown-room',
  );
  assert.equal(writes, 0);
  assert.deepEqual(run().chimneyTops, [
    [1, 23, 1],
    [1, 23, 1],
  ]);
  assert.deepEqual(run('quartz_nook').chimneyTops, [
    [1, 23, 1],
    [9, 23, 6],
  ]);
}
checkChimneyRoom();

// A later roof sees the last sealed columns, never the partially written deck.
for (const rotate of [0, 90, 180, 270] as const) {
  const state = roofState();
  const frame = { rotate, offset: [4, 2, 4] as IntVec3, mirrorX: true };
  for (let pass = 0; pass < 100; pass++) {
    const guard = getRoofGuard(state, 'repeated', false, frame);
    let writes = 0;
    const result = emitRoof(
      {
        style: 'flat_parapet',
        axis: 'x',
        pitch: 'standard',
        from: [-4, 0, -4],
        to: [4, 0, 4],
        overhang: 0,
        stair: 'minecraft:oak_stairs',
        ridge: 'minecraft:stone',
        blocks: testStructureCatalog.blocks,
        access: guard.access,
      },
      state.rooms,
      (x, y, z) => {
        writes++;
        assert.equal(guard.access.prevRoofMaxY(x, z), -Infinity);
        const [wx, wy, wz] = applyFrame([x, y, z], frame);
        state.voxels[(wy * 9 + wz) * 9 + wx] = 1;
      },
      () => {},
      (state) => ({
        state: asState(state),
        assetAlias: null,
        definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
          ?.value,
      }),
      'repeated',
    );
    assert.equal(result.peakY, 0);
    assert.equal(guard.commit(), pass ? 0 : 81);
    assert.equal(writes, pass ? 0 : 81);
    assert.equal(guard.access.prevRoofMaxY(-4, 4), 0);
    assert.equal(guard.access.prevRoofMaxY(-5, 4), -Infinity);
    assert.ok(!('roofCells' in state));
  }
}
