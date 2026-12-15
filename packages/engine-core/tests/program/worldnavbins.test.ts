import { testBridgeProfiles } from '../support/look';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { round2 } from '@ashfox/internal-contracts';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledSettlement,
  WorldHeightfield,
} from '../../src/compiler/world/contract';
import { compileNavGraph } from '../../src/compiler/world/navGraph';
import { WorldSpatialBins } from '../../src/compiler/world/spatialBins';
import { measureBinWork } from './worldbinwork';

const makeFlatHeightfield = (size: number, gridSize: number): WorldHeightfield => {
  const count = gridSize * gridSize;
  const normals = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) normals[i * 3 + 1] = 1;
  return {
    size,
    chunkSize: 64,
    chunksPerAxis: size / 64,
    chunkQuads: 16,
    gridSize,
    cellSize: size / (gridSize - 1),
    seaLevel: 0,
    oceanFloor: -10,
    heightMin: 10,
    heightMax: 10,
    heights: new Float32Array(count).fill(10),
    normals,
    temperature: new Float32Array(count),
    moisture: new Float32Array(count),
    climates: new Uint8Array(count),
    biomeProfiles: testBridgeProfiles.biomes,
    roadBindings: testBridgeProfiles.roadBindings,
    climateProfiles: testBridgeProfiles.climates,
    primaryClimate: testBridgeProfiles.primary,
    biomes: new Uint8Array(count),
    splatmap: new Uint8Array(count * 4),
    roadMask: new Float32Array(count),
    roadSurface: new Uint8Array(count),
    riverMask: new Float32Array(count),
    waterLevel: new Float32Array(count).fill(-1e6),
    cavePortalMask: new Uint8Array(count),
    skylight: new Float32Array(count).fill(1),
  };
};

const makeSettlement = (name: string, x: number, z: number): WorldCompiledSettlement => ({
  name,
  at: [x, z],
  radius: 10,
  safeZone: 12,
  padElevation: 10,
  placements: [],
});

const makeBridge = (name: string, x: number, z: number): WorldCompiledBridge => ({
  name,
  roadName: 'r',
  position: [x, 10, z],
  deckEnds: [10, 10],
  direction: [1, 0],
  span: 16,
  width: 6,
  profile: testBridgeProfiles.authored('test.ashfox', 'arch'),
});

const makeCave = (
  name: string,
  segments: readonly (readonly [number, number, number])[],
  portals: readonly (readonly [number, number, number])[],
): WorldCompiledCave => ({
  name,
  profile: 'bored_tunnel',
  section: testBridgeProfiles.cave('test.ashfox', 'bored_tunnel').value,
  lighting: 'none',
  connectRoads: false,
  entrance: segments[0]!,
  direction: [1, 0],
  radius: 3,
  height: 4,
  portals: portals.map((position, i) => ({
    id: `${name}_portal_${i}`,
    kind: i === 0 ? 'entrance' : 'exit',
    position,
    outwardDir: [-1, 0],
    radius: 3,
    height: 4,
  })),
  chambers: [],
  openings: [],
  segments: segments.map((center) => ({
    center,
    radius: 3,
    height: 4,
    floorY: center[1],
    ceilingY: center[1] + 4,
    profile: 'bored_tunnel',
  })),
  walkableCells: 16,
});

const testNavProximityBoundaryFiltersAndOrder = (): void => {
  const hf = makeFlatHeightfield(1024, 129);
  const settlements: readonly WorldCompiledSettlement[] = [
    // Cluster A (negative quadrant): exact 48m hit + 48.01m miss
    makeSettlement('a0', -200, -100),
    makeSettlement('a1', -152, -100), // dist = 48.00 from a0
    makeSettlement('a2', -248.01, -100), // dist = 48.01 from a0
    // Cluster B (positive quadrant): bridge at (200, 100) with 72m hit and 72.01m miss
    makeSettlement('b_hit', 272, 100), // dist = 72.00 from bridge
    makeSettlement('b_miss', 127.99, 100), // dist = 72.01 from bridge
    makeSettlement('b_mid', 210, 155), // dist = 55.90 from bridge (hit), > 48 from b_hit (miss)
  ];
  const bridges: readonly WorldCompiledBridge[] = [makeBridge('span_b', 200, 100)];
  const caves: readonly WorldCompiledCave[] = [
    makeCave(
      'hollow',
      [
        [-190, 10, -100],
        [-180, -10, -100],
        [-170, 10, -100],
      ],
      [[-190, 10, -100]],
    ),
  ];

  const graph = compileNavGraph(hf, settlements, [], bridges, caves, [], []);
  const proximity = graph.edges.filter((e) => e.kind === 'trail' || e.kind === 'bridge');

  // Verify exact expected edges and deterministic ascending (i, j) order
  assert.deepEqual(proximity, [
    { from: 'settlement:a0', to: 'settlement:a1', cost: 48, kind: 'trail' },
    { from: 'settlement:a0', to: 'cave:hollow:in', cost: 10, kind: 'trail' },
    { from: 'settlement:a0', to: 'cave:hollow:exit:2', cost: 30, kind: 'trail' },
    { from: 'settlement:a1', to: 'cave:hollow:in', cost: 38, kind: 'trail' },
    { from: 'settlement:a1', to: 'cave:hollow:exit:2', cost: 18, kind: 'trail' },
    { from: 'settlement:b_hit', to: 'bridge:span_b', cost: 72, kind: 'bridge' },
    {
      from: 'settlement:b_mid',
      to: 'bridge:span_b',
      cost: round2(Math.hypot(10, 55)),
      kind: 'bridge',
    },
  ]);
};

const testSparseDistantNavNodesScaleLocally = (): void => {
  const hf = makeFlatHeightfield(2048, 129);
  const settlements: WorldCompiledSettlement[] = [];
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 8; c += 1) {
      settlements.push(makeSettlement(`s_${r}_${c}`, -700 + c * 200, -700 + r * 200));
    }
  }
  const bridges: readonly WorldCompiledBridge[] = [makeBridge('far_bridge', 900, 900)];
  const caves: readonly WorldCompiledCave[] = [
    makeCave(
      'deep',
      [
        [900, -15, -900],
        [910, -15, -900],
      ],
      [],
    ),
  ];

  const querySpy = mock.method(WorldSpatialBins.prototype, 'query');
  const hypotSpy = mock.method(Math, 'hypot');
  try {
    const graph = compileNavGraph(hf, settlements, [], bridges, caves, [], []);
    const proximity = graph.edges.filter((e) => e.kind === 'trail' || e.kind === 'bridge');
    assert.equal(proximity.length, 0, 'distant nodes produce no proximity edges');
    assert.equal(
      querySpy.mock.callCount(),
      settlements.length + bridges.length + 2,
      'all nav nodes query WorldSpatialBins while cave accessibility stays deferred',
    );
    assert.equal(
      hypotSpy.mock.callCount(),
      1,
      `sparse nav graph avoids all-pairs and deferred cave checks (got ${hypotSpy.mock.callCount()} hypot calls)`,
    );
  } finally {
    querySpy.mock.restore();
    hypotSpy.mock.restore();
  }
};

const testDistantCavePortalsAvoidCrossCavePortalScans = (): void => {
  const hf = makeFlatHeightfield(2048, 129);
  const caves: WorldCompiledCave[] = [];
  for (let r = 0; r < 5; r += 1) {
    for (let c = 0; c < 5; c += 1) {
      const x = -800 + c * 400;
      const z = -800 + r * 400;
      caves.push(
        makeCave(
          `cave_${r}_${c}`,
          [
            [x, -20, z],
            [x + 12, -20, z],
          ],
          [
            [x, -20, z],
            [x + 6, -20, z],
          ],
        ),
      );
    }
  }
  // Place one settlement 20m from cave_0_0's entrance (-800, -800); its exit at (-788, -800) is
  // 6m from the second portal (-794, -800), outside radius+2.5 = 5.5m, and deep underground (-20).
  const settlements: readonly WorldCompiledSettlement[] = [makeSettlement('near', -820, -800)];

  const hypotSpy = mock.method(Math, 'hypot');
  try {
    const graph = compileNavGraph(hf, settlements, [], [], caves, [], []);
    const proximity = graph.edges.filter((e) => e.kind === 'trail' || e.kind === 'bridge');
    assert.deepEqual(proximity, [
      { from: 'settlement:near', to: 'cave:cave_0_0:in', cost: 20, kind: 'trail' },
    ]);
    assert.ok(
      hypotSpy.mock.callCount() < 40,
      `distant cave portals avoid O(caves*portals) scans (got ${hypotSpy.mock.callCount()} hypot calls)`,
    );
  } finally {
    hypotSpy.mock.restore();
  }
};

const testWidePortalsBoundIndexWork = (): void => {
  const hf = makeFlatHeightfield(4096, 129);
  const wide = makeCave(
    'vast',
    [
      [0, -40, 0],
      [600, -40, 0],
    ],
    [[0, -40, 0]],
  );
  const caves: readonly WorldCompiledCave[] = [
    { ...wide, portals: wide.portals.map((p) => ({ ...p, radius: 600 })) },
  ];
  const settlements = [makeSettlement('rim', 0, 40)];
  let graph: ReturnType<typeof compileNavGraph> | undefined;
  const work = measureBinWork(() => {
    graph = compileNavGraph(hf, settlements, [], [], caves, [], []);
  });
  const proximity = graph!.edges.filter((e) => e.kind === 'trail');
  assert.deepEqual(
    proximity.map((e) => e.to),
    ['cave:vast:in'],
    'deep cave node inside a 600m portal reach stays surface-accessible',
  );
  assert.ok(work < 64, `600m portal index work stays bounded (got ${work} bins)`);
};

const testExtremeFinitePortalReachKeepsCandidates = (): void => {
  const extreme = Number.MAX_VALUE;
  const hf = makeFlatHeightfield(4096, 129);
  const vast = makeCave(
    'vast',
    [
      [0, -40, 0],
      [600, -40, 0],
    ],
    [[0, -40, 0]],
  );
  const caves: readonly WorldCompiledCave[] = [
    { ...vast, portals: vast.portals.map((p) => ({ ...p, radius: extreme })) },
  ];
  let graph: ReturnType<typeof compileNavGraph> | undefined;
  const portalWork = measureBinWork(() => {
    graph = compileNavGraph(hf, [makeSettlement('rim', 0, 40)], [], [], caves, [], []);
  });
  assert.deepEqual(
    graph!.edges.filter((e) => e.kind === 'trail').map((e) => e.to),
    ['cave:vast:in'],
    'deep cave node inside an extreme finite portal reach stays surface-accessible',
  );
  assert.ok(
    Number.isFinite(portalWork) && portalWork < 64,
    `extreme portal index work stays bounded (got ${portalWork} bins)`,
  );
};

testNavProximityBoundaryFiltersAndOrder();
testSparseDistantNavNodesScaleLocally();
testDistantCavePortalsAvoidCrossCavePortalScans();
testWidePortalsBoundIndexWork();
testExtremeFinitePortalReachKeepsCandidates();
console.log('world nav spatial bins tests ok');

const measureCaveLinks = (count: number): number => {
  const spine = Array.from({ length: count }, (_, i) => [i * 4, 0, 0] as const);
  const branches = spine.map(([x]) => [x + 2, 1, 0] as const);
  const base = makeCave('mine', [...spine, ...branches], []);
  const cave: WorldCompiledCave = {
    ...base,
    segments: base.segments.map((s, i) =>
      i < count ? s : { ...s, branchId: String(i), breakBefore: true },
    ),
    chambers: branches.map(([x], i) => ({
      id: String(i),
      center: [x, i % 2 ? 5 : -5, 0],
      height: 4,
      rx: 2,
      rz: 2,
      skylight: 0,
      pillars: 'none',
    })),
  };
  const spy = mock.method(Math, 'hypot');
  const graph = (() => {
    try {
      return compileNavGraph(makeFlatHeightfield(2048, 129), [], [], [], [cave], [], []);
    } finally {
      spy.mock.restore();
    }
  })();
  const work = spy.mock.callCount();
  assert.equal(graph.nodes.length, count * 3);
  for (let i = count; i < count * 3; i++) {
    const node = graph.nodes[i]!;
    const [x, y, z] = node.position;
    const options = graph.nodes.slice(0, i < count * 2 ? count : count * 2);
    const distance = (p: typeof node) =>
      Math.hypot(p.position[0] - x, p.position[1] - y, p.position[2] - z);
    const best = options.reduce((a, b) => (distance(a) <= distance(b) ? a : b));
    assert.deepEqual(graph.edges[i - 1], {
      from: best.id,
      to: node.id,
      cost: round2(distance(best)),
      kind: 'cave',
    });
  }
  return work;
};
const smallWork = measureCaveLinks(64);
const largeWork = measureCaveLinks(128);
assert.ok(largeWork < smallWork * 3 && largeWork < 128 * 70, `${smallWork} -> ${largeWork}`);

const testRoundedVerticalJunctions = (): void => {
  const cave = makeCave(
    'shaft',
    [
      [0, 0, 0],
      [0, 2, 0],
      [0, 1.004, 0],
      [0, 1.8, 0],
    ],
    [],
  );
  const segments = cave.segments.map((segment, i) =>
    i < 2 ? segment : { ...segment, branchId: String(i), breakBefore: true },
  );
  const graph = compileNavGraph(
    makeFlatHeightfield(128, 129),
    [],
    [],
    [],
    [{ ...cave, segments }],
    [],
    [],
  );
  assert.deepEqual(
    graph.nodes.map((node) => node.id),
    ['cave:shaft:in', 'cave:shaft:1', 'cave:shaft:2', 'cave:shaft:3:3'],
  );
  assert.deepEqual(graph.edges.slice(1), [
    { from: 'cave:shaft:in', to: 'cave:shaft:2', cost: 1, kind: 'cave' },
    { from: 'cave:shaft:1', to: 'cave:shaft:3:3', cost: 0.2, kind: 'cave' },
  ]);
};
testRoundedVerticalJunctions();
