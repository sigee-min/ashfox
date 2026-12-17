import { asState, literal as toLiteral } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { compileStructureUnits, parseStructureSource, StructureInputError } from '../../src/index';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { evaluateStructure } from '../../src/compiler/structure/eval';
import { createRoomIndex } from '../../src/compiler/structure/ops/roomIndex';
import { runRoofOp } from '../../src/compiler/structure/ops/jigsaw';
import {
  classifyFootprintCell,
  emitSpireRoof,
  withStairFacing,
  type VoxelPut,
} from '../../src/compiler/structure/ops/octagon';
import { emitRoof } from '../../src/compiler/structure/roof/roof';
import { emitFlatParapetRoof } from '../../src/compiler/structure/roof/roofDeck';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { collectGableChains } from '../../src/compiler/structure/trim/gableChains';
import { getRoofGuard } from '../../src/compiler/structure/ops/frameOps';
import { applyFrame, createEvalState } from '../../src/compiler/structure/weather/weathering';
import type { IntVec3, RoofPitch, RoofStyle } from '../../src/project/structure/contract';
import { parseBlockState } from '../../src/project/structure/state';
import { compileStruct, resolveRel } from './structfixture';

const resolveRoofBlock = (state: string) => ({
  state: asState(state),
  assetAlias: null,
  definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
    ?.value,
});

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
    resolveRoofBlock,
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
    resolveRoofBlock,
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

function roofState() {
  const file = 'roof.ashfox';
  const unit = parseStructureSource(
    'ashfox 1\nstructure shelter { density = 2; seed = 1; size = (9b, 12b, 9b); palette { stone = stone; } set { at = (0b, 0b, 0b); block = stone; } }',
    file,
  );
  const { units } = resolveStructureUnitDesigns(new Map([[file, unit]]), resolveRel);
  return createEvalState(testStructureCatalog, file, units, resolveRel);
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
    resolveRoofBlock,
    'fixture',
  );
  assert.deepEqual(eaves, [2, 5, 6]);
}
checkSoffits();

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
      return resolveRoofBlock(state);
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
    resolveRoofBlock,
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
      resolveRoofBlock,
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
      resolveRoofBlock,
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

// Roof pitch rise profiles (shallow/standard/steep + clipped maxY + invalid pitch).
{
  const src = (style: RoofStyle, pitch: string, maxY: number) => `ashfox 1
structure quartz_lantern {
  size = (12b, 16b, 12b);
  palette { moonstep = quartz_stairs; mooncap = quartz_slab(type = bottom); }
  roof { from = (0b, 3b, 0b); to = (11b, ${maxY}b, 11b); style = ${style}; axis = z; pitch = ${pitch}; overhang = 0b; stair = moonstep; ridge = mooncap; }
}`;
  const profile = (style: RoofStyle, pitch: RoofPitch, maxY = 15) => {
    const { grid } = compileStruct(src(style, pitch, maxY), 'quartz_lantern.ashfox');
    const [width, height, depth] = grid.size;
    return Array.from({ length: 6 }, (_, x) => {
      for (let y = 0; y < height; y++) {
        const idx = grid.voxels[(y * depth + 5) * width + x]!;
        if (idx === -1) continue;
        const st = toLiteral(grid.states[idx]!);
        if (st?.startsWith('minecraft:quartz_') && !st.includes('half=top')) return y - 3;
      }
      return null;
    });
  };
  for (const style of ['gable', 'hip', 'pyramid'] as const) {
    assert.deepEqual(profile(style, 'shallow'), [0, 0, 1, 1, 2, 2], style);
    assert.deepEqual(profile(style, 'standard'), [0, 1, 2, 3, 4, 5], style);
    assert.deepEqual(profile(style, 'steep'), [0, 2, 4, 6, 8, 10], style);
    assert.deepEqual(profile(style, 'steep', 7), [0, 2, 4, null, null, null], style);
  }
  assert.throws(
    () => parseStructureSource(src('gable', 'vertical', 15), 'quartz_lantern.ashfox'),
    StructureInputError,
  );
}

// Cantilever under-eave materials, facing and missing-trim rejection.
{
  const compileEaves = (materials: string, overhang = 1) => {
    const { grid } = compileStruct(
      `ashfox 1 structure indigo_canopy {
        size = (7b, 5b, 7b);
        palette {
          keystone = stone;
          ${materials.includes('sky_ribbon') ? 'sky_ribbon = oak_stairs(facing = west, half = bottom);' : ''}
          ${materials.includes('inset_band') ? 'inset_band = smooth_quartz_slab(type = bottom);' : ''}
        }
        roof { from = (1b, 1b, 1b); to = (5b, 3b, 5b); style = cantilever; axis = x; ridge = keystone; under_eave = true; overhang = ${overhang}b; ${materials} }
      }`,
      'indigo_canopy.ashfox',
    );
    return {
      stateAt: (x: number, z: number) => grid.states[grid.voxels[z * 7 + x]!]!,
      voxels: grid.voxels,
    };
  };
  const { stateAt: stone } = compileEaves('');
  const { stateAt: stairs } = compileEaves('stair = sky_ribbon;');
  const { stateAt: slab } = compileEaves('stair = sky_ribbon; trim = inset_band;');
  const noOverhang = compileEaves('stair = sky_ribbon;', 0);
  for (let z = 0; z < 7; z += 1) {
    for (let x = 0; x < 7; x += 1) {
      assert.ok(noOverhang.voxels[z * 7 + x]! <= 0);
      if (x !== 0 && x !== 6 && z !== 0 && z !== 6) continue;
      assert.equal(toLiteral(stone(x, z)), 'minecraft:stone');
      assert.equal(describeBlockState(stone(x, z)).shape, 'full');
      assert.equal(toLiteral(slab(x, z)), 'minecraft:smooth_quartz_slab[type=bottom]');
      assert.equal(describeBlockState(slab(x, z)).shape, 'slab');
      const st = stairs(x, z);
      assert.equal(describeBlockState(st).shape, 'stair');
      const { name, properties } = parseBlockState(toLiteral(st));
      assert.equal(name, 'minecraft:oak_stairs');
      assert.equal(properties.half, 'top');
      assert.equal(
        properties.facing,
        z === 0 ? 'south' : z === 6 ? 'north' : x === 0 ? 'east' : 'west',
      );
      assert.deepEqual(Object.keys(properties).sort(), ['facing', 'half', 'shape']);
    }
  }
  assert.throws(() => compileEaves('trim = missing_band;'), /missing_band/);
}

// Roof abutment centerline probing and gable end-trim joining.
{
  const emit = (axis: 'x' | 'z', last: number, hit: number | null) => {
    const probes: number[] = [];
    const blocks = new Map<string, string>();
    const uv = (x: number, z: number) => (axis === 'x' ? ([x, z] as const) : ([z, x] as const));
    let probing = true;
    emitRoof(
      {
        style: 'gable',
        axis,
        from: [0, 2, 0],
        to: axis === 'x' ? [4, 6, last] : [last, 6, 4],
        overhang: 1,
        pitch: 'standard',
        underEave: true,
        stair: 'minecraft:stone_brick_stairs',
        trim: 'minecraft:oak_stairs',
        ridge: 'minecraft:stone_brick_slab',
        gable: 'minecraft:bricks',
        blocks: testStructureCatalog.blocks,
        access: {
          blocks: testStructureCatalog.blocks,
          canPlace: () => true,
          inBounds: () => true,
          isInsideRoom: () => false,
          readVoxel: () => null,
          forcePut: () => {},
          prevRoofMaxY: (x, z) => {
            const [u, v] = uv(x, z);
            if (v === -1) probing = false;
            if (probing) probes.push(u);
            return u === hit && v === Math.ceil(last / 2) ? 2 : -Infinity;
          },
        },
      },
      new Map(),
      (x, y, z, state) => {
        const [u, v] = uv(x, z);
        blocks.set(`${u},${y},${v}`, toLiteral(state));
      },
      () => {},
      resolveRoofBlock,
      'ember:kiln',
    );
    return { blocks, probes };
  };
  for (const [axis, last, hit, expected] of [
    ['x', 2, null, [-1, -2, 5, 6]],
    ['x', 2, -1, [-1, 5, 6]],
    ['z', 3, 5, [-1, -2, -1, -2, 5, 6, 5]],
  ] as const) {
    const { blocks, probes } = emit(axis, last, hit);
    for (const [end, wall] of [
      [-1, 0],
      [5, 4],
    ] as const) {
      const joined = end === hit;
      assert.equal(
        blocks.get(`${end},2,-1`)?.split('[')[0],
        joined ? 'minecraft:stone_brick_stairs' : 'minecraft:oak_stairs',
      );
      assert.equal(blocks.get(`${wall},2,1`), 'minecraft:bricks');
      assert.equal(blocks.get(`${end},2,0`)?.includes('half=top') ?? false, !joined);
    }
    assert.deepEqual(probes, expected);
  }
}

// Flat parapet rim layout and O(perimeter) bounds-read scaling.
{
  const parapet = {
    style: 'flat_parapet',
    axis: 'x',
    stair: 'minecraft:stone_brick_stairs',
    trim: 'minecraft:stone_brick_stairs',
    gable: 'minecraft:stone',
    ridge: 'minecraft:bricks',
    overhang: 0,
    battlement: true,
    blocks: testStructureCatalog.blocks,
  } as const;
  const render = (width: number, depth: number, height = 3) => {
    let written = 0,
      visits = 0,
      reads = 0;
    const voxels: [number, number, number, string, string | null][] = [];
    const max = new Proxy<IntVec3>([width - 1, height - 1, depth - 1], {
      get(target, key) {
        if (key === '0' && written >= width * depth) reads++;
        return Reflect.get(target, key);
      },
    });
    emitFlatParapetRoof(
      parapet,
      [0, 0, 0],
      max,
      (x, y, z, state, alias) => {
        written++;
        if (y > 0) voxels.push([x, y, z, toLiteral(state), alias]);
      },
      (key) => {
        if (key === parapet.trim) visits++;
        return {
          definition: testStructureCatalog.blocks.get(asState(key).block)?.value,
          state: asState(key),
          assetAlias: key,
        };
      },
      'roof',
    );
    return { visits, reads, voxels };
  };
  const dirs = new Map(Object.entries({ S: 'south', N: 'north', E: 'east', W: 'west' }));
  for (const rows of [
    ['#SSS#', 'E...W', 'E...W', '#NNN#'],
    ['#SSS#'],
    ['#', 'E', 'E', 'E', '#'],
    ['#'],
  ]) {
    const { visits, voxels } = render(rows[0]!.length, rows.length);
    const expected: typeof voxels = [];
    let count = 0;
    rows.forEach((row, z) => {
      [...row].forEach((tile, x) => {
        if (tile === '.') return;
        count++;
        if (tile === '#') expected.push([x, 1, z, parapet.gable, parapet.gable]);
        else
          expected.push([x, 1, z, `${parapet.trim}[facing=${dirs.get(tile)},half=bottom]`, null]);
        if (tile === '#' || (x + z) % 2 === 0)
          expected.push([x, 2, z, parapet.ridge, parapet.ridge]);
      });
    });
    assert.equal(visits, count);
    assert.deepEqual(voxels, expected);
  }
  assert.deepEqual(render(5, 4, 1).voxels, []);
  const large = render(96, 96);
  assert.equal(large.visits, 380);
  const rim = large.voxels.filter(
    ([, y, , state]) => y === 1 && state !== 'minecraft:smooth_stone',
  );
  assert.equal(rim.length, 380);
  assert.equal(new Set(rim.map(([x, , z]) => x + 96 * z)).size, 380);
  assert.ok(large.reads < 4 * large.visits);
}

// Gable chain collection: O(n log n) overlap, shared-run consumption, widening and suffix memoization.
{
  for (const n of [128, 256]) {
    let reads = 0;
    const lower = Array.from({ length: n }, (_, i) => ({ y: 1, u0: i * 8, u1: i * 8 + 6 }));
    const upper = lower.map(({ u0, u1 }) => ({
      y: 2,
      get u0() {
        reads++;
        return u0 + 1;
      },
      get u1() {
        reads++;
        return u1 - 1;
      },
    }));
    const chains = collectGableChains(
      new Map([
        [1, lower],
        [2, upper],
      ]),
      4,
    );
    assert.ok(reads <= n * (Math.ceil(Math.log2(n)) + 8));
    assert.deepEqual(
      chains,
      lower.map((row) => [row, { y: 2, u0: row.u0 + 1, u1: row.u1 - 1 }]),
    );
  }
  const [a, b, c, d] = [
    { y: 1, u0: 0, u1: 5 },
    { y: 1, u0: 7, u1: 12 },
    { y: 2, u0: 5, u1: 7 },
    { y: 2, u0: 12, u1: 14 },
  ];
  assert.deepEqual(
    collectGableChains(
      new Map([
        [1, [a, b]],
        [2, [c, d]],
      ]),
      4,
    ),
    [
      [a, c],
      [b, d],
    ],
  );
  const widening = [
    { y: 1, u0: 0, u1: 2 },
    { y: 2, u0: 0, u1: 3 },
    { y: 3, u0: 0, u1: 3 },
  ];
  assert.deepEqual(collectGableChains(new Map(widening.map((row) => [row.y, [row]])), 5), [
    widening.slice(1),
  ]);
  for (const n of [40, 80]) {
    let probes = 0;
    const rows = Array.from({ length: n }, (_, i) => ({
      y: i + 1,
      u0: 0,
      get u1() {
        probes++;
        return i + 2;
      },
    }));
    assert.deepEqual(collectGableChains(new Map(rows.map((row) => [row.y, [row]])), n + 2), []);
    assert.ok(probes <= 8 * n);
  }
  const [l, r, ml, mr, sh] = [
    { y: 1, u0: 0, u1: 2 },
    { y: 1, u0: 6, u1: 10 },
    { y: 2, u0: 2, u1: 5 },
    { y: 2, u0: 8, u1: 11 },
    { y: 3, u0: 5, u1: 8 },
  ];
  assert.deepEqual(
    collectGableChains(
      new Map([
        [1, [l, r]],
        [2, [ml, mr]],
        [3, [sh]],
      ]),
      5,
    ),
    [[r, mr, sh]],
  );
}

// Spire roof tier oracle across footprints and O(perimeter) chamfer evaluation scaling.
{
  const stair = 'minecraft:stone_stairs',
    ridge = 'minecraft:stone',
    min: IntVec3 = [-9, 3, -7];
  const render = (width: number, depth: number, height: number, pitch: 'shallow' | 'steep') => {
    const writes: Parameters<VoxelPut>[] = [];
    emitSpireRoof(
      testStructureCatalog.blocks,
      { pitch, stair, ridge },
      min,
      [min[0] + width - 1, min[1] + height - 1, min[2] + depth - 1],
      (...args) => writes.push(args),
      (state) => ({ state: asState(state), assetAlias: null }),
      'roof',
    );
    return writes;
  };
  const checkTier = (width: number, depth: number, steepHeight = 0) => {
    const actual = render(width, depth, steepHeight || 1, steepHeight ? 'steep' : 'shallow');
    const expected: Parameters<VoxelPut>[] = [];
    const [left, bottom, front] = min;
    const right = left + width - 1,
      back = front + depth - 1;
    const max: IntVec3 = [right, bottom, back];
    const innerMin: IntVec3 = [left + 1, bottom, front + 1],
      innerMax: IntVec3 = [right - 1, bottom, back - 1];
    for (let y = bottom; y < bottom + (steepHeight || 1); y++) {
      const top = !steepHeight || y > bottom;
      for (let z = front; z <= back; z++)
        for (let x = left; x <= right; x++) {
          const role = classifyFootprintCell(x, z, min, max, 'octagon');
          if (role === 'outside') continue;
          if (
            role === 'interior' &&
            !(top && classifyFootprintCell(x, z, innerMin, innerMax, 'octagon') === 'perimeter')
          )
            continue;
          const facing =
            z === front
              ? 'south'
              : z === back
                ? 'north'
                : x === left
                  ? 'east'
                  : x === right
                    ? 'west'
                    : null;
          expected.push([
            x,
            y,
            z,
            top && facing ? withStairFacing(asState(stair), facing) : asState(ridge),
            null,
          ]);
        }
    }
    assert.deepEqual(actual, expected);
  };
  for (const [w, d] of [
    [9, 9],
    [16, 16],
    [12, 7],
    [7, 12],
    [1, 8],
    [8, 2],
    [3, 3],
    [4, 4],
    [0, 5],
  ] as const) {
    checkTier(w, d);
    checkTier(w, d, 1);
    checkTier(w, d, 2);
  }
  const measure = (size: number) => {
    const floor = Math.floor;
    let evaluations = 0;
    Math.floor = (v) => {
      evaluations++;
      return floor(v);
    };
    try {
      return { count: render(size, size, size, 'shallow').length, evaluations };
    } finally {
      Math.floor = floor;
    }
  };
  const small = measure(24),
    large = measure(48);
  assert.deepEqual([small.count, large.count], [796, 3316]);
  assert.ok(small.evaluations > 0 && large.evaluations <= 5 * small.evaluations);
}

// Floor jetty prefab placement parity, recursion budget, and out-of-bounds zero-traversal guard.
{
  const evaluate = (body: string) =>
    evaluateStructure(
      testStructureCatalog,
      'jetty.ashfox',
      new Map([
        [
          'jetty.ashfox',
          parseStructureSource(
            `ashfox 1 structure jetty_test { size = (20b, 12b, 12b); palette { stone = stone_bricks; plank = oak_planks; } ${body} }`,
            'jetty.ashfox',
          ),
        ],
      ]),
      resolveRel,
    );
  const rm = (name: string, from: string, size: string) =>
    `room ${name} { from = (${from}); size = (${size}); floor = plank; wall = stone; ceiling = plank; }`;
  const fl = (children: string) =>
    `floor upper { at = 4b; height = 4b; jetty_w = 1b; jetty_e = 2b; ${children} }`;
  for (const [rotation, offset, west] of [
    [90, '15b, 0b, 1b', ''],
    [270, '7b, 0b, 6b', rm('west', '2b, 3b', '4b, 4b')],
  ] as const) {
    const direct = evaluate(fl(`${west} ${rm('east', '10b, 3b', '5b, 4b')}`));
    const placed = evaluate(
      `prefab chamber { ${rm('east', '1b, 2b', '4b, 5b')} } prefab wing { place chamber { at = (${offset}); rotate = ${rotation}; } } ${fl(`${west} place wing { at = (1b, 0b, 1b); rotate = 0; }`)}`,
    );
    assert.equal(placed.prefabUses, 2);
    assert.deepEqual(placed.grid.rooms, direct.grid.rooms);
    const east = placed.grid.rooms.find((e) => e.name === 'east');
    assert.deepEqual(east?.from, [west ? 10 : 9, 4, 3]);
    assert.deepEqual(east?.to, [16, 8, 6]);
    const [w, , d] = placed.grid.size;
    const at = (x: number, y: number, z: number) =>
      toLiteral(placed.grid.states[placed.grid.voxels[(y * d + z) * w + x]!]!);
    assert.equal(at(16, 4, 3), 'minecraft:oak_planks');
    assert.equal(at(16, 3, 3), 'minecraft:oak_stairs[facing=west,half=top,shape=straight]');
    assert.deepEqual(placed.grid.states, direct.grid.states);
    assert.deepEqual(Array.from(placed.grid.voxels), Array.from(direct.grid.voxels));
  }
  assert.throws(
    () =>
      evaluate(
        `prefab recursive { place recursive { at = (0b, 0b, 0b); } } ${fl('place recursive { at = (0b, 0b, 0b); }')}`,
      ),
    (e: unknown) =>
      e instanceof StructureInputError && e.diagnostics[0]?.code === 'structure.budget',
  );
  const bare = (from: string, size: string) => `room hall { from = (${from}); size = (${size}); }`;
  const ground = (child: string) => `floor ground { at = 0b; height = 4b; ${child} }`;
  const footprint: typeof import('../../src/compiler/structure/ops/octagon') = require('../../src/compiler/structure/ops/octagon');
  const classify = footprint.classifyFootprintCell;
  let visits = 0;
  const counter = mock.getter(
    footprint,
    'classifyFootprintCell',
    () =>
      (...args: Parameters<typeof classify>) => {
        visits += 1;
        assert.ok(visits <= 32);
        return classify(...args);
      },
  );
  try {
    evaluate(ground(rm('edge', '17b, 9b', '3b, 3b')));
    assert.ok(visits >= 9);
    visits = 0;
    for (const source of [
      ground(bare('0b, 0b', '1000000000b, 3b')),
      ground(bare('17b, 10b', '3b, 3b')),
      `prefab wing { ${bare('0b, 0b', '3b, 4b')} } ${ground('place wing { at = (2b, 0b, 0b); rotate = 90; }')}`,
      fl(bare('16b, 1b', '3b, 3b')),
      fl(bare('0b, 1b', '3b, 3b')),
    ]) {
      assert.throws(
        () => evaluate(source),
        (e: unknown) =>
          e instanceof StructureInputError && e.diagnostics[0]?.code === 'structure.out-of-bounds',
      );
      assert.equal(visits, 0, source);
    }
  } finally {
    counter.mock.restore();
  }
}
