import assert from 'node:assert/strict';
import type { CubeFaceDirection } from '../../src/model/scene';
import { mirrorBlockState, parseBlockState } from '../../src/project/structure/state';
import {
  cacheBlockState,
  isPillarSideRotated,
  tileForFace,
  writeSpecBoxUv,
} from '../../src/compiler/structure/mesh/faceTexture';
import { FACE_CORNER_TABLE } from '../../src/compiler/structure/mesh/lighting';
import { shapeBoxSpecs } from '../../src/compiler/structure/mesh/shapes';
import { doorHingeCorner, torchBoxes } from '../../src/compiler/structure/mesh/subvoxel';
import type { LocalBoxSpec } from '../../src/compiler/structure/mesh/subvoxelBox';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';

const FACINGS = ['north', 'east', 'south', 'west'] as const;
const NO_CONNS = [false, false, false, false];

const boxesOf = (state: string, conns: readonly boolean[] = NO_CONNS): readonly LocalBoxSpec[] => {
  const cached = cacheBlockState(state);
  return shapeBoxSpecs(describeBlockState(state), cached.parsed, cached.facing, conns);
};

const extent = (boxes: readonly LocalBoxSpec[], axis: 0 | 1 | 2): readonly [number, number] => [
  Math.min(...boxes.map((b) => b.from[axis])),
  Math.max(...boxes.map((b) => b.to[axis])),
];

// #R7-11: pillar `axis` orients end and side faces; horizontal sides turn the tile a quarter.
const testPillarAxis = (): void => {
  const log = describeBlockState('minecraft:oak_log');
  const x = cacheBlockState('minecraft:oak_log[axis=x]');
  const z = cacheBlockState('minecraft:oak_log[axis=z]');
  const y = cacheBlockState('minecraft:oak_log[axis=y]');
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
  const bricks = describeBlockState('minecraft:stone_bricks');
  assert.equal(isPillarSideRotated(bricks, 'up', 'x'), false);
  assert.equal(
    tileForFace(bricks, 'up', cacheBlockState('minecraft:stone_bricks[axis=x]')),
    'stone_bricks',
  );
};

// #R7-12: vine is a face-attached leafy plane, never a glass pane with mullions.
const testVine = (): void => {
  const desc = describeBlockState('minecraft:vine[north=true,up=true]');
  assert.equal(desc.shape, 'vine');
  assert.equal(desc.glazed, false);
  assert.equal(desc.layer, 'cutout');
  const boxes = boxesOf('minecraft:vine[east=false,north=true,south=false,up=true,west=false]');
  assert.equal(boxes.length, 2);
  assert.deepEqual(extent([boxes[0]!], 2), [0, 0.8]);
  assert.deepEqual(extent([boxes[1]!], 1), [15.2, 16]);
  for (const b of boxes) assert.equal(b.tileOverride, undefined, 'vine draws its own leaves tile');
  assert.equal(boxesOf('minecraft:vine').length, 4, 'bare vine draws all four sides');
  assert.equal(describeBlockState('minecraft:glass_pane').glazed, true);
  assert.equal(describeBlockState('minecraft:iron_bars').glazed, false);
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
    const torch = torchBoxes('minecraft:wall_torch', f);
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

// #R7-15: sub-block UVs follow the face basis, so adjacent sub-quads sample continuous tile regions.
const expectedUv = (dir: CubeFaceDirection, p: readonly number[]): readonly [number, number] => {
  const [x, y, z] = [p[0]! / 16, p[1]! / 16, p[2]! / 16];
  if (dir === 'north') return [1 - x, 1 - y];
  if (dir === 'south') return [x, 1 - y];
  if (dir === 'east') return [1 - z, 1 - y];
  if (dir === 'west') return [z, 1 - y];
  if (dir === 'up') return [x, z];
  return [x, 1 - z];
};

const testSubBlockUvContinuity = (): void => {
  const dirs: readonly CubeFaceDirection[] = ['north', 'south', 'east', 'west', 'up', 'down'];
  const specs: readonly LocalBoxSpec[] = [
    { from: [0, 0, 0], to: [4, 8, 12] },
    { from: [4, 8, 12], to: [16, 16, 16] },
    { from: [3, 5, 7], to: [11, 9, 13] },
  ];
  const uvs: number[] = [];
  for (const spec of specs) {
    for (const dir of dirs) {
      writeSpecBoxUv(dir, spec, uvs);
      const t = FACE_CORNER_TABLE[dir];
      for (let c = 0; c < 4; c += 1) {
        const p = [0, 1, 2].map((a) => (t[c * 3 + a] ? spec.to[a]! : spec.from[a]!));
        const [eu, ev] = expectedUv(dir, p);
        assert.ok(Math.abs(uvs[c * 2]! - eu) < 1e-9, `${dir} corner ${c} u`);
        assert.ok(Math.abs(uvs[c * 2 + 1]! - ev) < 1e-9, `${dir} corner ${c} v`);
      }
    }
  }
};

// #R7-16: a mirrored state's geometry is the mirrored geometry of the original.
const occupancy = (boxes: readonly LocalBoxSpec[]): string => {
  const cells: string[] = [];
  for (let y = 0; y < 16; y += 1)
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

testPillarAxis();
testVine();
testDoorSide();
testWallUpTall();
testSubBlockUvContinuity();
testMirrorChirality();
