import assert from 'node:assert/strict';
import { compileWorldCivilBlocks } from '../../src/compiler/world/civilBlocks';
import type {
  WorldCompiledBridge,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldZ3VoxelBlock,
} from '../../src/compiler/world/contract';

const GRID_SIZE = 65;
const WORLD_SIZE = 64;
const CHUNK_SIZE = 32;

const gridIdx = (gx: number, gz: number): number => gz * GRID_SIZE + gx;

const buildRepeatedYBridgeBlocks = (
  cols: readonly (readonly [number, number])[],
  minY: number,
  maxY: number,
  interleaved: boolean,
): WorldZ3VoxelBlock[] => {
  const blocks: WorldZ3VoxelBlock[] = [];
  if (interleaved) {
    for (let y = minY; y <= maxY; y += 1) {
      for (const [x, z] of cols) {
        blocks.push({
          x,
          y,
          z,
          shape: 'full',
          tile: 'stone_brick',
          facing: 0,
          kind: 'bridge',
          ownerId: 'bridge:interleaved',
        });
      }
    }
    return blocks;
  }
  for (const [x, z] of cols) {
    for (let y = minY; y <= maxY; y += 1) {
      blocks.push({
        x,
        y,
        z,
        shape: 'full',
        tile: 'stone_brick',
        facing: 0,
        kind: 'bridge',
        ownerId: 'bridge:consecutive',
      });
    }
  }
  return blocks;
};

const buildFixture = (includeRoadBlockingPiers: boolean) => {
  const total = GRID_SIZE * GRID_SIZE;
  const heights = new Float32Array(total);
  const baseHeights = new Float32Array(total);
  const roadMask = new Float32Array(total);
  const roadSurface = new Uint8Array(total);
  const riverMask = new Float32Array(total);
  const waterLevel = new Float32Array(total);

  for (let gz = 0; gz < GRID_SIZE; gz += 1) {
    const wz = gz - WORLD_SIZE * 0.5;
    for (let gx = 0; gx < GRID_SIZE; gx += 1) {
      const wx = gx - WORLD_SIZE * 0.5;
      const idx = gridIdx(gx, gz);
      heights[idx] = 10 + (wx + 24) * 0.45;
      baseHeights[idx] = 2;
      if ((wz >= -8 && wz <= -4) || (wz >= 4 && wz <= 8)) {
        roadMask[idx] = 1;
      }
    }
  }

  const roads: readonly WorldCompiledRoad[] = [
    {
      name: 'north_grade',
      kind: 'road',
      surface: 'cobble',
      width: 4,
      maxSlopeLimit: 0.5,
      actualMaxSlope: 0.45,
      points: [
        [-20, 12, -6],
        [20, 30, -6],
      ],
    },
    {
      name: 'south_grade',
      kind: 'road',
      surface: 'cobble',
      width: 4,
      maxSlopeLimit: 0.5,
      actualMaxSlope: 0.45,
      points: [
        [-20, 12, 6],
        [20, 30, 6],
      ],
    },
  ];

  const settlements: readonly WorldCompiledSettlement[] = [
    {
      name: 'west_hold',
      at: [-20, -20],
      radius: 8,
      safeZone: 4,
      padElevation: 48,
      placements: [
        {
          settlement: 'west_hold',
          structure: 'keep_a',
          alias: 'keep_north',
          position: [-20, 48, -20],
          facingDeg: 0,
          footprint: [6, 4],
          padElevation: 48,
          maxClearanceDelta: 1,
        },
      ],
    },
    {
      name: 'east_hold',
      at: [20, 20],
      radius: 8,
      safeZone: 4,
      padElevation: 50,
      placements: [
        {
          settlement: 'east_hold',
          structure: 'keep_b',
          alias: 'keep_south',
          position: [20, 50, 20],
          facingDeg: 90,
          footprint: [6, 4],
          padElevation: 50,
          maxClearanceDelta: 1,
        },
      ],
    },
  ];

  const northPierCols: readonly (readonly [number, number])[] = [
    [-4, -6],
    [-3, -6],
    [-2, -6],
    [-1, -6],
    [0, -6],
    [1, -6],
  ];
  const southPierCols: readonly (readonly [number, number])[] = [
    [-4, 6],
    [-3, 6],
    [-2, 6],
    [-1, 6],
    [0, 6],
    [1, 6],
  ];

  const bridges: readonly WorldCompiledBridge[] = includeRoadBlockingPiers
    ? [
        {
          name: 'remote_anchor_north',
          roadName: 'north_grade',
          position: [-28, 20, -28],
          deckEnds: [20, 20],
          direction: [1, 0],
          span: 2,
          width: 2,
          style: 'arch',
          blocks: buildRepeatedYBridgeBlocks(northPierCols, 1, 80, false),
        },
        {
          name: 'remote_anchor_south',
          roadName: 'south_grade',
          position: [28, 20, 28],
          deckEnds: [20, 20],
          direction: [1, 0],
          span: 2,
          width: 2,
          style: 'arch',
          blocks: buildRepeatedYBridgeBlocks(southPierCols, 1, 80, true),
        },
      ]
    : [];

  return {
    input: {
      settlements,
      bridges,
      roads,
      heights,
      baseHeights,
      roadMask,
      roadSurface,
      riverMask,
      waterLevel,
      seaLevel: 0,
      gridSize: GRID_SIZE,
      size: WORLD_SIZE,
      chunkSize: CHUNK_SIZE,
    },
    pierCols: [...northPierCols, ...southPierCols],
  };
};

const testRepeatedYColumnDeduplicationAndDeterminism = (): void => {
  const { input, pierCols } = buildFixture(true);
  const first = compileWorldCivilBlocks(input);
  const second = compileWorldCivilBlocks(input);

  assert.deepEqual(
    first,
    second,
    'compileWorldCivilBlocks must be byte-stable across repeated runs',
  );

  const preSlopeBlocks = first.civilBlocks.filter(
    (b) => b.kind !== 'road_slope' && !(b.kind === 'staircase' && b.ownerId?.startsWith('road:')),
  );
  const uniquePreSlopeCols = new Set<string>();
  for (const blk of preSlopeBlocks) {
    uniquePreSlopeCols.add(`${blk.x},${blk.z}`);
  }
  assert.ok(
    preSlopeBlocks.length >= 3000,
    `expected repeated-Y stress fixture to emit >=3000 pre-slope blocks, got ${preSlopeBlocks.length}`,
  );
  assert.ok(
    preSlopeBlocks.length >= uniquePreSlopeCols.size * 40,
    `expected heavy vertical repetition (blocks=${preSlopeBlocks.length}, cols=${uniquePreSlopeCols.size})`,
  );

  const pierColKeys = new Set(pierCols.map(([x, z]) => `${x},${z}`));
  const roadSlopeBlocks = first.civilBlocks.filter(
    (b) => b.kind === 'road_slope' || (b.kind === 'staircase' && b.ownerId?.startsWith('road:')),
  );
  assert.ok(
    roadSlopeBlocks.some((b) => b.z < 0),
    'expected road slope blocks on unoccupied north corridor',
  );
  assert.ok(
    roadSlopeBlocks.some((b) => b.z > 0),
    'expected road slope blocks on unoccupied south corridor',
  );
  for (const blk of roadSlopeBlocks) {
    assert.equal(
      pierColKeys.has(`${blk.x},${blk.z}`),
      false,
      `road slope block (${blk.x},${blk.y},${blk.z}) must not overlap repeated-Y occupied column`,
    );
  }

  const baseline = compileWorldCivilBlocks(buildFixture(false).input);
  const baselineOnPierCols = baseline.civilBlocks.filter(
    (b) =>
      (b.kind === 'road_slope' || (b.kind === 'staircase' && b.ownerId?.startsWith('road:'))) &&
      pierColKeys.has(`${b.x},${b.z}`),
  );
  assert.ok(
    baselineOnPierCols.some((b) => b.z < 0) && baselineOnPierCols.some((b) => b.z > 0),
    'control check: both corridors emit road slope blocks on those columns when unoccupied',
  );
};

testRepeatedYColumnDeduplicationAndDeterminism();
console.log('civilblocks tests ok');
