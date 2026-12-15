import { testBridgeProfiles } from '../support/look';
import { testGrowth, testFixtures } from '../support/fixtures';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  WorldBoundsIndex,
  WorldSpatialBins,
  type WorldXzBounds,
} from '../../src/compiler/world/spatialBins';
import { mock } from 'node:test';
import { createScatterGeometry } from '../../src/compiler/world/scatterGeometry';
import { createScatterPolicies } from '../../src/compiler/world/scatterPolicy';
import { parseWorldSource } from '../../src/project/world';
import type {
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldCompiledCave,
  WorldProduct,
} from '../../src/compiler/world/contract';
import { generateWorldScatter } from '../../src/compiler/world/scatter';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { compileTestWorld } from '../support/world';
import { streetTreeSiteViolation } from '../../src/compiler/world/village/streetTreeSite';
import { exhaustiveBounds, measureBinWork, measureCandidateVisits } from './worldbinwork';

const source = parseWorldSource(
  `ashfox 1
world sparse_street_trees {
  terrain { size = 2048u; chunk_size = 256u; chunk_quads = 16; }
  scatter lamps { asset = modern_streetlight; avoid = []; scale = (1, 1800); }
}`,
  'sparse_street_trees.ashfox',
);
const { size, chunkSize, chunkQuads, seaLevel } = source.terrain;
const cellSize = chunkSize / chunkQuads;
const gridSize = size / cellSize + 1;
const grid = { size, chunkSize, cellSize, gridSize };
const area = gridSize ** 2;
const edge = size / 2 - cellSize / 2;
const rule = source.scatters[0]!;
const policyFor = createScatterPolicies({
  growth: testGrowth,
  fixtures: testFixtures,
  settlements: [],
  roads: [],
  caves: [],
  pois: [-edge, edge].map((at) => ({
    asset: 'urban_street_tree',
    position: [at, 10, at - 1],
    facingDeg: 0,
    scale: 1,
  })),
  landUse: { ...grid, cells: new Uint8Array(area) },
  heightfield: {
    ...grid,
    seaLevel,
    heights: new Float32Array(area).fill(10),
    normals: new Float32Array(area * 3),
    riverMask: new Float32Array(area),
    waterLevel: new Float32Array(area),
    cavePortalMask: new Uint8Array(area),
  },
});
const clearance = 'street crown clearance';
const local = policyFor({ ...rule, scaleRange: [1, 1] });
const wide = policyFor(rule);

// Warm the shared tree index before measuring either query.
assert.equal(local.exclusionAt(-edge, -edge - 1, rule.asset), clearance);
const localBins = measureBinWork(() => {
  assert.equal(local.exclusionAt(-edge, -edge - 1, rule.asset), clearance);
});
assert.equal(localBins, 1, 'a narrow query uses the nearby bin');

let centreChecks = 0;
// Count exact checks directly, since the shared index resolves centres once on insertion.
const binsProto = WorldSpatialBins.prototype;
const some = binsProto.some;
const visits = mock.method(
  binsProto,
  'some',
  function (
    this: WorldSpatialBins<unknown>,
    bounds: WorldXzBounds,
    values: readonly unknown[],
    accept: (value: unknown) => boolean,
  ) {
    return some.call(this, bounds, values, (value) => {
      centreChecks++;
      return accept(value);
    });
  },
);
try {
  const checks: number[] = [];
  const bins = measureBinWork(() => {
    const probes = [
      [0, 0, clearance],
      [edge, edge, clearance],
      [edge, -edge, null],
    ] as const;
    for (const [x, z, expected] of probes) {
      centreChecks = 0;
      assert.equal(wide.exclusionAt(x, z, rule.asset), expected);
      checks.push(centreChecks);
    }
  });
  assert.equal(bins, 0, 'wide queries visit no bins, including when neither tree overlaps');
  assert.deepEqual(checks, [1, 2, 2], 'stop checking the centres at the first overlap');
} finally {
  visits.mock.restore();
}

const base = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world scatter_bounds {
 terrain { size = 64u; chunk_size = 32u; chunk_quads = 16; sea_level = 0; hydrology { rivers = 0; lakes = false; } }
}`,
    'scatter_bounds.ashfox',
  ),
);

const road = (x: number, kind: WorldCompiledRoad['kind']): WorldCompiledRoad => ({
  name: kind,
  kind,
  width: 4,
  surface: 'stone',
  actualMaxSlope: 0,
  maxSlopeLimit: 1,
  points: [
    [x, 10, -25],
    [x, 10, 25],
  ],
});
const town = (x: number): WorldCompiledSettlement => ({
  name: 'town',
  at: [x, 18],
  radius: 3,
  safeZone: 3,
  padElevation: 10,
  placements: [
    {
      settlement: 'town',
      structure: 'house',
      alias: 'house',
      position: [x, 10, -10],
      facingDeg: 270,
      footprint: [2, 6],
      padElevation: 10,
      maxClearanceDelta: 0,
    },
  ],
  village: {
    plan: 'plaza_ring',
    center: 'none',
    dressing: 'low',
    plazaCenter: [x, 18],
    plazaRadius: 1,
    plazaElevation: 10,
    lanes: [],
    plinths: [],
    props: [
      {
        asset: 'modern_streetlight',
        position: [x, 10, 4],
        facingDeg: 90,
        scale: 1,
        id: 'lamp',
        kind: 'lamp',
      },
    ],
    exclusionMasks: [{ kind: 'parcel', center: [x, -20], halfSize: [1, 4], rotationDeg: 37 }],
  },
});
const vault = (x: number): WorldCompiledCave => ({
  name: 'vault',
  profile: 'karst_cavern',
  section: testBridgeProfiles.cave('test.ashfox', 'karst_cavern').value,
  lighting: 'none',
  connectRoads: false,
  entrance: [x, 10, 0],
  direction: [1, 0],
  radius: 2,
  height: 4,
  portals: [],
  chambers: [],
  segments: [],
  walkableCells: 0,
  openings: [{ position: [x, 10, 0], radius: 2, kind: 'portal' }],
});

const dense = {
  ...rule,
  asset: 'crystal_prop',
  density: 1,
  minSpacing: 2,
  scaleRange: [1, 1] as const,
  avoid: ['roads', 'routes', 'settlements'] as const,
};
const geometry = (count: number) => {
  const remote = Array.from({ length: count }, (_, i) => 200 + i);
  return {
    roads: [road(4, 'route'), road(4, 'road'), ...remote.map((x) => road(x, 'road'))],
    settlements: [town(-12), ...remote.map(town)],
    caves: [vault(15), ...remote.map(vault)],
  };
};

const generate = (
  seed: number,
  env: ReturnType<typeof geometry>,
  scatters: typeof source.scatters,
) => {
  const hf = base.heightfield;
  const input = { ...base.source, terrain: { ...base.source.terrain, seed }, scatters };
  const instances = generateWorldScatter(
    testBridgeProfiles,
    input,
    env.settlements,
    env.roads,
    hf.heights,
    hf.normals,
    hf.biomes,
    hf.climates,
    hf.riverMask,
    hf.waterLevel,
    hf.gridSize,
    base.landUse,
    env.caves,
    hf.cavePortalMask,
    [],
    base.growth,
    [],
    base.fixtures,
  );
  return { ...base, ...env, source: input, scatters: instances };
};

const checkCold = (count: number) => {
  let reads = 0;
  const track = <T>(items: T[]) =>
    new Proxy(items, {
      get(target, key, receiver) {
        reads++;
        return Reflect.get(target, key, receiver);
      },
    });
  const features = geometry(count);
  const env = {
    settlements: track(features.settlements),
    roads: track(features.roads),
    caves: track(features.caves),
  };
  const inserts = mock.method(WorldBoundsIndex.prototype, 'add');
  const pois = track([...base.pois]);
  try {
    const empty = generate(3, env, []);
    assert.deepEqual(empty.scatters, []);
    const policies = createScatterPolicies({ ...empty, pois });
    const plain = policies({ ...dense, avoid: [] });
    const guarded = policies(dense);
    assert.equal(reads, 0);
    // Other audit gates read features independently of scatter.
    evaluateWorldAudit(empty);
    assert.equal(inserts.mock.callCount(), 0);
    // Each site contributes one opening, one building, a safe zone and a mask.
    const n = count + 1;
    for (let i = 0; i < 2; i++) {
      assert.equal(plain.exclusionAt(15, 0, dense.asset), 'cave clearance');
      assert.equal(inserts.mock.callCount(), n);
    }
    for (let i = 0; i < 2; i++) {
      assert.equal(plain.exclusionAt(20, 20, dense.asset), null);
      assert.equal(inserts.mock.callCount(), 2 * n);
    }
    assert.equal(guarded.exclusionAt(-12, -20, dense.asset), 'settlements');
    assert.equal(inserts.mock.callCount(), 4 * n);
    for (let i = 0; i < 2; i++) {
      assert.equal(guarded.exclusionAt(0.5, 0.5, dense.asset), 'routes');
      assert.equal(inserts.mock.callCount(), 4 * n + env.roads.length);
    }
  } finally {
    inserts.mock.restore();
  }
};
for (const count of [2, 128]) checkCold(count);

const replay = (seed: number, count: number) => {
  const world: WorldProduct = generate(seed, geometry(count), [dense]);
  const { scatters } = world;
  assert.ok(scatters.length > 20);
  const probes = [
    [0.5, 0.5],
    [-12, -10],
    [-12, -20],
    [15, 0],
    [20, 20],
  ] as const;
  const reasons = probes.map(([x, z]) => {
    const probe = { ...scatters[0]!, position: [x, 10, z] as const };
    return evaluateWorldAudit({ ...world, scatters: [probe] }).hardGates.find(
      (g) => g.id === 'scatter_avoidance',
    )!.message;
  });
  assert.match(reasons[0]!, /lamps \(routes\)/);
  assert.match(reasons[1]!, /building clearance/);
  assert.match(reasons[2]!, /settlements/);
  assert.match(reasons[3]!, /cave clearance/);
  return { scatters, reasons };
};

// SHA-256 of ordered instances and audit messages captured with eager construction.
for (const [seed, digest] of [
  [3, '68086459dc28a0ad43f56a2e0f3e4c52341d0c3024fbe30f7c6d93960ce84ff1'],
  [17, 'a4f4b6aebc46d123a18cbf85c944e9b2f7ff8eed78e0da4a65d5d58b84dc1644'],
] as const) {
  assert.equal(
    createHash('sha256')
      .update(JSON.stringify(replay(seed, 2)))
      .digest('hex'),
    digest,
  );
  const expected = exhaustiveBounds(() => replay(seed, 2));
  for (const count of [64, 128]) assert.deepEqual(replay(seed, count), expected);
}

const oversized = createScatterPolicies({ ...base, ...geometry(2) })({
  ...dense,
  scaleRange: [1, Number.MAX_VALUE],
});
assert.equal(oversized.exclusionAt(0, 0, dense.asset), 'cave clearance');

const comparisonCount = (count: number) => {
  const env = { ...geometry(count), growth: testGrowth, fixtures: base.fixtures };
  const policy = createScatterPolicies({ ...base, ...env })(dense);
  policy.exclusionAt(20, 20, dense.asset);
  streetTreeSiteViolation([-12, 4], env);
  const distance = mock.method(Math, 'hypot');
  const rotation = mock.method(Math, 'cos');
  try {
    for (let i = 0; i < 512; i++) {
      const x = (i % 48) - 23.5;
      const z = 4 * Math.floor(i / 48) - 20.5;
      policy.exclusionAt(x, z, dense.asset);
      streetTreeSiteViolation([x, z], env);
    }
    return [distance.mock.callCount(), rotation.mock.callCount()];
  } finally {
    rotation.mock.restore();
    distance.mock.restore();
  }
};
const comparisons = comparisonCount(0);
assert.ok(comparisons.every((n) => n > 0));
for (const count of [64, 128]) assert.deepEqual(comparisonCount(count), comparisons);

const denseVisits = (count: number) =>
  measureCandidateVisits(
    () => {
      const index = createScatterGeometry(
        [],
        [],
        Array.from({ length: count }, () => vault(0)),
      );
      index.hitsOpening(0, 0, 0);
      return index;
    },
    (index) => {
      for (let i = 0; i < count; i++) assert.equal(index.hitsOpening(0, 0, Number.MAX_VALUE), true);
    },
  );
assert.deepEqual([64, 128].map(denseVisits), [64, 128], 'one stored bound per dense first hit');

const contacts = () => {
  const index = createScatterGeometry([town(0), town(100)], [], [vault(0), vault(100)]);
  return [
    index.hitsOpening(4.2, 0, 0),
    index.hitsOpening(4.2, 4.2, 0),
    index.hitsOpening(500, 500, Number.MAX_VALUE),
    index.hitsBuilding(3.75, -10, 0),
    index.hitsBuilding(3.74, -10, 0),
    index.hitsBuilding(500, 500, Number.MAX_VALUE),
    index.hitsSettlement(0, -20),
    index.hitsSettlement(4, -16),
    index.hitsSettlement(104.5, 18),
    index.hitsSettlement(104.51, 18),
  ];
};
assert.deepEqual(contacts(), exhaustiveBounds(contacts));
