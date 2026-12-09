import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type {
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../src/compiler/structure/contract';
import { isInsideAnyRoom } from '../../src/compiler/structure/gridQuery';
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
  const index = (x: number, y: number, z: number) => (y * d + z) * w + x;
  const voxels = Int32Array.from({ length: w * h * d }, (_, i) =>
    cell(i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d),
  );
  const breaches: IntVec3[] = [];
  applyWeatheringRules(
    {
      size,
      seed,
      states,
      voxels,
      rooms,
      openings,
      chimneyTops: [],
      roofCells: [],
      ownerPath: 'weather.ashfox',
      resolve: (state) => ({ state, assetAlias: null }),
      put: (x, y, z, state) => {
        assert.ok(x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d);
        if (!states.includes(state)) states.push(state);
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
  { from, to }: StructureRoomMeta,
  x: number,
  y: number,
  z: number,
): boolean => {
  if (x < from[0] || x > to[0] || z < from[2] || z > to[2]) return false;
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
  const index = buildWeatheringExclusions(size, rooms, openings);
  for (let y = 0; y < h; y += 1) {
    for (let z = -1; z <= d; z += 1) {
      for (let x = -1; x <= w; x += 1) {
        const interior = isInsideAnyRoom(rooms, x, y, z);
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

// Recorded on main before replacing the scan predicates. Includes voxel states and breach order.
assert.deepEqual(parityDigests(), [
  'e2ef8dbf4a81141da2f6280418d6f4438cea07a6551bc48ee84ab0819cffce18',
  '4ad31eacd11c88a5afb7db980e00454fcdc1a6efa741736e4b2ed104f56fa7ac',
]);
testExclusionsMatchPredicates();
testScanMetadataReadsStayBounded();
console.log('weathering exclusion index tests ok');
