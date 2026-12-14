import { readPaletteState as asState } from '../../src/project/structure/block';
import { literal as toLiteral } from '../support/blocks';
import { testSurfaceCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { blockNames } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import {
  collectStaticBlockColliders,
  mergeColliders,
} from '../../src/compiler/structure/meta/colliders';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import {
  compileStructureUnits,
  parseStructureSource,
  StructureInputError,
  type StructureGrid,
} from '../../src';
import type { IntVec3, StairStyle } from '../../src/project/structure/contract';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import {
  evaluationBlockAt,
  isStandCell,
  MAX_STEP_HEIGHT,
  physicsStates,
  stepRise,
} from '../../src/compiler/structure/meta/blockPhysics';
import { blockCollisionBoxes } from '../../src/compiler/structure/meta/collisionBoxes';
import { buildPlayableStructureMeta } from '../../src/compiler/structure/meta/playableMeta';
import {
  buildCustomPlacementsFromTags,
  parseFacingOf,
} from '../../src/compiler/structure/ops/hygiene';
import { emitStaircase } from '../../src/compiler/structure/ops/staircase';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';

const STAIR = 'minecraft:oak_stairs';

const makeGrid = (size: IntVec3) => {
  const [w, h, d] = size;
  const states = ['minecraft:air'];
  const voxels = new Int32Array(w * h * d);
  const index = (x: number, y: number, z: number) => (y * d + z) * w + x;
  const put = (x: number, y: number, z: number, state: string) => {
    let v = states.indexOf(state);
    if (v < 0) v = states.push(state) - 1;
    voxels[index(x, y, z)] = v;
  };
  const at = (x: number, y: number, z: number) => states[voxels[index(x, y, z)]!]!;
  const grid = (): StructureGrid => ({
    id: 'phys',
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    density: 1,
    seed: 1,
    size,
    states: states.map(cell),
    voxels: publishReadonly(voxels),
    customTags: new Array(w * h * d).fill(null),
    customPlacements: [],
    floors: [],
    rooms: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  });
  const live = {
    size,
    get states() {
      return states.map(cell);
    },
    voxels,
  };
  return { put, at, grid, index, live };
};

for (const [raw, expected] of [
  ['north', 'north'],
  ['south', 'south'],
  ['east', 'east'],
  ['west', 'west'],
  [undefined, 'north'],
  ['up', 'north'],
] as const) {
  const door = raw === undefined ? 'minecraft:oak_door' : `minecraft:oak_door[facing=${raw}]`;
  const { put, live, grid } = makeGrid([1, 2, 1]);
  put(0, 0, 0, door);
  const placements = buildCustomPlacementsFromTags(
    live.size,
    live.voxels,
    live.states,
    ['custom', null],
    parseFacingOf,
  );
  assert.equal(physicsStates([door].map(cell))[0]!.facing, expected, door);
  assert.equal(
    buildPlayableStructureMeta(testSurfaceCatalog, grid(), []).interactables[0]!.facing,
    expected,
    door,
  );
  assert.equal(placements[0]!.facing, expected, door);
}

const stairCase = (style: StairStyle, width: number, rise: number) => {
  const size: IntVec3 = [24, rise + 6, 24];
  const g = makeGrid(size);
  emitStaircase(
    {
      reserve: () => {},
      ownerPath: 'test',
      size,
      room: null,
      openings: [],
      blockAt: (x, y, z) => evaluationBlockAt(g.live, x, y, z),
      put: (x, y, z, state) => g.put(x, y, z, toLiteral(state)),
      carve: (x, y, z) => g.put(x, y, z, 'minecraft:air'),
      resolve: (key) => ({ state: asState(key), assetAlias: null }),
      fail: (code, message) => {
        throw new Error(`${code}: ${message}`);
      },
    },
    {
      style,
      at: [12, 12],
      mirrored: false,
      yFrom: 0,
      yTo: rise,
      facing: 'north',
      width,
      stair: STAIR,
      landing: 'minecraft:oak_planks',
      rail: 'minecraft:oak_fence',
      headroom: 3,
    },
  );
  return g;
};

// R4-9: one passability table. The descriptor flags, the collider geometry and the audit
// palette read the same answer for every catalog block.
{
  const names = blockNames();
  const metas = buildPaletteMeta(['minecraft:air', ...names].map(cell));
  names.forEach((name, i) => {
    const desc = describeBlockState(cell(name));
    const [state] = physicsStates([name].map(cell));
    const boxes = blockCollisionBoxes(desc, state!);
    assert.equal(boxes.length === 0, desc.passable, `${name}: collider vs passable`);
    if (desc.climbable) assert.ok(desc.passable, `${name}: climbable must be passable`);
    if (desc.standable) assert.ok(!desc.passable, `${name}: standable must collide`);
    const meta = metas[i + 1]!;
    assert.equal(meta.isPassable, desc.passable, `${name}: audit passability`);
    assert.equal(meta.canStandOn, desc.standable, `${name}: audit standability`);
    assert.equal(meta.isLadder, desc.climbable, `${name}: audit climbability`);
  });
}

// R4-8: colliders follow block shape, not one unit cube per block.
{
  const shapeTop = (state: string) => {
    const desc = describeBlockState(cell(state));
    const boxes = blockCollisionBoxes(desc, physicsStates([state].map(cell))[0]!);
    return { boxes, top: Math.max(0, ...boxes.map((b) => b.to[1])) / 16 };
  };
  assert.equal(shapeTop('minecraft:oak_slab[type=bottom]').top, 0.5);
  assert.equal(shapeTop('minecraft:ladder[facing=north]').boxes.length, 0);
  assert.equal(shapeTop('minecraft:vine').boxes.length, 0);
  assert.equal(shapeTop('minecraft:lantern[hanging=true]').boxes.length, 0);
  assert.equal(shapeTop('minecraft:oak_fence').top, 1.5, 'fence posts block jumping');
  const stair = shapeTop(`${STAIR}[facing=north,half=bottom]`).boxes;
  assert.ok(stair.length > 1, 'a stair is stepped, not one cube');
  assert.ok(
    stair.every((b) => !(b.to[1] - b.from[1] >= 16 && b.to[2] - b.from[2] >= 16)),
    'no stair box fills the whole cell',
  );
  // A compiled straight flight: every collider rise between adjacent treads is a step.
  const g = stairCase('straight', 1, 6);
  const grid = g.grid();
  const meta = buildPlayableStructureMeta(testSurfaceCatalog, grid, []);
  const descs = grid.states.map(describeBlockState);
  const states = physicsStates(grid.states);
  for (let i = 0; i < 5; i += 1) {
    const rise = stepRise(grid, descs, states, [12, 2 + i, 12 - i], 12, 11 - i, 1);
    assert.ok(rise <= MAX_STEP_HEIGHT, `tread ${i} -> ${i + 1} rises ${rise}`);
  }
  const unitCubes = meta.colliders.filter(
    (c) =>
      c.to[1] - c.from[1] === 1 &&
      c.to[0] - c.from[0] === 1 &&
      c.to[2] - c.from[2] === 1 &&
      c.material === 'wood' &&
      c.from[1] >= 1,
  );
  assert.equal(unitCubes.length, 0, 'stair treads are not unit-cube colliders');
}

// R4-10: spiral corners are treads, so every ring step is a walkable rise.
{
  const rise = 10;
  const g = stairCase('spiral', 1, rise);
  const grid = g.grid();
  const ring: readonly (readonly [number, number])[] = [
    [0, -1],
    [1, -1],
    [1, 0],
    [1, 1],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [-1, -1],
  ];
  const descs = grid.states.map(describeBlockState);
  const states = physicsStates(grid.states);
  for (let i = 0; i < rise - 1; i += 1) {
    const [dx, dz] = ring[(6 + i) % 8]!;
    const [nx, nz] = ring[(7 + i) % 8]!;
    assert.ok(g.at(12 + dx, 1 + i, 12 + dz).startsWith(STAIR), `ring cell ${i} is a tread`);
    const r = stepRise(grid, descs, states, [12 + dx, 2 + i, 12 + dz], 12 + nx, 12 + nz, 1);
    assert.ok(r <= MAX_STEP_HEIGHT, `spiral step ${i} rises ${r}`);
  }
  // The audit rule rejects the old full-block corner one block above the tread.
  const old = makeGrid([5, 5, 5]);
  old.put(1, 0, 1, 'minecraft:oak_planks');
  old.put(2, 0, 1, 'minecraft:oak_planks');
  old.put(1, 1, 1, `${STAIR}[facing=east,half=bottom]`);
  old.put(2, 2, 1, 'minecraft:oak_planks');
  const og = old.grid();
  const r = stepRise(
    og,
    og.states.map(describeBlockState),
    physicsStates(og.states),
    [1, 2, 1],
    2,
    1,
    1,
  );
  assert.ok(r > MAX_STEP_HEIGHT, `a full block above a tread rises ${r}`);
}

// R4-11: turned flights with width > 1 keep every tread's headroom clear.
for (const style of ['l_turn', 'u_turn'] as const) {
  for (let width = 1; width <= 3; width += 1) {
    const g = stairCase(style, width, 8);
    const grid = g.grid();
    const [w, h, d] = grid.size;
    let treads = 0;
    for (let y = 0; y < h; y += 1) {
      for (let z = 0; z < d; z += 1) {
        for (let x = 0; x < w; x += 1) {
          const s = g.at(x, y, z);
          if (!s.startsWith(STAIR) || !s.includes('half=bottom')) continue;
          treads += 1;
          for (let hy = y + 1; hy <= Math.min(h - 1, y + 2); hy += 1) {
            assert.equal(g.at(x, hy, z), 'minecraft:air', `${style} w${width} (${x},${hy},${z})`);
          }
        }
      }
    }
    assert.equal(treads, 8 * width, `${style} w${width} places every tread`);
  }
}

// The two exit cells of this southbound flight are (6,6,9) and (6,6,10).
const compileExit = (before: string, after: string) => {
  const file = 'exit.ashfox';
  const source = `ashfox 1 structure exit_test {
    size = (15b, 14b, 15b);
    palette {
      oak = "minecraft:oak_planks";
      stair = "minecraft:oak_stairs";
    }
    floor u {
      y = 5b; height = 4b;
      room loft { from = (1b, 1b); size = (11b, 11b); kind = bedroom; floor = oak; wall = oak; ceiling = oak; }
    }
    ${before}
    staircase { style = straight; at = (6b, 4b); y_from = 0b; y_to = 5b; facing = south; width = 1b; stair = stair; landing = oak; }
    ${after}
  }`;
  const units = new Map([[file, parseStructureSource(source, file)]]);
  return compileStructureUnits(testStructureCatalog, file, units, {}, (_, spec) => spec).grid;
};

const setExit = (z: number, y: number, block: string) =>
  `set { at = (6b, ${y}b, ${z}b); block = "${block}"; }`;

const exitError = (reason: RegExp) => (error: unknown) =>
  error instanceof StructureInputError &&
  error.detail.code === 'structure.stair-exit-blocked' &&
  reason.test(error.message);

for (const z of [9, 10]) {
  const floor = setExit(z, 5, 'minecraft:torch');
  assert.throws(() => compileExit('', floor), exitError(/missing floor/));
  const ladder = compileExit('', floor + setExit(z, 6, 'minecraft:ladder[facing=north]'));
  assert.ok(isStandCell(ladder, ladder.states.map(describeBlockState), 6, 6, z));
  for (const y of [6, 7]) {
    const fixture = setExit(z, y, 'minecraft:torch');
    for (const grid of [compileExit(fixture, ''), compileExit('', fixture)]) {
      assert.ok(isStandCell(grid, grid.states.map(describeBlockState), 6, 6, z));
    }
    const solid = setExit(z, y, 'minecraft:oak_planks');
    assert.throws(() => compileExit(solid, ''), exitError(/blocked by wall/));
    assert.throws(() => compileExit('', solid), exitError(/blocked by oak_planks/));
  }
}
assert.throws(
  () => compileExit('', setExit(9, 6, 'minecraft:torch') + setExit(9, 7, 'minecraft:oak_planks')),
  exitError(/blocked by oak_planks/),
);

// Count distinct full-size collider arrays at emission and sweep input. The first
// X sweep collapses each slab row, so later sweeps cannot reach this size.
const denseSlabMerge = (grid: StructureGrid) => {
  const descriptors = grid.states.map(describeBlockState);
  const lists = new Set<unknown[]>();
  const observe = (items: unknown[]) => {
    const first = items[0];
    if (items.length === grid.voxels.length && first instanceof Object && 'from' in first) {
      lists.add(items);
    }
  };
  const { push, map } = Array.prototype;
  try {
    Array.prototype.push = new Proxy(push, {
      apply(target, items, args) {
        const length = Reflect.apply(target, items, args);
        observe(items);
        return length;
      },
    });
    Array.prototype.map = new Proxy(map, {
      apply(target, items, args) {
        observe(items);
        const result = Reflect.apply(target, items, args);
        observe(result);
        return result;
      },
    });
    const boxes = mergeColliders(grid, descriptors);
    return { boxes, listCount: lists.size };
  } finally {
    Array.prototype.push = push;
    Array.prototype.map = map;
  }
};

{
  const g = makeGrid([16, 2, 16]);
  for (let y = 0; y < 2; y++) {
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) g.put(x, y, z, 'minecraft:oak_slab[type=bottom]');
    }
  }
  const grid = g.grid();
  for (const originY of [-4, 0]) {
    const { boxes, listCount } = denseSlabMerge({ ...grid, originY });
    assert.equal(listCount, 1, `pre-sweep lists at origin ${originY}`);
    assert.deepEqual(
      boxes,
      [originY, originY + 1].map((y) => ({
        from: [-8, y, -8],
        to: [8, y + 0.5, 8],
        material: 'wood',
      })),
    );
  }
}

{
  const g = makeGrid([3, 2, 1]);
  g.put(0, 0, 0, 'minecraft:torch');
  g.put(1, 0, 0, 'minecraft:stone');
  g.put(2, 1, 0, STAIR + '[facing=east,half=bottom]');
  const grid = g.grid();
  const descriptors = grid.states.map(describeBlockState);
  for (const merge of [mergeColliders, collectStaticBlockColliders]) {
    const local = merge(grid, descriptors);
    assert.ok(local.length >= 3);
    assert.ok(local.every((box) => box.from[0] >= -0.5));
    assert.deepEqual(
      merge({ ...grid, originY: -4 }, descriptors),
      local.map((box) => ({
        ...box,
        from: [box.from[0], box.from[1] - 4, box.from[2]],
        to: [box.to[0], box.to[1] - 4, box.to[2]],
      })),
    );
  }
}
