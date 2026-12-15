import { testBridgeProfiles } from '../support/look';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import type {
  WorldCaveOpening,
  WorldCompiledBridge,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldProduct,
  WorldVillageProp,
} from '../../src/compiler/world/contract';
import { WorldSpatialBins } from '../../src/compiler/world/spatialBins';
import * as floraIndex from '../../src/export/targets/gltf/world/worldFloraIndex';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { collectStandingProps } from '../../src/export/targets/gltf/world/worldScatterBatch';
import * as standingIndex from '../../src/export/targets/gltf/world/worldStandingProps';
import { parseWorldSource } from '../../src/project/world';
import { compileWorldBundleParallel } from '../../../asset-build/src/node/worldChunkPool';
import { compileTestWorld } from '../support/world';
import { parseGlb } from './blockglb';

const CHUNK = 32;
const base = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world feature_probe {
  terrain { size = 64u; chunk_size = 32u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region vale { landform = continent; at = (0, 0); radius = 100; elevation = 14; climate = temperate; blend = 10; }
}`,
    'feature_probe.ashfox',
  ),
);

const poi = (x: number, z: number, facingDeg: number): WorldCompiledPoi => ({
  name: `poi_${x}_${z}`,
  asset: 'wall_lantern',
  position: [x, 14, z],
  facingDeg,
  scale: 1,
});

const bridge = (x: number, z: number): WorldCompiledBridge => ({
  name: `bridge_${x}_${z}`,
  roadName: 'road',
  position: [x, 14, z],
  direction: [1, 1],
  deckEnds: [14, 14],
  span: 8,
  width: 4,
  profile: testBridgeProfiles.authored('test.ashfox', 'timber'),
});

const opening = (x: number, z: number, radius: number): WorldCaveOpening => ({
  position: [x, 14, z],
  radius,
  kind: 'portal',
});

const cave = (openings: readonly WorldCaveOpening[]): WorldProduct['caves'][number] => ({
  name: 'probe',
  profile: 'karst_cavern',
  section: testBridgeProfiles.cave('test.ashfox', 'karst_cavern').value,
  lighting: 'none',
  connectRoads: false,
  entrance: [0, 14, 0],
  direction: [1, 0],
  radius: 1,
  height: 2,
  portals: [],
  chambers: [],
  segments: [],
  openings,
  walkableCells: 0,
});

const villageProp = (x: number, z: number): WorldVillageProp => ({
  id: `wire_${x}_${z}`,
  kind: 'wire',
  asset: 'utility_wire',
  position: [x, 20, z],
  facingDeg: 270,
  scale: 1,
  stretchX: 3,
  riseY: -1,
});

const settlement = (props: readonly WorldVillageProp[]): WorldCompiledSettlement => ({
  name: 'village',
  at: [0, 0],
  radius: 8,
  safeZone: 8,
  padElevation: 14,
  placements: [],
  village: {
    plan: 'plaza_ring',
    center: 'none',
    dressing: 'low',
    plazaCenter: [0, 0],
    plazaElevation: 14,
    plazaRadius: 0,
    lanes: [],
    plinths: [],
    exclusionMasks: [],
    props,
  },
});

const settlementWithExclusions = (): WorldCompiledSettlement => {
  const s = settlement([villageProp(0, -3), villageProp(-2, -2)]);
  return {
    ...s,
    placements: [
      {
        settlement: s.name,
        structure: 'house',
        alias: 'house',
        position: [8, 14, -1],
        footprint: [6, 10],
        facingDeg: 270,
        padElevation: 14,
        maxClearanceDelta: 0,
        doorThreshold: [2, -1],
      },
    ],
    village: {
      ...s.village!,
      plinths: [
        {
          alias: 'house',
          center: [8, -1],
          footprint: [6, 10],
          facingDeg: 270,
          topY: 14,
          bottomY: 12,
          cornerBottoms: [12, 12, 12, 12],
        },
      ],
      exclusionMasks: [
        { kind: 'wall', center: [-2, -8], halfSize: [1, 6], rotationDeg: 90 },
        { kind: 'farm', center: [-1, 5], halfSize: [3, 7], rotationDeg: 180 },
        { kind: 'lane', center: [-3, -3], halfSize: [3, 3], rotationDeg: 0 },
      ],
    },
  };
};

const featured = (): WorldProduct => ({
  ...base,
  pois: [poi(0, -3, 90), poi(-5, 0, 180), poi(-2, -2, 270), poi(-1e-16, -2, 0)],
  bridges: [bridge(0, 0), bridge(-6, -6)],
  caves: [cave([opening(13.5, 18, 1)]), cave([opening(-1, -17, 2), opening(0, 34, 2)])],
  settlements: [settlementWithExclusions(), settlement([villageProp(-2, -2)])],
});

const expectedBoxes: readonly floraIndex.ExclusionBox[] = [
  { cx: 0, cz: 0, halfW: 3, halfD: 5, facingDeg: 45 },
  { cx: -6, cz: -6, halfW: 3, halfD: 5, facingDeg: 45 },
  { cx: 8, cz: -1, halfW: 3.8, halfD: 5.8, facingDeg: 270 },
  { cx: -2, cz: -8, halfW: 1.5, halfD: 6.5, facingDeg: 90 },
  { cx: -1, cz: 5, halfW: 3.5, halfD: 7.5, facingDeg: 180 },
  { cx: 8, cz: -1, halfW: 3.6, halfD: 5.6, facingDeg: 270 },
  { cx: 2, cz: -1, halfW: 1.5, halfD: 1.5, facingDeg: 270 },
];

const scanFlora = (product: WorldProduct, ox: number, oz: number, span: number) => ({
  exclusions: expectedBoxes.filter(({ cx, cz, halfW, halfD }) => {
    const r = Math.hypot(halfW, halfD) + 1.5;
    return cx + r >= ox && cx - r <= ox + span && cz + r >= oz && cz - r <= oz + span;
  }),
  isNearOpening: (wx: number, wz: number) =>
    product.caves.some((c) =>
      c.openings.some(
        (op) => Math.hypot(wx - op.position[0], wz - op.position[2]) <= op.radius + 1.5,
      ),
    ),
});

const scanProps = (product: WorldProduct, cx: number, cz: number) => {
  const { size, chunkSize } = product.heightfield;
  const ox = -size * 0.5 + cx * chunkSize;
  const oz = -size * 0.5 + cz * chunkSize;
  return collectStandingProps(
    product,
    (x, z) => x >= ox && x < ox + chunkSize && z >= oz && z < oz + chunkSize,
  );
};

// The legacy half-open predicate also governs fractional grids with rounded seams.
{
  const chunkSize = 29.3;
  const size = 3 * chunkSize;
  const seam = -size * 0.5 + chunkSize;
  const fixture: WorldProduct = {
    ...base,
    heightfield: { ...base.heightfield, size, chunkSize, chunksPerAxis: 3 },
    pois: [poi(seam - 1e-14, seam, 90), poi(seam, seam, 180), poi(seam + 1e-14, seam, 270)],
  };
  for (const cx of [0, 1, 2]) {
    for (const cz of [0, 1, 2]) {
      assert.deepEqual(
        standingIndex.chunkStandingProps(fixture, cx, cz),
        scanProps(fixture, cx, cz),
      );
    }
  }
}

// Compare source order, seam predicates, and every emitted byte with the full-scan reference.
const verifyBundleParity = async (): Promise<void> => {
  const product = featured();
  for (const cx of [0, 1]) {
    for (const cz of [0, 1]) {
      const [ox, oz] = [-CHUNK + cx * CHUNK, -CHUNK + cz * CHUNK];
      const local = floraIndex.chunkFloraFeatures(product, ox, oz, CHUNK);
      assert.deepEqual(local.exclusions, scanFlora(product, ox, oz, CHUNK).exclusions);
      assert.deepEqual(
        standingIndex.chunkStandingProps(product, cx, cz),
        scanProps(product, cx, cz),
      );
    }
  }
  const { isNearOpening } = floraIndex.chunkFloraFeatures(product, 0, 0, CHUNK);
  assert.ok(isNearOpening(16, 18), 'opening ends exactly on the 16m tile boundary');
  assert.ok(!isNearOpening(16.001, 18), 'the exact radius still filters its tile');
  assert.ok(isNearOpening(0, 31.5), 'an opening outside the world can affect edge flora');

  const actual = buildWorldGltfBundle(featured());
  // The test runner exposes writable CommonJS exports for replacing the two selector modules.
  const props = mock.getter(
    require('../../src/export/targets/gltf/world/worldStandingProps'),
    'chunkStandingProps',
    () => scanProps,
  );
  const flora = mock.getter(
    require('../../src/export/targets/gltf/world/worldFloraIndex'),
    'chunkFloraFeatures',
    () => scanFlora,
  );
  try {
    const reference = buildWorldGltfBundle(featured());
    assert.equal(props.mock.callCount(), 4);
    assert.equal(flora.mock.callCount(), 4);
    assert.deepEqual(actual, reference);
  } finally {
    props.mock.restore();
    flora.mock.restore();
  }
  assert.equal(
    actual.chunks.reduce((sum, chunk) => sum + chunk.meta.poiCount, 0),
    product.pois.length,
  );
  assert.ok(
    actual.chunks.every((chunk) =>
      parseGlb(chunk.glbBytes).doc.nodes.some((node) => node.name?.endsWith('_LOD0_flora')),
    ),
    'the reference exercises ground flora in all four chunks',
  );
  const parallel = await compileWorldBundleParallel(featured(), { maxWorkers: 2 });
  assert.deepEqual(parallel, actual, 'cold worker chunks match the serial bundle');
};

const checkLocalWork = (chunksPerAxis: number) => {
  const size = chunksPerAxis * CHUNK;
  const centers = Array.from({ length: chunksPerAxis }, (_, i) => -size / 2 + i * CHUNK + 8);
  const positions = centers.flatMap((z) => centers.map((x) => [x, z] as const));
  let [poiReads, settlementReads, bridgeReads, caveReads, widestBoxQuery, widestOpeningTile] = [
    0, 0, 0, 0, 0, 0,
  ];
  const pois = positions.map(([x, z]) => poi(x, z, 0));
  const settlements = positions.map(([x, z]) => settlement([villageProp(x, z)]));
  const bridges = positions.map(([x, z]) => bridge(x, z));
  const caves = positions.map(([x, z]) => cave([opening(x, z, 1)]));
  const fixture: WorldProduct = {
    ...base,
    heightfield: { ...base.heightfield, size, chunksPerAxis },
    get pois() {
      poiReads += 1;
      return pois;
    },
    get settlements() {
      settlementReads += 1;
      return settlements;
    },
    get bridges() {
      bridgeReads += 1;
      return bridges;
    },
    get caves() {
      caveReads += 1;
      return caves;
    },
  };
  const { at, query } = WorldSpatialBins.prototype;
  const openings = mock.method(
    WorldSpatialBins.prototype,
    'at',
    function (this: WorldSpatialBins<unknown>, x: number, z: number) {
      const local = at.call(this, x, z);
      widestOpeningTile = Math.max(widestOpeningTile, local?.length ?? 0);
      return local;
    },
  );
  const exclusions = mock.method(
    WorldSpatialBins.prototype,
    'query',
    function (this: WorldSpatialBins<unknown>, bounds: Parameters<typeof query>[0]) {
      const local = query.call(this, bounds);
      widestBoxQuery = Math.max(widestBoxQuery, local.length);
      return local;
    },
  );
  try {
    for (const [i, [x, z]] of positions.entries()) {
      const cx = i % chunksPerAxis;
      const cz = Math.floor(i / chunksPerAxis);
      const props = standingIndex.chunkStandingProps(fixture, cx, cz);
      assert.deepEqual(
        props.pois.map((p) => p.position),
        [pois[i]!.position],
      );
      assert.deepEqual(
        props.village.map((p) => p.position),
        [[x, 20, z]],
      );
      const flora = floraIndex.chunkFloraFeatures(fixture, x - 8, z - 8, CHUNK);
      assert.equal(flora.exclusions.length, 1);
      assert.ok(flora.isNearOpening(x, z));
      assert.ok(!flora.isNearOpening(x + 6, z));
    }
    assert.equal(openings.mock.callCount(), positions.length * 2);
    assert.equal(exclusions.mock.callCount(), positions.length);
  } finally {
    openings.mock.restore();
    exclusions.mock.restore();
  }
  assert.deepEqual([poiReads, settlementReads, bridgeReads, caveReads], [1, 2, 1, 1]);
  return [widestBoxQuery, widestOpeningTile];
};

// Increasing the world from 4 to 64 chunks adds 16x the features and preserves local work.
for (const chunksPerAxis of [2, 4, 8]) assert.deepEqual(checkLocalWork(chunksPerAxis), [4, 1]);

globalThis.__ashfoxEngineTestPromises?.push(verifyBundleParity());
