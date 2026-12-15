import { literal } from '../support/blocks';
import { cell } from '../support/blocks';

import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { mirrorBlockState, rotateBlockState } from '../support/blocks';
import { parseBlockState } from '../../src/project/structure/state';
import { compileStructureUnits, decodeStructureNbt, parseStructureSource } from '../../src/index';
import type { IntVec3 } from '../../src/project/structure/contract';
import type { StructureProduct } from '../../src/compiler/structure/contract';
import {
  cellCollisionBoxes,
  gridOccupancyQuery,
  physicsStates,
} from '../../src/compiler/structure/meta/blockPhysics';
import { blockCollisionBoxes } from '../../src/compiler/structure/meta/collisionBoxes';
import {
  cacheBlockState,
  isPillarSideRotated,
  tileForFace,
} from '../../src/compiler/structure/mesh/faceTexture';
import { shapeBoxSpecs } from '../../src/compiler/structure/mesh/shapes';
import { doorHingeCorner } from '../../src/compiler/structure/mesh/subvoxel';
import { rotateBox, type LocalBoxSpec } from '../../src/compiler/structure/mesh/subvoxelBox';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
const FACINGS = ['north', 'east', 'south', 'west'] as const;
const boxesOf = (state: string): readonly LocalBoxSpec[] => {
  const cached = cacheBlockState(cell(state));
  return shapeBoxSpecs(describeBlockState(cell(state)), cached.parsed, cached.facing);
};
const extent = (boxes: readonly LocalBoxSpec[], axis: 0 | 1 | 2): readonly [number, number] => [
  Math.min(...boxes.map((b) => b.from[axis])),
  Math.max(...boxes.map((b) => b.to[axis])),
];
// #R7-11: pillar `axis` orients end and side faces; horizontal sides turn the tile a quarter.
const testPillarAxis = (): void => {
  const log = describeBlockState(cell('minecraft:oak_log'));
  const x = cacheBlockState(cell('minecraft:oak_log[axis=x]'));
  const z = cacheBlockState(cell('minecraft:oak_log[axis=z]'));
  const y = cacheBlockState(cell('minecraft:oak_log[axis=y]'));
  assert.equal(tileForFace(log, 'east', x), log.top);
  assert.equal(tileForFace(log, 'west', x), log.bottom);
  for (const dir of ['up', 'down', 'north', 'south'] as const)
    assert.equal(tileForFace(log, dir, x), log.side, `axis=x ${dir}`);
  assert.equal(tileForFace(log, 'north', z), log.bottom);
  assert.equal(tileForFace(log, 'south', z), log.top);
  assert.equal(tileForFace(log, 'up', z), log.side);
  assert.equal(tileForFace(log, 'up', y), log.top);
  assert.equal(tileForFace(log, 'east', y), log.side);
  assert.equal(isPillarSideRotated(log, 'up', 'x'), true);
  assert.equal(isPillarSideRotated(log, 'north', 'x'), true);
  assert.equal(isPillarSideRotated(log, 'east', 'x'), false);
  assert.equal(isPillarSideRotated(log, 'up', 'z'), false);
  assert.equal(isPillarSideRotated(log, 'west', 'z'), true);
  assert.equal(isPillarSideRotated(log, 'north', 'y'), false);
  // Non-pillar blocks ignore a stray `axis`.
  const bricks = describeBlockState(cell('minecraft:stone_bricks'));
  assert.equal(isPillarSideRotated(bricks, 'up', 'x'), false);
  assert.equal(
    tileForFace(bricks, 'up', cacheBlockState(cell('minecraft:stone_bricks[axis=x]'))),
    'stone_bricks',
  );
};
// #R7-12: vine is a face-attached leafy plane, never a glass pane with mullions.
const testVine = (): void => {
  const desc = describeBlockState(cell('minecraft:vine[north=true,up=true]'));
  assert.equal(desc.shape, 'sheet');
  assert.equal(desc.glazed, false);
  assert.equal(desc.layer, 'cutout');
  const boxes = boxesOf('minecraft:vine[east=false,north=true,south=false,up=true,west=false]');
  assert.equal(boxes.length, 2);
  assert.deepEqual(extent([boxes[0]!], 2), [0, 0.8]);
  assert.deepEqual(extent([boxes[1]!], 1), [15.2, 16]);
  for (const b of boxes) assert.equal(b.tileOverride, undefined, 'vine draws its own leaves tile');
  assert.equal(boxesOf('minecraft:vine').length, 4, 'bare vine draws all four sides');
  assert.equal(describeBlockState(cell('minecraft:glass_pane')).glazed, true);
  assert.equal(describeBlockState(cell('minecraft:iron_bars')).glazed, false);
};
// #R7-13: door leaves and open trapdoors hug the side opposite `facing`, like ladders and wall torches.
const testDoorSide = (): void => {
  const opposite: Readonly<Record<(typeof FACINGS)[number], readonly [0 | 2, number, number]>> = {
    north: [2, 13, 16],
    south: [2, 0, 3],
    east: [0, 0, 3],
    west: [0, 13, 16],
  };
  for (const f of FACINGS) {
    const [axis, lo, hi] = opposite[f];
    const door = boxesOf(`minecraft:oak_door[facing=${f},half=upper,hinge=left,open=false]`);
    assert.deepEqual(extent(door, axis), [lo, hi], `door ${f}`);
    const trap = boxesOf(`minecraft:oak_trapdoor[facing=${f},half=bottom,open=true]`);
    assert.deepEqual(extent(trap, axis), [lo, hi], `open trapdoor ${f}`);
    const ladder = boxesOf(`minecraft:ladder[facing=${f}]`);
    const [ll, lh] = extent(ladder, axis);
    assert.ok(ll >= lo && lh <= hi, `ladder ${f} on the same side`);
    const torch = shapeBoxSpecs(
      cell('wall_torch').descriptor,
      { name: 'wall_torch', properties: {} },
      f,
    );
    const [tl, th] = extent(torch, axis);
    assert.ok(lo === 0 ? tl <= 3 : th >= 13, `wall torch ${f} on the same side`);
  }
  // Open leaves swing about the hinge post the playable metadata reports.
  for (const f of FACINGS) {
    for (const hinge of ['left', 'right'] as const) {
      const open = boxesOf(`minecraft:oak_door[facing=${f},half=upper,hinge=${hinge},open=true]`);
      const closed = boxesOf(
        `minecraft:oak_door[facing=${f},half=upper,hinge=${hinge},open=false]`,
      );
      const [cx, , cz] = doorHingeCorner(f, hinge);
      for (const set of [open, closed]) {
        const [x0, x1] = extent(set, 0);
        const [z0, z1] = extent(set, 2);
        assert.ok((cx === x0 || cx === x1) && (cz === z0 || cz === z1), `hinge ${f}/${hinge}`);
      }
    }
  }
};
// #R7-14: walls honour `up` and `tall`.
const testWallUpTall = (): void => {
  const straight = boxesOf(
    'minecraft:cobblestone_wall[east=none,north=low,south=low,up=false,west=none]',
  );
  assert.equal(straight.length, 2, 'no post on a straight run');
  assert.deepEqual(extent(straight, 2), [0, 16]);
  assert.deepEqual(extent(straight, 1), [0, 14]);
  const tall = boxesOf(
    'minecraft:cobblestone_wall[east=none,north=tall,south=tall,up=false,west=none]',
  );
  assert.deepEqual(extent(tall, 1), [0, 16]);
  const post = boxesOf(
    'minecraft:cobblestone_wall[east=low,north=low,south=none,up=true,west=none]',
  );
  assert.ok(
    post.some((b) => b.from[0] === 4 && b.to[0] === 12 && b.to[1] === 16),
    'post when up',
  );
};
// #R7-16: a mirrored state's geometry is the mirrored geometry of the original.
const occupancy = (boxes: readonly LocalBoxSpec[], height = 16): string => {
  const cells: string[] = [];
  for (let y = 0; y < height; y += 1)
    for (let z = 0; z < 16; z += 1)
      for (let x = 0; x < 16; x += 1) {
        const [cx, cy, cz] = [x + 0.5, y + 0.5, z + 0.5];
        const hit = boxes.some(
          (b) =>
            cx > b.from[0] &&
            cx < b.to[0] &&
            cy > b.from[1] &&
            cy < b.to[1] &&
            cz > b.from[2] &&
            cz < b.to[2],
        );
        cells.push(hit ? '1' : '0');
      }
  return cells.join('');
};
const mirrorBoxes = (boxes: readonly LocalBoxSpec[], axis: 'x' | 'z'): LocalBoxSpec[] => {
  const a = axis === 'x' ? 0 : 2;
  return boxes.map((b) => {
    const from = [...b.from] as [number, number, number];
    const to = [...b.to] as [number, number, number];
    [from[a], to[a]] = [16 - b.to[a]!, 16 - b.from[a]!];
    return { ...b, from, to };
  });
};
const testMirrorChirality = (): void => {
  const shapes = ['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right'];
  for (const axis of ['x', 'z'] as const) {
    for (const f of FACINGS) {
      for (const shape of shapes) {
        for (const half of ['bottom', 'top']) {
          const s = `minecraft:oak_stairs[facing=${f},half=${half},shape=${shape}]`;
          assert.equal(
            occupancy(boxesOf(mirrorBlockState(s, axis))),
            occupancy(mirrorBoxes(boxesOf(s), axis)),
            `stair ${s} mirror ${axis}`,
          );
        }
      }
      for (const hinge of ['left', 'right']) {
        for (const open of ['false', 'true']) {
          const s = `minecraft:oak_door[facing=${f},half=upper,hinge=${hinge},open=${open}]`;
          assert.equal(
            occupancy(boxesOf(mirrorBlockState(s, axis))),
            occupancy(mirrorBoxes(boxesOf(s), axis)),
            `door ${s} mirror ${axis}`,
          );
        }
      }
    }
  }
  assert.equal(
    parseBlockState(mirrorBlockState('minecraft:oak_stairs[facing=north,shape=outer_left]', 'x'))
      .properties.shape,
    'outer_right',
  );
};
// #1038: solve once, then serialize, render and collide the same directional state.
interface ConnectionCase {
  readonly state: string;
  readonly neighbors: readonly (string | null)[];
  readonly expected: readonly string[];
  readonly up?: string;
  readonly above?: string;
}
const CONNECTION_CASES: readonly ConnectionCase[] = [
  {
    state: 'oak_fence',
    neighbors: ['sea_lantern', 'spruce_fence', 'oak_leaves', 'stone'],
    expected: ['true', 'true', 'false', 'true'],
  },
  {
    state: 'oak_fence(north=false,east=true,south=false)',
    neighbors: ['sea_lantern', null, 'spruce_fence', 'stone'],
    expected: ['false', 'true', 'false', 'true'],
  },
  {
    state: 'cobblestone_wall',
    neighbors: ['sea_lantern', 'glass_pane', 'stone_brick_wall', 'glass'],
    expected: ['low', 'low', 'low', 'none'],
    up: 'true',
  },
  {
    state: 'cobblestone_wall(north=none,east=tall,south=none,up=false)',
    neighbors: ['stone', null, 'stone_brick_wall', 'stone'],
    expected: ['none', 'tall', 'none', 'low'],
    up: 'false',
  },
  {
    state: 'glass_pane',
    neighbors: ['sea_lantern', 'iron_bars', 'glass', 'oak_leaves'],
    expected: ['true', 'true', 'true', 'false'],
  },
  {
    state: 'glass_pane(north=false,east=true,south=false,west=false)',
    neighbors: ['sea_lantern', null, 'glass_pane', 'stone'],
    expected: ['false', 'true', 'false', 'false'],
  },
  {
    state: 'iron_bars',
    neighbors: ['stone', 'glass_pane', 'glass', 'lantern'],
    expected: ['true', 'true', 'true', 'false'],
  },
  {
    state: 'iron_bars(north=false,east=true,south=false,west=false)',
    neighbors: ['stone', null, 'glass_pane', 'stone'],
    expected: ['false', 'true', 'false', 'false'],
  },
  {
    state: 'oak_fence',
    neighbors: ['lantern', 'vine', 'glass', 'stone_pressure_plate'],
    expected: ['false', 'false', 'false', 'false'],
  },
  {
    state: 'cobblestone_wall',
    neighbors: ['stone', null, 'stone_brick_wall', null],
    expected: ['low', 'none', 'low', 'none'],
    up: 'false',
  },
  {
    state: 'cobblestone_wall',
    neighbors: ['stone', null, 'stone_brick_wall', null],
    expected: ['tall', 'none', 'tall', 'none'],
    up: 'true',
    above: 'stone',
  },
  {
    state: 'oak_fence',
    neighbors: [null, null, null, null],
    expected: ['false', 'false', 'false', 'false'],
  },
];
const OFFSETS: readonly (readonly [number, number])[] = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
];
const centerOf = (i: number): IntVec3 =>
  i === CONNECTION_CASES.length - 1 ? [0, 1, 0] : [4 * i + 2, 1, 2];
const setBlock = ([x, y, z]: IntVec3, state: string): string =>
  `palette { b_${x}_${y}_${z} = ${state}; } set { at = (${x}b, ${y}b, ${z}b); block = b_${x}_${y}_${z}; }`;
const compileConnectionCases = (): StructureProduct => {
  const ops = CONNECTION_CASES.flatMap(({ state, neighbors, above }, i) => {
    const [x, y, z] = centerOf(i);
    return [
      setBlock([x, y, z], state),
      ...(above ? [setBlock([x, y + 1, z], above)] : []),
      ...neighbors.flatMap((neighbor, j) => {
        const [dx, dz] = OFFSETS[j]!;
        return neighbor === null ? [] : [setBlock([x + dx, y, z + dz], neighbor)];
      }),
    ];
  });
  const path = 'connections.ashfox';
  const source = `ashfox 1 structure connections {
    size = (${4 * CONNECTION_CASES.length}b, 4b, 5b);
    ${ops.join('\n')}
  }`;
  return compileStructureUnits(
    testStructureCatalog,
    path,
    new Map([[path, parseStructureSource(source, path)]]),
    {},
    (_o, s) => s,
  );
};
const boxArms = (boxes: readonly LocalBoxSpec[]): readonly boolean[] => [
  boxes.some((b) => b.from[2] === 0),
  boxes.some((b) => b.to[0] === 16),
  boxes.some((b) => b.to[2] === 16),
  boxes.some((b) => b.from[0] === 0),
];
/** Inspect emitted quads inside the cell, excluding coplanar faces belonging to neighbors. */
const meshArms = (product: StructureProduct, [x, y, z]: IntVec3): readonly boolean[] => {
  const [w, , d] = product.grid.size;
  const origin = [x - w / 2, y, z - d / 2];
  const arms = [false, false, false, false];
  for (const { positions } of product.bakedMesh.batches) {
    for (let i = 0; i < positions.length; i += 12) {
      const ranges = [0, 1, 2].map((axis) => {
        const vals = [0, 3, 6, 9].map((j) => positions[i + j + axis]! - origin[axis]!);
        return [Math.min(...vals), Math.max(...vals)] as const;
      });
      if (ranges.some(([lo, hi]) => lo < 0 || hi > 1)) continue;
      const [[x0, x1], , [z0, z1]] = [ranges[0]!, ranges[1]!, ranges[2]!];
      const interiorX = x0 > 0 && x1 < 1;
      const interiorZ = z0 > 0 && z1 < 1;
      arms[0] ||= interiorX && z0 === 0 && z1 > 0;
      arms[1] ||= interiorZ && x1 === 1 && x0 < 1;
      arms[2] ||= interiorX && z1 === 1 && z0 < 1;
      arms[3] ||= interiorZ && x0 === 0 && x1 > 0;
    }
  }
  return arms;
};
const collisionOf = (state: string): readonly LocalBoxSpec[] =>
  blockCollisionBoxes(describeBlockState(cell(state)), physicsStates([state].map(cell))[0]!);
const testConnectionTransforms = (state: string): void => {
  for (const [boxes, build] of [
    [boxesOf(state), boxesOf],
    [collisionOf(state), collisionOf],
  ] as const) {
    for (const [i, turn] of ([90, 180, 270] as const).entries()) {
      assert.equal(
        occupancy(build(rotateBlockState(state, turn)), 24),
        occupancy(
          boxes.map((b) => rotateBox(b, FACINGS[i + 1]!)),
          24,
        ),
        `${state} rotation ${turn}`,
      );
    }
    for (const axis of ['x', 'z'] as const) {
      assert.equal(
        occupancy(build(mirrorBlockState(state, axis)), 24),
        occupancy(mirrorBoxes(boxes, axis), 24),
        `${state} mirror ${axis}`,
      );
    }
  }
};
const testSolvedConnections = (): void => {
  const product = compileConnectionCases();
  const { grid } = product;
  const [w, , d] = grid.size;
  const nbt = decodeStructureNbt(exportStructureNbt(product));
  const descriptors = grid.states.map(describeBlockState);
  const states = physicsStates(grid.states);
  const solidsAt = gridOccupancyQuery(grid).solidAt;
  CONNECTION_CASES.forEach(({ expected, up, state: authored }, i) => {
    const center = centerOf(i);
    const [x, y, z] = center;
    const state = literal(grid.states[grid.voxels[(y * d + z) * w + x]!]!);
    const { name, properties } = parseBlockState(state);
    assert.deepEqual(
      FACINGS.map((dir) => properties[dir]),
      expected,
      authored,
    );
    if (up !== undefined) assert.equal(properties.up, up);
    const nbtBlock = nbt.blocks.find((b) => b.pos.every((v, axis) => v === center[axis]));
    assert.ok(nbtBlock, authored);
    assert.deepEqual(nbt.palette[nbtBlock.state], { Name: name, Properties: properties });
    const arms = expected.map((v) => v === 'true' || v === 'low' || v === 'tall');
    assert.deepEqual(boxArms(boxesOf(state)), arms, `${authored} shape boxes`);
    assert.deepEqual(meshArms(product, center), arms, `${authored} rendered mesh`);
    assert.deepEqual(
      boxArms(cellCollisionBoxes(grid, descriptors, states, x, y, z)),
      arms,
      `${authored} collision boxes`,
    );
    assert.deepEqual(boxArms(solidsAt(x, y, z)), arms, `${authored} solid query`);
    testConnectionTransforms(state);
  });
};
const hasNorthCap = (product: StructureProduct, [x, y, z]: IntVec3): boolean => {
  const [w, , d] = product.grid.size;
  const origin = [x - w / 2, y, z - d / 2];
  const spans: [number, number][] = [];
  for (const { positions, normals } of product.bakedMesh.batches) {
    for (let i = 0; i < positions.length; i += 12) {
      if (normals[i + 2] !== -1) continue;
      const [xs, ys, zs] = [0, 1, 2].map((a) =>
        [0, 3, 6, 9].map((j) => positions[i + j + a]! - origin[a]!),
      );
      const onPlane = zs!.every((v) => v === 0) && Math.min(...xs!) > 0 && Math.max(...xs!) < 1;
      if (onPlane) spans.push([Math.min(...ys!), Math.max(...ys!)]);
    }
  }
  // Partitioned glass and the middle rail together span the full end cap.
  let end = 0;
  for (const [lo, hi] of spans.sort(([a], [b]) => a - b)) {
    assert.equal(lo, end, 'gap or overlap in pane end cap');
    end = hi;
  }
  if (spans.length) assert.equal(end, 1);
  return spans.length > 0;
};
const testAsymmetricPaneEndFaces = (): void => {
  const path = 'asymmetric-panes.ashfox';
  const pairs: readonly (readonly [string, string, boolean])[] = [
    ['glass_pane(south=false)', 'glass_pane', true],
    ['iron_bars(south=false)', 'iron_bars', true],
    ['glass_pane', 'glass_pane', false],
    ['iron_bars', 'iron_bars', false],
  ];
  const ops = pairs.flatMap(([a, b], i) => [
    setBlock([2 * i + 1, 1, 1], a),
    setBlock([2 * i + 1, 1, 2], b),
  ]);
  const source = `ashfox 1 structure asymmetric_panes { size = (9b, 3b, 4b); ${ops.join('\n')} }`;
  const product = compileStructureUnits(
    testStructureCatalog,
    path,
    new Map([[path, parseStructureSource(source, path)]]),
    {},
    (_o, s) => s,
  );
  pairs.forEach(([a, b, expected], i) =>
    assert.equal(hasNorthCap(product, [2 * i + 1, 1, 2]), expected, `${a} -> ${b} north cap`),
  );
};

// #1036: isolated slabs preserve their vertical bounds across render tiers and collision.
const testSlabLodExtents = (): void => {
  const cases = [
    ['(type=bottom)', [0, 8]],
    ['(type=top)', [8, 16]],
    ['(type=double)', [0, 16]],
    ['', [0, 16]],
  ] as const;
  const path = 'slabs.ashfox';
  const ops = cases.map(([suffix], i) => setBlock([2 * i, 1, i % 2], `oak_slab${suffix}`));
  const source = `ashfox 1 structure slabs { size = (7b, 3b, 3b); ${ops.join(' ')} }`;
  const product = compileStructureUnits(
    testStructureCatalog,
    path,
    new Map([[path, parseStructureSource(source, path)]]),
    {},
    (_o, s) => s,
  );
  const { grid, bakedMesh, lodLevels } = product;
  assert.ok(lodLevels);
  const descriptors = grid.states.map(describeBlockState);
  const states = physicsStates(grid.states);
  cases.forEach(([suffix, expected], i) => {
    const x = 2 * i;
    const boxes = cellCollisionBoxes(grid, descriptors, states, x, 1, i % 2);
    assert.deepEqual(extent(boxes, 1), expected, `${suffix || 'bare'} collision`);
    const xMid = x + 0.5 - grid.size[0] / 2;
    const worldY = expected.map((y) => 1 + (grid.originY ?? 0) + y / 16);
    for (const [lod, mesh] of [bakedMesh, lodLevels.lod1, lodLevels.lod2].entries()) {
      const ys = mesh.batches.flatMap(({ positions }) =>
        positions.filter((_, j) => j % 3 === 1 && Math.abs(positions[j - 1]! - xMid) <= 0.5),
      );
      assert.deepEqual([Math.min(...ys), Math.max(...ys)], worldY, `${suffix || 'bare'} LOD${lod}`);
    }
  });
};

testPillarAxis();
testVine();
testDoorSide();
testWallUpTall();
testMirrorChirality();
testSolvedConnections();
testAsymmetricPaneEndFaces();
testSlabLodExtents();
