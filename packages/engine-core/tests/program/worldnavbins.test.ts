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
  style: 'arch',
});

const makeCave = (
  name: string,
  segments: readonly (readonly [number, number, number])[],
  portals: readonly (readonly [number, number, number])[],
): WorldCompiledCave => ({
  name,
  profile: 'bored_tunnel',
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
