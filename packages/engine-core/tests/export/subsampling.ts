import { exhaustiveBounds, measureCandidateVisits } from '../program/worldbinwork';
import { subterraneanIndex } from '../../src/export/targets/gltf/world/worldSubIndex';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import assert from 'node:assert/strict';
import type { WorldCaveOpening, WorldProduct } from '../../src/compiler/world/contract';
import { chamberBounds } from '../../src/compiler/world/subCoverage';
import { colliderCoverage } from '../../src/compiler/world/colliderGrid';
import { buildChunkBoxColliders } from '../../src/export/targets/gltf/world/worldColliders';
import { columnSolidIntervals } from '../../src/export/targets/gltf/world/worldRisers';
import { computePointSkyAccess } from '../../src/export/targets/gltf/world/worldSkyLight';
import { createWaterMeshBuffers } from '../../src/export/targets/gltf/world/worldSkyExposure';
import { emitSubterraneanWater } from '../../src/export/targets/gltf/world/worldSubWater';
import { encodeChunkSubBin } from '../../src/export/targets/gltf/world/worldSubSidecar';

const checkRisers = (product: WorldProduct) => {
  const settlement = product.settlements[0]!;
  const placement = settlement.placements[0]!;
  const volume = placement.subterraneanVolumes![0]!;
  const gaps = (cuts: readonly (readonly [number, number])[], top = 10) => {
    const subterraneanVolumes = cuts.map(([minY, maxY]) => ({ ...volume, minY, maxY }));
    const placements = [{ ...placement, subterraneanVolumes }];
    const world = { ...product, caves: [], settlements: [{ ...settlement, placements }] };
    return columnSolidIntervals(world, ...volume.center, top, 0);
  };
  assert.deepEqual(gaps([]), [[0, 10]]);
  assert.deepEqual(
    gaps([
      [-4, 0],
      [1, 1.5],
      [9.5, 13],
      [14, 20],
    ]),
    [[0, 10]],
  );
  assert.deepEqual(
    gaps([
      [3, 5],
      [1, 3],
      [-2, 0.25],
      [8, 12],
    ]),
    [
      [0.25, 1],
      [5, 8],
    ],
  );
  assert.deepEqual(gaps([[-1, 12]]), []);
  for (const count of [64, 128]) {
    const cuts = Array.from({ length: count }, (_, i) => [2 * i + 1, 2 * i + 2] as const);
    assert.deepEqual(
      gaps(cuts, 2 * count + 1),
      Array.from({ length: count + 1 }, (_, i) => [2 * i, 2 * i + 1]),
    );
  }
};

const checkColliders = (product: WorldProduct) => {
  const cave = product.caves[0]!;
  for (const size of [64, 65, 65.75, 66.5]) {
    const charge = colliderCoverage(size);
    const centers: number[] = [];
    for (let cell = Math.floor(-size / 2); cell < Math.floor(size / 2); cell++)
      centers.push(cell + 0.5);
    for (const [min, max] of [
      [-100, 100],
      [-40, -32.5],
      [31.5, 40],
      [32.5, 32.5],
      [0.3, 0.7],
      [50, 60],
    ] as const) {
      const hits: number = centers.filter((c) => c >= min && c <= max).length;
      assert.equal(charge({ minX: min, maxX: max, minZ: min, maxZ: max }), hits ** 2);
    }
    const chamber = { ...cave.chambers[0]!, center: [0.5, -10, 0.5] as const, rx: 0.2, rz: 0.2 };
    const heightfield = { ...product.heightfield, size, chunkSize: size, chunksPerAxis: 1 };
    const caves = [{ ...cave, segments: [], portals: [], chambers: [chamber] }];
    const world = { ...product, heightfield, caves, settlements: [] };
    const boxes = buildChunkBoxColliders(world, -size / 2, -size / 2, [], []);
    const floors = boxes.filter((box) => box.kind === 'cave_floor');
    assert.equal(floors.length, 1);
    assert.equal(charge(chamberBounds(chamber)), floors.length);
  }
};

const exhaustiveSky = (openings: readonly WorldCaveOpening[], x: number, y: number, z: number) => {
  let best = Infinity;
  for (const {
    position: [ox, oy, oz],
    radius,
  } of openings)
    best = Math.min(best, Math.max(0, Math.hypot(x - ox, y - oy, z - oz) - radius));
  return Math.max(0.03, Math.exp(-best / 11));
};

const checkSidecar = (product: WorldProduct, openings: readonly WorldCaveOpening[]) => {
  const cave = product.caves[0]!;
  const world = { ...product, caves: [{ ...cave, openings }] };
  const baseline = encodeChunkSubBin(product, 0, -32)!;
  const expected = baseline.bytes.slice();
  const view = new DataView(expected.buffer);
  const step = 32 / baseline.subRes;
  for (let off = 12; off < expected.length; off += 12) {
    const cell = view.getUint16(off, true);
    const x = ((cell % baseline.subRes) + 0.5) * step;
    const z = -32 + (Math.floor(cell / baseline.subRes) + 0.5) * step;
    const y = view.getFloat32(off + 4, true) + 0.5;
    expected[off + 3] = Math.round(exhaustiveSky(openings, x, y, z) * 255);
  }
  assert.deepEqual(encodeChunkSubBin(world, 0, -32)!.bytes, expected);
};

const checkSky = (product: WorldProduct) => {
  const cave = product.caves[0]!;
  const reach = -11 * Math.log(0.03);
  for (const radius of [1, 1024]) {
    const opening: WorldCaveOpening = { position: [-radius, 0, 0], radius, kind: 'skylight' };
    const openings = [opening];
    const world = { ...product, caves: [{ ...cave, openings }] };
    for (const x of [0, 11, reach - 1e-8, reach, reach + 1e-8])
      assert.equal(computePointSkyAccess(world, x, 0, 0, true), exhaustiveSky(openings, x, 0, 0));
    checkSidecar(product, openings);
  }
  for (const count of [64, 128]) {
    let reads = 0;
    const remote = Array.from({ length: count }, (_, i): WorldCaveOpening => ({
      kind: 'portal',
      radius: 1,
      get position() {
        reads++;
        return [500 + i, 0, 0] as const;
      },
    }));
    const local: WorldCaveOpening = { kind: 'portal', radius: 1, position: [-10, 0, -4] };
    const world = { ...product, caves: [{ ...cave, openings: [local, ...remote] }] };
    computePointSkyAccess(world, 0, 0, -4, true);
    reads = 0;
    assert.equal(computePointSkyAccess(world, -8, 0, -4), Math.exp(-1 / 11));
    assert.ok(encodeChunkSubBin(world, 0, -32));
    const water = createWaterMeshBuffers(false);
    emitSubterraneanWater({ product: world, originX: -0.5, originZ: -4.5, n: 1, stepM: 1 }, water);
    assert.ok(water.positions.length);
    assert.equal(reads, 0);
  }
};

const checkLocalCandidates = (product: WorldProduct) => {
  const cave = product.caves[0]!;
  const tiny = (x: number, z: number) => ({
    ...cave.chambers[0]!,
    center: [x, -10, z] as const,
    rx: 0.25,
    rz: 0.25,
  });
  for (const count of [200, 400]) {
    const remote = Array.from({ length: count }, (_, i) =>
      tiny(350 + (i % 20), 350 + Math.floor(i / 20)),
    );
    const chambers = [tiny(16.5, 16.5), ...remote];
    const heightfield = { ...product.heightfield, size: 2048, chunkSize: 1024, chunksPerAxis: 2 };
    const world = {
      ...product,
      heightfield,
      settlements: [],
      caves: [{ ...cave, segments: [], portals: [], chambers }],
    };
    for (const pad of [0, 1.4]) {
      const visits = measureCandidateVisits(
        () => subterraneanIndex({ ...world }),
        (index) => {
          for (let x = 0; x < 256; x++) index.cutsNear(x + 0.5, 16.5, pad);
        },
      );
      assert.equal(visits, pad === 0 ? 1 : 3);
    }
  }
};

const checkOverlappingCuts = (product: WorldProduct) => {
  const cave = product.caves[0]!;
  const chambers = [
    ...cave.chambers,
    { ...cave.chambers[0]!, id: 'annex', center: [0.5, -12, -4] as const, rx: 2, rz: 3 },
  ];
  const build = () => {
    const world = { ...product, caves: [{ ...cave, chambers }] };
    return [0, 1].map((cx) => {
      const chunk = buildWorldChunkArtifact(world, cx, 0);
      assert.ok(chunk.subBinBytes);
      return [
        chunk.glbBytes,
        chunk.subBinBytes,
        chunk.metaJson,
        chunk.navBinBytes,
        chunk.heightBinBytes,
      ];
    });
  };
  assert.deepEqual(build(), exhaustiveBounds(build));
};

export const checkSubSampling = (product: WorldProduct) => {
  checkLocalCandidates(product);
  checkOverlappingCuts(product);
  checkRisers(product);
  checkColliders(product);
  checkSky(product);
};
