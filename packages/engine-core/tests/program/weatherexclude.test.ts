import { readPaletteState as asState } from '../../src/project/structure/block';
import { literal as toLiteral } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import { classifyFootprintCell, isFootprintCorner } from '../../src/compiler/structure/ops/octagon';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type {
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../src/compiler/structure/contract';
import { createRoomIndex } from '../../src/compiler/structure/ops/roomIndex';
import { classifyRoomCell } from '../../src/compiler/structure/ops/octagon';
import { canPlaceRoofCell } from '../../src/compiler/structure/ops/massing';
import { buildWeatheringExclusions } from '../../src/compiler/structure/weather/exclusions';
import { applyWeatheringRules } from '../../src/compiler/structure/weather/weathering';
import {
  computeValidatedStructureVolume,
  type IntVec3,
  type WeatheringRule,
} from '../../src/project/structure/contract';

const room = (name: string, from: IntVec3, to: IntVec3, shape?: 'octagon'): StructureRoomMeta => ({
  name,
  from,
  to,
  shape,
  kind: 'hall',
  acousticSpace: 'stone_hall',
  enclosed: true,
});

const roomMap = (rooms: readonly StructureRoomMeta[]) =>
  new Map(rooms.map((room) => [room.name, room]));

const opening = (room: string, from: IntVec3, to: IntVec3): StructureOpeningMeta => ({
  kind: 'window',
  room,
  wall: 'north',
  from,
  to,
});

const AIR = 'minecraft:air';
const STONE = 'minecraft:stone_bricks';
const GLASS = 'minecraft:glass';
const VINES = 'minecraft:oak_leaves[persistent=true]';
const RULES: readonly WeatheringRule[] = [
  { kind: 'wall_breach', rate: 1, height: 2, maxWidth: 3 },
  { kind: 'shattered_glass', rate: 1, shard: 'minecraft:glass' },
  { kind: 'vine_overgrowth', rate: 1, height: 3 },
];

const weather = (
  size: IntVec3,
  seed: number,
  rooms: readonly StructureRoomMeta[],
  openings: readonly StructureOpeningMeta[],
  cell: (x: number, y: number, z: number) => number,
  rules: readonly WeatheringRule[] = RULES,
) => {
  const [w, h, d] = size;
  const states = [AIR, STONE, GLASS];
  const typed = states.map(asState);
  const index = (x: number, y: number, z: number) => (y * d + z) * w + x;
  const voxels = Int32Array.from({ length: w * h * d }, (_, i) =>
    cell(i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d),
  );
  const breaches: IntVec3[] = [];
  applyWeatheringRules(
    {
      size,
      seed,
      blocks: testStructureCatalog.blocks,
      states: typed,
      voxels,
      rooms: roomMap(rooms),
      openings,
      chimneyTops: [],
      groundY: 0,
      ownerPath: 'weather.ashfox',
      resolve: (state) => ({ state: asState(state), assetAlias: null }),
      isEmptyWrite: (state) => state.block === 'air',
      put: (x, y, z, value) => {
        const state = toLiteral(value);
        assert.ok(x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d);
        if (!states.includes(state)) {
          states.push(state);
          typed.push(value);
        }
        voxels[index(x, y, z)] = states.indexOf(state);
      },
      recordBreach: (x, y, z) => breaches.push([x, y, z]),
    },
    rules,
  );
  return { states, voxels, breaches };
};

const parityDigests = (): readonly string[] =>
  [7, 109].map((seed) => {
    const result = weather(
      [32, 14, 30],
      seed,
      [room('rect', [3, 2, 3], [13, 10, 13]), room('oct', [16, 1, 14], [28, 11, 26], 'octagon')],
      [opening('rect', [6, 3, 3], [7, 5, 3]), opening('oct', [20, 3, 14], [22, 5, 14])],
      (x, y, z) => {
        if (y === 0) return 1;
        if (x < 2 || x > 29 || z < 2 || z > 27 || (x % 3 !== 0 && z % 5 !== 0)) return 0;
        return (x + z) % 7 === 0 && y % 3 !== 0 ? 2 : 1;
      },
    );
    assert.ok(result.breaches.length > 100);
    assert.ok(result.states.includes(VINES));
    return createHash('sha256')
      .update(JSON.stringify([[...result.voxels], result.states, result.breaches]))
      .digest('hex');
  });

const alignsWithRoomProtection = (
  { from, to, shape }: StructureRoomMeta,
  x: number,
  y: number,
  z: number,
): boolean => {
  if (x < from[0] || x > to[0] || z < from[2] || z > to[2]) return false;
  if (shape === 'octagon') {
    const role = classifyFootprintCell(x, z, from, to, shape);
    if (y <= from[1] || y >= to[1]) return role !== 'outside';
    if (role !== 'perimeter') return false;
    for (let a = x - 1; a <= x + 1; a++)
      for (let b = z - 1; b <= z + 1; b++) {
        if (
          classifyFootprintCell(a, b, from, to, shape) === 'perimeter' &&
          isFootprintCorner(a, b, from, to, shape)
        )
          return true;
      }
    return false;
  }
  if (y <= from[1] || y >= to[1]) return true;
  const dx = Math.min(x - from[0], to[0] - x);
  const dz = Math.min(z - from[2], to[2] - z);
  return (dx === 0 && dz <= 1) || (dz === 0 && dx <= 1);
};

const testExclusionsMatchPredicates = (): void => {
  const size: IntVec3 = [19, 11, 21];
  const [w, h, d] = size;
  const rooms = [
    room('low', [0, 2, 0], [3, 6, 11]),
    room('tall', [2, 6, 6], [8, 10, 12]),
    room('oct', [5, 1, 3], [18, 8, 20], 'octagon'),
    room('narrow', [0, 0, 15], [2, 5, 20], 'octagon'),
  ];
  const openings = [
    opening('low', [0, 3, 1], [0, 5, 4]),
    opening('low', [0, 4, 3], [0, 5, 5]),
    opening('oct', [18, 2, 20], [18, 7, 20]),
  ];
  const index = buildWeatheringExclusions(size, roomMap(rooms), openings);
  for (let y = 0; y < h; y += 1) {
    for (let z = -1; z <= d; z += 1) {
      for (let x = -1; x <= w; x += 1) {
        const interior = rooms.some((room) => classifyRoomCell(room, x, y, z) === 'interior');
        const nearOpening = openings.some(({ from, to }) =>
          [x, y, z].every((value, axis) => value >= from[axis]! - 1 && value <= to[axis]! + 1),
        );
        const protectedRoom = rooms.some((item) => alignsWithRoomProtection(item, x, y, z));
        const at = `${x}, ${y}, ${z}`;
        assert.equal(index.isRoomInterior(x, y, z), interior, at);
        assert.equal(index.blocksBreach(x, y, z), nearOpening || protectedRoom, at);
        assert.equal(index.blocksVinesOrRubble(x, y, z), nearOpening || interior, at);
      }
    }
  }
};

const testChamferPerimeterIsNotInterior = (): void => {
  const size: IntVec3 = [22, 11, 26];
  const oct = room('oct', [2, 1, 3], [18, 6, 23], 'octagon');
  const rooms = createRoomIndex(size);
  rooms.registerRoom(oct);
  const index = buildWeatheringExclusions(size, rooms.rooms, []);
  const roofMaxY = new Int16Array(size[0] * size[2]).fill(-1);
  const voxels = new Int32Array(size[0] * size[1] * size[2]);
  const cases: readonly (readonly [IntVec3, boolean])[] = [
    [[4, 4, 5], false], // northwest chamfer wall
    [[16, 4, 5], false], // northeast
    [[4, 4, 21], false], // southwest
    [[16, 4, 21], false], // southeast
    [[2, 4, 10], false], // straight wall
    [[10, 1, 13], false], // floor
    [[10, 6, 13], false], // ceiling
    [[3, 4, 4], false], // cut-off corner
    [[5, 4, 5], true], // immediately inside the chamfer
    [[10, 4, 13], true], // center
  ];
  for (const [pos, interior] of cases) {
    const at = pos.join(',');
    assert.equal(rooms.isRoomInterior(...pos), interior, at);

    assert.equal(index.isRoomInterior(...pos), interior, at);
    assert.equal(index.blocksVinesOrRubble(...pos), interior, at);
    for (const kind of ['gable', 'soffit'] as const) {
      assert.equal(
        canPlaceRoofCell(roofMaxY, voxels, size, rooms.isRoomInterior, pos, kind),
        !interior,
        at,
      );
    }
  }
};

const testScanMetadataReadsStayBounded = (): void => {
  const size: IntVec3 = [64, 32, 64];
  assert.equal(computeValidatedStructureVolume(size), 131_072);
  let reads = 0;
  const countBounds = <T extends { readonly from: IntVec3; readonly to: IntVec3 }>(meta: T): T => ({
    ...meta,
    get from() {
      reads += 1;
      return meta.from;
    },
    get to() {
      reads += 1;
      return meta.to;
    },
  });
  const rooms = Array.from({ length: 256 }, (_, i) => {
    const x = (i % 8) * 8 + 1;
    const y = Math.floor(i / 64) * 8 + 1;
    const z = (Math.floor(i / 8) % 8) * 8 + 1;
    return room(`room${i}`, [x, y, z], [x + 5, y + 5, z + 5]);
  });
  const openings = rooms.flatMap(({ name, from: [x, y, z] }) => [
    opening(name, [x + 1, y + 1, z], [x + 2, y + 2, z]),
    opening(name, [x + 3, y + 1, z], [x + 4, y + 2, z]),
  ]);
  const result = weather(size, 109, rooms.map(countBounds), openings.map(countBounds), (x, y, z) =>
    y === 0 || (x > 1 && x < 62 && z > 1 && z < 62 && z % 4 === 1) ? 1 : 0,
  );
  assert.ok(result.breaches.length > 100);
  assert.ok(result.states.includes(VINES));
  assert.ok(reads <= rooms.length * 4 + openings.length * 2, `read bounds ${reads} times`);
};

testExclusionsMatchPredicates();
testChamferPerimeterIsNotInterior();

// Strict interior excludes chamfer walls from weathering protection. The digest covers
// voxel states and breach order after the boundary eligibility change.
assert.deepEqual(parityDigests(), [
  '5b61fe39ee927e9f3c164273957c561ef857315895ef18a2e299ee549df3e0fc',
  '302162730816ed745d9e5a9d3c5aade4bb0cf78659aa5fc831714245aeb80f33',
]);
testScanMetadataReadsStayBounded();
for (const shape of ['octagon', undefined] as const) {
  const size = [12, 6, 12] as const;
  const rooms = [room('hall', [0, 0, 0], [11, 5, 11], shape)];
  const index = buildWeatheringExclusions(size, roomMap(rooms), []);
  const result = weather(size, 2, rooms, [], () => 1, [
    { kind: 'corner_quoin', target: STONE, corners: GLASS },
  ]);
  for (const x of [0, 3]) {
    const corner = x === (shape ? 3 : 0);
    assert.equal(result.voxels[x], corner ? 2 : 1);
    assert.equal(index.blocksBreach(x, 2, 0), corner);
  }
}

{
  const vines = [{ kind: 'vine_overgrowth', height: 1, rate: 1 }] as const;
  assert.deepEqual(weather([1, 4, 1], 2, [], [], () => 1, vines).states, [AIR, STONE, GLASS]);
  for (const [x, z] of [
    [0, 1],
    [2, 1],
    [1, 0],
    [1, 2],
  ] as const) {
    let grew = false;
    for (let seed = 0; seed < 32 && !grew; seed++) {
      const result = weather(
        [3, 4, 3],
        seed,
        [],
        [],
        (a, _, b) => (a === 1 && b === 1 ? 0 : a === x && b === z ? 1 : 2),
        [{ ...vines[0], target: STONE }],
      );
      grew = result.states[result.voxels[22]!] === VINES;
    }
    assert.ok(grew);
  }
}

console.log('weathering exclusion index tests ok');
