import assert from 'node:assert/strict';
import type { WorldHeightfield, WorldProduct } from '../../src/compiler/world/contract';
import {
  selectVisibleSettlementStructures,
  selectVisibleWorldChunks,
} from '../../src/export/targets/gltf/world/worldViewScope';

const makeHeightfield = (size: number, chunkSize: number): WorldHeightfield =>
  ({
    size,
    chunkSize,
    chunksPerAxis: size / chunkSize,
  }) as WorldHeightfield;

const testFrustumChunkSelection = (): void => {
  const hf = makeHeightfield(384, 64);
  // Camera looking +X from near the south edge: excludes western/northern off-frustum chunks.
  const coords = selectVisibleWorldChunks(hf, {
    camPos: [-20, 27, 142.5],
    lookAt: [58, 34, 142.5],
    fovDeg: 60,
    aspect: 960 / 600,
  });
  assert.ok(coords.length > 0 && coords.length < 36, `expected subset, got ${coords.length}/36`);
  // Camera chunk (cx=2, cz=5) must be included; far-west behind-camera chunk (cx=0, cz=0) excluded.
  assert.ok(
    coords.some(([cx, cz]) => cx === 2 && cz === 5),
    'camera chunk must be included',
  );
  assert.ok(
    !coords.some(([cx, cz]) => cx === 0 && cz === 0),
    'behind-camera far chunk must be excluded',
  );
  // Canonical (cz, cx) order must hold.
  for (let i = 1; i < coords.length; i += 1) {
    const [px, pz] = coords[i - 1]!;
    const [cx, cz] = coords[i]!;
    assert.ok(pz < cz || (pz === cz && px < cx), 'chunks must be in canonical (cz, cx) order');
  }
};

const testExplicitViewRadius = (): void => {
  const hf = makeHeightfield(384, 64);
  const near = selectVisibleWorldChunks(hf, {
    camPos: [23.5, 15, 180],
    lookAt: [23.5, 11, 120],
    fovDeg: 60,
    aspect: 960 / 600,
    viewRadius: 120,
  });
  const full = selectVisibleWorldChunks(hf, {
    camPos: [23.5, 15, 180],
    lookAt: [23.5, 11, 120],
    fovDeg: 60,
    aspect: 960 / 600,
  });
  assert.ok(
    near.length < full.length,
    `viewRadius should narrow chunks (${near.length} < ${full.length})`,
  );
};

const testSettlementStructureSelection = (): void => {
  const product = {
    settlements: [
      {
        placements: [
          { structure: 'near_front', position: [24, 10, 140] },
          { structure: 'near_behind', position: [24, 10, 220] },
          { structure: 'far_front', position: [24, 10, 40] },
        ],
      },
    ],
  } as unknown as WorldProduct;
  const visible = selectVisibleSettlementStructures(product, {
    camPos: [23.5, 15, 180],
    lookAt: [23.5, 11, 120],
    fovDeg: 60,
    aspect: 960 / 600,
  });
  assert.ok(visible.has('near_front'), 'in-range forward structure should be included');
  assert.ok(!visible.has('near_behind'), 'behind-camera structure should be excluded');
  assert.ok(!visible.has('far_front'), 'beyond interior cull radius structure should be excluded');
};

testFrustumChunkSelection();
testExplicitViewRadius();
testSettlementStructureSelection();
console.log('worldviewscope tests passed');
