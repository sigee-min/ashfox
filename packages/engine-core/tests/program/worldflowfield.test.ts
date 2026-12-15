import assert from 'node:assert/strict';
import { mock } from 'node:test';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { WorldSpatialBins } from '../../src/compiler/world/spatialBins';
import {
  populateWaterFlowGrid,
  worldWaterFlowField,
} from '../../src/export/targets/gltf/world/worldFlowField';
import { buildWaterGrid, cellSampleAt } from '../../src/export/targets/gltf/world/worldWaterChutes';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from '../support/look';

import { cornerReachMask } from '../../src/export/targets/gltf/world/worldWaterFlow';

const wet = { height: -1, waterLevel: 0, wet: true, isRiver: true, fx: 0, fz: 0 };
for (const smooth of [false, true]) {
  const dry = { ...wet, wet: false, height: 1 };
  const edge = [wet, wet, wet, dry];
  for (const seed of [0, 1, 2, 3]) {
    assert.equal(cornerReachMask([wet, wet, wet, wet], seed, smooth), 15);
    assert.equal(cornerReachMask(edge, seed, smooth), seed === 3 ? 8 : 7);
  }
  const slope = [wet, wet, wet, { ...wet, waterLevel: 0.25 }];
  assert.equal(cornerReachMask(slope, 3, smooth), smooth ? 15 : 8);
}

type Point = readonly [number, number, number];

const CHUNK = 64;
const compiled = compileWithStdLook(
  parseWorldSource(
    'ashfox 1\nworld flow_field { terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -18; seed = 77; } }',
    'flow_field.ashfox',
  ),
);
const cells = compiled.heightfield.gridSize ** 2;
const FOAM_FALL: WorldProduct['waterfalls'][number] = {
  id: 'fall',
  riverId: 'river',
  top: [0, 9, 0],
  bottom: [0, 6, 0],
  width: 4,
  drop: 3,
  direction: [1, 0],
};

/** A flat, mask-free product, so every flow sample comes from the indexed geometry alone. */
const flatProduct = (
  rivers: readonly { readonly width: number; readonly points: readonly Point[] }[],
  waterfalls: WorldProduct['waterfalls'] = [],
): WorldProduct => ({
  ...compiled,
  heightfield: {
    ...compiled.heightfield,
    heights: new Float32Array(cells).fill(4),
    riverMask: new Float32Array(cells),
    waterLevel: new Float32Array(cells).fill(6),
  },
  rivers: rivers.map((river, i) => ({ id: `river_${i}`, maxFlow: 10, ...river })),
  waterfalls,
  bridges: [],
});

/** Reference flow direction: weighs every river segment in the world, with no index. */
const fullScanDirection = (
  product: WorldProduct,
  x: number,
  z: number,
): readonly [number, number] | null => {
  let [fx, fz] = [0, 0];
  for (const { width, points } of product.rivers) {
    const radius = Math.max(width * 1.35, product.heightfield.cellSize * 2.5);
    for (let i = 1; i < points.length; i += 1) {
      const [a, b] = [points[i - 1]!, points[i]!];
      const [dx, dz] = [b[0] - a[0], b[2] - a[2]];
      const len = Math.hypot(dx, dz);
      if (len <= 1e-4) continue;
      const t = Math.min(1, Math.max(0, ((x - a[0]) * dx + (z - a[2]) * dz) / len ** 2));
      const d2 = (x - a[0] - dx * t) ** 2 + (z - a[2] - dz * t) ** 2;
      if (d2 > radius ** 2) continue;
      fx += dx / len / (d2 + 0.25);
      fz += dz / len / (d2 + 0.25);
    }
  }
  const mag = Math.hypot(fx, fz);
  return mag <= 1e-6 ? null : [fx / mag, fz / mag];
};

// 1. Tiled queries match a full scan in all quadrants, rotations, tile edges, and off-world halos.
{
  const bend: readonly Point[] = [
    [3, 9, -2],
    [3, 9, -2],
    [17, 8, 5],
    [32, 8, 16],
    [66, 6, 41],
  ];
  const rotated = [0, 1, 2, 3].map((turn) => ({
    width: 2 + turn * 3,
    points: bend.map(([x, y, z]): Point => {
      const turns: readonly Point[] = [
        [x, y, z],
        [-z, y, x],
        [-x, y, -z],
        [z, y, -x],
      ];
      return turns[turn]!;
    }),
  }));
  const product = flatProduct([...rotated, { width: 4, points: [[0, 5, 0]] }]);
  const field = worldWaterFlowField(product);
  let [river, still] = [0, 0];
  for (let z = -80; z <= 80; z += 1) {
    for (let x = -80; x <= 80; x += 1) {
      const expected = fullScanDirection(product, x, z);
      const flow = field.sampleAt(x, z);
      assert.equal(flow.isRiver, expected !== null, `river membership at ${x},${z}`);
      const speed = Math.hypot(flow.fx, flow.fz);
      if (!expected) {
        assert.equal(speed, 0, `still water at ${x},${z}`);
        still += 1;
        continue;
      }
      assert.ok(speed >= 0.95 - 1e-9, `river speed at ${x},${z}`);
      assert.ok(
        Math.hypot(flow.fx / speed - expected[0], flow.fz / speed - expected[1]) < 1e-9,
        `flow direction at ${x},${z}`,
      );
      river += 1;
    }
  }
  assert.ok(river > 1000 && still > 1000, `both regimes sampled (${river} river, ${still} still)`);
}

// 2. River-mask cells outside every segment stay river cells, even where the bed is flat.
{
  const product = flatProduct([]);
  product.heightfield.riverMask.fill(1);
  assert.deepEqual(worldWaterFlowField(product).sampleAt(0, 0), { fx: 0, fz: 0, isRiver: true });
}

// 3. Plunge pools keep their inclusive radius across tile edges; shallow drops never foam.
{
  const shallow = { ...FOAM_FALL, bottom: [40, 6, 40], drop: 0.6 } as const;
  const product = flatProduct(
    [
      {
        width: 4,
        points: [
          [-30, 6, 0],
          [30, 6, 0],
        ],
      },
    ],
    [FOAM_FALL, shallow],
  );
  const field = worldWaterFlowField(product);
  for (const [x, z] of [
    [5.5, 0],
    [-5.5, 0],
    [0, 5.5],
    [0, -5.5],
  ] as const) {
    assert.ok(field.isPlungePoolAt(x, z), `pool rim at ${x},${z}`);
    assert.ok(!field.isPlungePoolAt(x * 1.01, z * 1.01), `outside pool rim at ${x},${z}`);
  }
  assert.ok(!field.isPlungePoolAt(40, 40), 'drops at or below 0.6m are not plunge pools');

  const heights = new Float32Array(32 * 32).fill(4);
  const tops = new Float32Array(32 * 32).fill(6);
  const { flowX } = populateWaterFlowGrid(heights, tops, 32, -16, -16, 1, field);
  assert.ok(flowX[16 * 32 + 16]! > 1.85, 'cells in the pool run at cascade speed');
  assert.ok(flowX[16 * 32 + 30]! < 1, 'cells past the pool keep river speed');
}

/** Runs `body` while recording index builds and the candidates each tile lookup returns. */
const watchBins = (body: () => void) => {
  const { add, at } = WorldSpatialBins.prototype;
  const lookups = new Map<WorldSpatialBins<unknown>, number>();
  let [adds, widest] = [0, 0];
  const watches = [
    mock.method(
      WorldSpatialBins.prototype,
      'add',
      function (this: WorldSpatialBins<unknown>, ...args: Parameters<typeof add>) {
        adds += 1;
        add.apply(this, args);
      },
    ),
    mock.method(
      WorldSpatialBins.prototype,
      'at',
      function (this: WorldSpatialBins<unknown>, x: number, z: number) {
        const found = at.call(this, x, z);
        lookups.set(this, (lookups.get(this) ?? 0) + 1);
        widest = Math.max(widest, found?.length ?? 0);
        return found;
      },
    ),
  ];
  try {
    body();
  } finally {
    for (const watch of watches) watch.mock.restore();
  }
  return { adds, widest, lookups: [...lookups.values()] };
};

/** One straight 8m-segment river and one waterfall per chunk row and chunk, across a whole world. */
const scaledProduct = (chunksPerAxis: number): WorldProduct => {
  const half = (chunksPerAxis * CHUNK) / 2;
  const axis = Array.from({ length: chunksPerAxis }, (_, i) => -half + (i + 0.5) * CHUNK);
  const rivers = axis.map((z) => ({
    width: 4,
    points: Array.from({ length: chunksPerAxis * 8 + 1 }, (_, i): Point => [
      -half + i * 8,
      6 - i * 0.01,
      z,
    ]),
  }));
  const falls = axis.flatMap((z) =>
    axis.map((x) => ({ ...FOAM_FALL, id: `fall_${x}_${z}`, bottom: [x, 6, z] as const })),
  );
  return flatProduct(rivers, falls);
};

// 4. Local candidates stay constant while chunk, segment, and waterfall counts grow 4x per step.
{
  const n = CHUNK / 2;
  const heights = new Float32Array(n * n).fill(4);
  const tops = new Float32Array(n * n).fill(6);
  const widest = [2, 4, 8].map((chunksPerAxis) => {
    const product = scaledProduct(chunksPerAxis);
    const half = (chunksPerAxis * CHUNK) / 2;
    const chunks = chunksPerAxis ** 2;
    const watched = watchBins(() => {
      for (let i = 0; i < chunks; i += 1) {
        const ox = -half + (i % chunksPerAxis) * CHUNK;
        const oz = -half + Math.floor(i / chunksPerAxis) * CHUNK;
        const field = worldWaterFlowField(product);
        const { isRiver } = populateWaterFlowGrid(heights, tops, n, ox, oz, 2, field);
        assert.ok(isRiver.includes(1) && isRiver.includes(0), `chunk ${i} mixes river and still`);
      }
    });
    assert.equal(watched.adds, chunks * 8 + chunks, 'segments and waterfalls are indexed once');
    assert.equal(
      Math.max(...watched.lookups),
      chunks * n * n,
      'each wet cell resolves flow and membership from one segment lookup',
    );
    return watched.widest;
  });
  assert.ok(widest[0]! > 0 && widest[0]! <= 6, `local candidates: ${widest[0]}`);
  assert.deepEqual(widest, [widest[0], widest[0], widest[0]], 'candidates ignore world scale');
}

// 5. Water grids of neighbouring chunks share one index and agree on their overlapping halo cells.
{
  const product = scaledProduct(2);
  const heights = new Float32Array(CHUNK * CHUNK).fill(4);
  // Halo columns sampled from the product snap a 6m level to this voxel water top.
  const tops = new Float32Array(CHUNK * CHUNK).fill(6.88);
  const origins = [-CHUNK, 0];
  const { adds } = watchBins(() => {
    for (const oz of origins) {
      const [west, east] = origins.map((ox) =>
        buildWaterGrid(product, heights, tops, CHUNK, ox, oz, 1, true),
      );
      let seamRiver = 0;
      for (let z = 0; z < CHUNK; z += 1) {
        for (let x = -2; x < 2; x += 1) {
          const [a, b] = [cellSampleAt(west!, x + CHUNK, z), cellSampleAt(east!, x, z)];
          assert.deepEqual(a, b, `seam cell ${x},${z}`);
          if (a.isRiver) seamRiver += 1;
        }
      }
      assert.ok(seamRiver > 0, 'rivers cross the chunk seam');
      assert.equal(west!.flowField, east!.flowField, 'one flow field per product');
    }
  });
  assert.equal(adds, 2 * 16 + 4, 'four water grids build the index once');
  const rebuilt = watchBins(() => worldWaterFlowField({ ...product, rivers: [] }));
  assert.equal(rebuilt.adds, 4, 'a different product never reuses a stale index');
}
