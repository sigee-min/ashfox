import assert from 'node:assert/strict';
import type { WorldHeightfield, WorldProduct } from '../../src/compiler/world/contract';
import {
  selectVisibleSettlementStructures,
  selectVisibleWorldChunks,
} from '../../src/export/targets/gltf/world/worldViewScope';

const makeHeightfield = (
  size: number,
  chunkSize: number,
  heightMin = 0,
  heightMax = 40,
): WorldHeightfield =>
  ({
    size,
    chunkSize,
    chunksPerAxis: size / chunkSize,
    heightMin,
    heightMax,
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

const testSteepPitchReproNearVertical = (): void => {
  // Repro 1: camPos=[0,180,0], lookAt=[0,0,-1], fov=46 previously dropped 6 of 16 visible chunks.
  const hf = makeHeightfield(256, 64, 0, 40);
  const view = {
    camPos: [0, 180, 0] as const,
    lookAt: [0, 0, -1] as const,
    fovDeg: 46,
    aspect: 960 / 600,
  };
  const coords = selectVisibleWorldChunks(hf, view);
  assert.equal(coords.length, 16, `expected all 16 visible chunks, got ${coords.length}/16`);

  const product = {
    settlements: [
      {
        placements: [
          { structure: 'south_below', position: [0, 10, 40] },
          { structure: 'north_below', position: [0, 10, -40] },
        ],
      },
    ],
  } as unknown as WorldProduct;
  const visible = selectVisibleSettlementStructures(product, view);
  assert.ok(visible.has('south_below'), 'in-range structure behind lookAt Z must stay visible');
  assert.ok(visible.has('north_below'), 'in-range structure ahead of lookAt Z must stay visible');
};

const testSteepPitchRepro65Deg = (): void => {
  // Repro 2: 65 deg pitch at camPos=[0,120,56], lookAt=[0,0,0], fov=60 previously dropped chunk (4,4).
  const hf = makeHeightfield(384, 64, 0, 40);
  const coords = selectVisibleWorldChunks(hf, {
    camPos: [0, 120, 56],
    lookAt: [0, 0, 0],
    fovDeg: 60,
    aspect: 960 / 600,
  });
  assert.ok(
    coords.some(([cx, cz]) => cx === 4 && cz === 4),
    'visible chunk (4,4) must be included under 65 deg pitch',
  );
  assert.ok(
    coords.some(([cx, cz]) => cx === 1 && cz === 4),
    'symmetric visible chunk (1,4) must be included under 65 deg pitch',
  );
};

const testStraightDownCamera = (): void => {
  const smallHf = makeHeightfield(256, 64, 0, 40);
  const view = {
    camPos: [0, 180, 0] as const,
    lookAt: [0, 0, 0] as const,
    fovDeg: 46,
    aspect: 960 / 600,
  };
  const smallCoords = selectVisibleWorldChunks(smallHf, view);
  assert.equal(
    smallCoords.length,
    16,
    `straight-down view should include all 16 chunks below, got ${smallCoords.length}`,
  );

  const largeHf = makeHeightfield(768, 64, 0, 40);
  const largeCoords = selectVisibleWorldChunks(largeHf, view);
  assert.ok(
    largeCoords.some(([cx, cz]) => cx === 6 && cz === 6),
    'center chunk under straight-down camera must be included',
  );
  assert.ok(
    !largeCoords.some(([cx, cz]) => cx === 0 && cz === 0),
    'far corner chunk outside straight-down frustum must be culled',
  );
};

const testJustOutsideFrustumCulled = (): void => {
  // Straight-down camera at y=100, fov=46, aspect=1, height=0..0:
  // padded frustum right reach at y=-32 is 132 * tan(23deg + 0.08rad) ~= 68.96m.
  // Chunk (6,5) spans x=[64,128] (padded x0=32 <= 68.96 -> inside);
  // Chunk (7,5) spans x=[128,192] (padded x0=96 > 68.96 -> just outside, must stay culled).
  const hf = makeHeightfield(640, 64, 0, 0);
  const view = {
    camPos: [0, 100, 0] as const,
    lookAt: [0, 0, 0] as const,
    fovDeg: 46,
    aspect: 1,
  };
  const coords = selectVisibleWorldChunks(hf, view);
  assert.ok(
    coords.some(([cx, cz]) => cx === 6 && cz === 5),
    'chunk inside padded frustum should be included',
  );
  assert.ok(
    !coords.some(([cx, cz]) => cx === 7 && cz === 5),
    'chunk just outside padded frustum must stay culled',
  );

  // Structure at x=86, y=10 (within 88m XZ radius): padded x0=62 > 114 * tan(0.4814) ~= 59.56 -> culled.
  const product = {
    settlements: [
      {
        placements: [
          { structure: 'just_inside', position: [80, 10, 0] },
          { structure: 'just_outside', position: [86, 10, 0] },
        ],
      },
    ],
  } as unknown as WorldProduct;
  const visible = selectVisibleSettlementStructures(product, view);
  assert.ok(visible.has('just_inside'), 'structure inside padded frustum should be included');
  assert.ok(!visible.has('just_outside'), 'structure just outside padded frustum must stay culled');
};

testFrustumChunkSelection();
testExplicitViewRadius();
testSettlementStructureSelection();
testSteepPitchReproNearVertical();
testSteepPitchRepro65Deg();
testStraightDownCamera();
testJustOutsideFrustumCulled();
console.log('worldviewscope tests passed');
