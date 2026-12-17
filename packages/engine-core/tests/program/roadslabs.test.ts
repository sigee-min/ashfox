import { surfaceWorld } from '../support/worldsurfaces';
import { testBridgeProfiles } from '../support/look';
import assert from 'node:assert/strict';
import type {
  WorldCompiledBridge,
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldZ3BlockColumn,
  WorldZ3VoxelBlock,
  WorldZ3VoxelStep,
} from '../../src/compiler/world/contract';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import { collectRoadSlopeBlocks } from '../../src/compiler/world/roadSlabs';

const gridSize = 129;
const count = gridSize ** 2;
const heights = Float32Array.from({ length: count }, (_, i) => 10 + (i % gridSize) * 0.75);

const emit = (
  bridges: readonly WorldCompiledBridge[],
  settlements: readonly WorldCompiledSettlement[],
  occupied = new Set<string>(),
  roadBindings = testBridgeProfiles.roadBindings,
  code = 1,
) => {
  const stairs: WorldZ3VoxelStep[] = [];
  const shoulders: WorldZ3BlockColumn[] = [];
  const blocks: WorldZ3VoxelBlock[] = [];
  collectRoadSlopeBlocks(
    {
      bridges,
      settlements,
      gridSize,
      size: 128,
      chunkSize: 16,
      heights,
      roads: [
        {
          name: 'hill',
          kind: 'road',
          width: 12,
          surface: 'stone',
          maxSlopeLimit: 1,
          actualMaxSlope: 0.75,
          points: [
            [-28, 37, 0],
            [28, 79, 0],
          ],
        },
      ],
      roadMask: new Float32Array(count).fill(1),
      roadBindings,
      roadSurface: new Uint8Array(count).fill(code),
      riverMask: new Float32Array(count),
      waterLevel: new Float32Array(count),
      seaLevel: 0,
    },
    () => occupied,
    stairs,
    shoulders,
    blocks,
  );
  return { stairs, shoulders, blocks };
};

const deck: WorldCompiledBridge = {
  name: 'span',
  roadName: 'hill',
  profile: testBridgeProfiles.authored('test.ashfox', 'arch'),
  span: 8,
  width: 4,
  position: [-5.1, 52, 0],
  direction: [1, 0],
  deckEnds: [49, 55],
};
const house: WorldCompiledPlacement = {
  alias: 'hall',
  structure: 'hall',
  settlement: 'town',
  position: [12, 67, 0],
  footprint: [4, 8],
  facingDeg: 90,
  padElevation: 67,
  maxClearanceDelta: 0,
  doorThreshold: [20.5, 0.5],
};
const town: WorldCompiledSettlement = {
  name: 'town',
  at: [12, 0],
  radius: 16,
  safeZone: 16,
  padElevation: 67,
  placements: [house],
};

// Feed the exhaustive exclusion mask through the same slope and retaining-wall pass.
const exhaustive = (b: WorldCompiledBridge, p: WorldCompiledPlacement) => {
  const cols = new Set<string>();
  for (let ix = -64; ix < 64; ix++) {
    for (let iz = -64; iz < 64; iz++) {
      const x = ix + 0.5,
        z = iz + 0.5;
      const dx = x - b.position[0],
        dz = z - b.position[2];
      const [u, v] = b.direction;
      const onBridge =
        Math.abs(dx * u + dz * v) <= b.span / 2 + 1.6 &&
        Math.abs(dz * u - dx * v) <= b.width / 2 + 1.5;
      const door = p.doorThreshold!;
      if (
        onBridge ||
        isPointInPlacement(p, x, z, 0.55) ||
        Math.hypot(x - door[0], z - door[1]) <= 1.8
      )
        cols.add(`${ix},${iz}`);
    }
  }
  return cols;
};

const clear = emit([], []);
const { roadBindings } = surfaceWorld('hill').profiles;
for (const [code, tile] of [
  [2, 'arch_hill'],
  [4, 'sand_hill'],
] as const) {
  const hill = emit([], [], new Set(), roadBindings, code);
  assert.ok(hill.blocks.some((b) => b.tile === tile));
  assert.deepEqual(
    hill.blocks,
    clear.blocks.map((b) => (b.tile === 'dirt_path' ? { ...b, tile } : b)),
  );
}
assert.ok(clear.stairs.length > 100);
for (const facingDeg of [0, 90, 180, 270] as const) {
  const p = { ...house, facingDeg };
  const b: WorldCompiledBridge = { ...deck, direction: facingDeg % 180 === 0 ? [1, 0] : [0, -1] };
  const expected = emit([], [], exhaustive(b, p));
  assert.ok(expected.stairs.length < clear.stairs.length);
  assert.deepEqual(emit([b], [{ ...town, placements: [p] }]), expected);
}

// Count geometry reads, including the one-time index construction.
for (const n of [32, 64]) {
  let directions = 0,
    facings = 0,
    centers = 0;
  const bridges = Array.from({ length: n }, () => ({
    ...deck,
    position: [48, 10, 48] as const,
    get direction() {
      directions++;
      return deck.direction;
    },
  }));
  const placements = Array.from({ length: n }, () => ({
    ...house,
    position: [12, 10, 32] as const,
    doorThreshold: [14, 32] as const,
    get facingDeg() {
      facings++;
      return house.facingDeg;
    },
  }));
  const distant = Array.from({ length: n }, () => ({
    ...town,
    placements: [],
    get at() {
      centers++;
      return [55, 55] as const;
    },
  }));
  assert.deepEqual(emit(bridges, [...distant, { ...town, placements }]), clear);
  assert.ok(
    directions <= 2 * n && facings <= 2 * n && centers <= 2 * n,
    JSON.stringify({ directions, facings, centers }),
  );
}
