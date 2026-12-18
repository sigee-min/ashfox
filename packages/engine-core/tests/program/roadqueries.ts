import { testBridgeProfiles } from '../support/look';
import assert from 'node:assert/strict';
import { straightenBridgeDeckPoints } from '../../src/compiler/world/bridgeAlign';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import { compileRoadNetwork } from '../../src/compiler/world/layout';

import { markBuildingCells } from '../../src/compiler/world/roadWaypoints';
import { indexRoute } from '../../src/compiler/world/roadSamples';
import { ensureGentleSpans } from '../../src/compiler/world/roadSwitchback';
import {
  isInsideTunnelOverburden,
  sampleTunnelElevAt,
  type TunnelShortcutEdge,
} from '../../src/compiler/world/tunnelRoute';
import type { WorldSourceUnit } from '../../src/project/world/contract';
import type { WorldCompiledCave, WorldCompiledSettlement } from '../../src/compiler/world/contract';

const verifyExclusion = (source: WorldSourceUnit) => {
  const settlements = new Proxy<WorldCompiledSettlement[]>([], {
    get() {
      throw new Error('empty network visited settlements');
    },
  });
  const bytes = new Uint8Array(0);
  const values = new Float32Array(0);
  const result = compileRoadNetwork(
    source,
    settlements,
    bytes,
    values,
    values,
    bytes,
    { riverMask: values, waterLevel: values },
    129,
    1,
    'probe.ashfox',
    testBridgeProfiles,
  );
  assert.deepEqual(result, { roads: [], bridgePlans: [], approaches: new Map() });
  for (const facingDeg of [0, 45, 90, 135, 180, 270]) {
    for (const x of [0, -15, 15]) {
      const p = { position: [x, 0, 0] as const, facingDeg, footprint: [4, 4] as const };
      const masks = markBuildingCells([{ placements: [p] }], 65, 32);
      for (const [mask, margin] of [
        [masks.buildings, 1.35],
        [masks.tightBuildings, 0.4],
      ] as const) {
        const expected = Uint8Array.from({ length: 65 ** 2 }, (_, i) =>
          Number(isPointInPlacement(p, (i % 65) / 2 - 16, Math.floor(i / 65) / 2 - 16, margin)),
        );
        assert.deepEqual(mask, expected);
      }
    }
  }
};

const verifyAlignment = () => {
  const pts = Array.from({ length: 41 }, (_, i) => [i - 20, 0] as const);
  const plan = { at: [0, 1], direction: [1, 0], span: 8, width: 4 } as const;
  const other = { ...plan, at: [0, -1] as const };
  const gates = [
    [-4, 4],
    [0, 0],
    [4, 4],
  ] as const;
  const aligned = straightenBridgeDeckPoints(gates, [plan]);
  assert.deepEqual(aligned[0], gates[0]);
  assert.deepEqual(aligned[aligned.length - 1], gates[2]);
  const single = straightenBridgeDeckPoints(pts, [plan]);
  assert.equal(single.length, 39);
  assert.deepEqual(single[19], [0, 1]);
  assert.deepEqual(straightenBridgeDeckPoints(pts, [plan, other]), single);
  assert.deepEqual(straightenBridgeDeckPoints(pts, [other, plan])[19], [0, -1]);
  assert.equal(straightenBridgeDeckPoints(pts, [plan, { ...other, at: [7, -1] }]).length, 41);
  for (const count of [64, 128]) {
    let reads = 0;
    const remote = Array.from({ length: count }, (_, i) => ({
      ...plan,
      at: [100 + i * 32, 0] as const,
      get direction() {
        reads++;
        return plan.direction;
      },
    }));
    assert.deepEqual(straightenBridgeDeckPoints(pts, [...remote, plan]), single);
    assert.ok(reads <= count * 3);
  }
};

const verifyReturnCrossings = () => {
  const plan = { at: [0, 0], direction: [1, 0], span: 8, width: 2 } as const;
  // A road approaching from the side within the span has not reached
  // another bank. Guiding it across twice would introduce a water crossing.
  const approach = [
    [-15, 0],
    [0, 0],
    [15, 0],
    [1, 10],
    [3, 0],
    [15, 0],
  ] as const;
  assert.deepEqual(
    straightenBridgeDeckPoints(approach, [plan]),
    straightenBridgeDeckPoints(approach.slice(0, 3), [plan]),
  );
  // In either direction, re-entering the margin on the same bank adds no crossing.
  for (const x of [5, 6]) {
    const turn = [
      [-15, 0],
      [0, 0],
      [9, 0],
      [x, 0],
      [15, 0],
    ] as const;
    for (const points of [turn, [...turn].reverse()]) {
      assert.deepEqual(
        straightenBridgeDeckPoints(points, [plan]),
        straightenBridgeDeckPoints([points[0]!, [0, 0], points[4]!], [plan]),
      );
    }
  }
  for (const sign of [1, -1]) {
    const first = [
      [-15, 0],
      [0, 1],
      [15, 0],
    ] as const;
    const second = [
      [-15 * sign, 0],
      [0, -1],
      [15 * sign, 0],
    ] as const;
    const through = [
      [15, 20],
      [3, 21],
      [-15 * sign, 20],
    ] as const;
    const result = straightenBridgeDeckPoints([...first, ...through, ...second], [plan]);
    const outbound = straightenBridgeDeckPoints(first, [plan]);
    const inbound = straightenBridgeDeckPoints(second, [plan]);
    assert.deepEqual(result.slice(0, outbound.length), outbound);
    assert.deepEqual(result.slice(-inbound.length), inbound);
    assert.deepEqual(
      result.filter(([x, z]) => z >= 20 && (Math.abs(x) === 15 || z === 21)),
      through,
    );
    assert.equal(result.filter(([x, z]) => x === 0 && z === 0).length, 2);
  }
};

const verifyDeckSequences = () => {
  const pts = Array.from({ length: 29 }, (_, i) => [i - 14, 0] as const);
  const left = { at: [-6, 1], direction: [1, 0], span: 4, width: 2 } as const;
  const right = { ...left, at: [6, -1] } as const;
  const overlap = { ...left, at: [-1, -1] } as const;
  // Complete sequences from sequential deck application, including resampling roundoff.
  assert.deepEqual(straightenBridgeDeckPoints(pts, [right, left]), [
    [-14, 0],
    [-13, 0],
    [-12, 0],
    [-11, 0.1428571428571429],
    [-9.833333333333334, 0.4285714285714286],
    [-8.666666666666668, 0.7142857142857143],
    [-7.5, 1],
    [-6, 1],
    [-4.5, 1],
    [-3.3333333333333335, 0.7142857142857143],
    [-2.166666666666667, 0.4285714285714286],
    [-1, 0.1428571428571429],
    [0, 0],
    [1, -0.1428571428571429],
    [2.1666666666666665, -0.4285714285714286],
    [3.333333333333333, -0.7142857142857143],
    [4.5, -1],
    [6, -1],
    [7.5, -1],
    [8.666666666666666, -0.7142857142857143],
    [9.833333333333332, -0.4285714285714286],
    [11, -0.1428571428571429],
    [12, 0],
    [13, 0],
    [14, 0],
  ]);
  assert.deepEqual(straightenBridgeDeckPoints([...pts].reverse(), [left, right]), [
    [14, 0],
    [13, 0],
    [12, 0],
    [11, -0.1428571428571429],
    [9.833333333333334, -0.4285714285714286],
    [8.666666666666668, -0.7142857142857143],
    [7.5, -1],
    [6, -1],
    [4.5, -1],
    [3.3333333333333335, -0.7142857142857143],
    [2.166666666666667, -0.4285714285714286],
    [1, -0.1428571428571429],
    [0, 0],
    [-1, 0.1428571428571429],
    [-2.1666666666666665, 0.4285714285714286],
    [-3.333333333333333, 0.7142857142857143],
    [-4.5, 1],
    [-6, 1],
    [-7.5, 1],
    [-8.666666666666666, 0.7142857142857143],
    [-9.833333333333332, 0.4285714285714286],
    [-11, 0.1428571428571429],
    [-12, 0],
    [-13, 0],
    [-14, 0],
  ]);
  assert.deepEqual(straightenBridgeDeckPoints(pts, [left, overlap]), [
    [-14, 0],
    [-13, 0],
    [-12, 0],
    [-11, 0.1428571428571429],
    [-9.833333333333334, 0.4285714285714286],
    [-8.666666666666668, 0.7142857142857143],
    [-7.5, 1],
    [-6, 1],
    [-4.5, 1],
    [-4.75, 0],
    [-5, -1],
    [-3.75, -1],
    [-2.5, -1],
    [-1, -1],
    [0.5, -1],
    [1.6666666666666665, -0.7142857142857143],
    [2.833333333333333, -0.4285714285714286],
    [4, -0.1428571428571429],
    [5, 0],
    [6, 0],
    [7, 0],
    [8, 0],
    [9, 0],
    [10, 0],
    [11, 0],
    [12, 0],
    [13, 0],
    [14, 0],
  ]);
};

const measureAlignment = (count: number) => {
  let visits = 0;
  let copies = 0;
  const pts = Array.from(
    { length: count * 16 + 1 },
    (_, i) =>
      new Proxy([i, 0] as const, {
        get(target, key) {
          if (key === '0') visits++;
          return Reflect.get(target, key);
        },
      }),
  );
  const plans = Array.from({ length: count }, (_, i) => ({
    at: [8 + i * 16, 1] as const,
    direction: [1, 0] as const,
    span: 4,
    width: 2,
  })).reverse();
  // Count references appended or sliced during this synchronous call, including
  // unchanged prefixes and suffixes if per-deck route copies return.
  const { push, slice } = Array.prototype;
  try {
    Array.prototype.push = new Proxy(push, {
      apply(target, array, args) {
        if (Array.isArray(args[0])) copies += args.length;
        return Reflect.apply(target, array, args);
      },
    });
    Array.prototype.slice = new Proxy(slice, {
      apply(target, array, args) {
        const result = Reflect.apply(target, array, args);
        if (Array.isArray(result[0])) copies += result.length;
        return result;
      },
    });
    const aligned = straightenBridgeDeckPoints(pts, plans);
    assert.equal(aligned.length, pts.length - count * 2);
  } finally {
    Array.prototype.push = push;
    Array.prototype.slice = slice;
  }
  return { visits, copies };
};

const verifyDeckScaling = () => {
  const small = measureAlignment(64);
  const large = measureAlignment(128);
  for (const key of ['visits', 'copies'] as const) {
    assert.ok(
      small[key] > 0 && large[key] < 2.5 * small[key],
      key + ' ' + small[key] + ' -> ' + large[key],
    );
  }
};

const verifyTunnels = () => {
  const tunnel: TunnelShortcutEdge = {
    name: 'a',
    p0: [0, 0],
    p1: [8, 0],
    portalRadius: 17,
    lengthM: 8,
    spine2d: [
      [0, 0],
      [4, 0],
      [8, 0],
    ],
    spine3d: [
      [0, 3, 0],
      [4, 4, 0],
      [8, 5, 0],
    ],
  };
  const tunnels = [
    tunnel,
    {
      ...tunnel,
      portalRadius: 1,
      spine3d: [
        [0, 10, 0],
        [4, 11, 0],
        [8, 12, 0],
      ] as const,
    },
  ];
  for (const x of [-1, 0, 0.5, 0.501, 2, 4, 7.499, 7.5, 8, 9]) {
    assert.equal(isInsideTunnelOverburden(tunnels, x, 0), x > 0.5 && x < 7.5);
    assert.equal(sampleTunnelElevAt(tunnels, x, 0), x <= 2 ? 3 : x <= 6 ? 4 : 5);
  }
  assert.equal(sampleTunnelElevAt(tunnels, 4, 19.5), 4);
  assert.equal(sampleTunnelElevAt(tunnels, 4, 19.501), null);
  for (const count of [256, 4096]) {
    let reads = 0;
    const distant = [
      {
        ...tunnel,
        p0: [0, 100] as const,
        p1: [count - 1, 100] as const,
        spine2d: Array.from({ length: count }, (_, i) => [i, 100] as const),
        spine3d: Array.from({ length: count }, (_, i) => [i, 3, 100] as const),
        get portalRadius() {
          reads++;
          return 2;
        },
      },
    ];
    sampleTunnelElevAt(distant, 1, 0);
    reads = 0;
    for (let x = 2; x < 200; x++) {
      assert.equal(isInsideTunnelOverburden(distant, x, 0), false);
      assert.equal(sampleTunnelElevAt(distant, x, 0), null);
    }
    assert.equal(reads, 0);
  }
};

const verifySwitchbacks = () => {
  const gridSize = 257,
    n = gridSize ** 2;
  const pts = Array.from({ length: 193 }, (_, i) => [i - 96, 0] as const);
  const heights = Float32Array.from(
    { length: n },
    (_, i) => 20 + 10 * Math.cos((((i % 257) - 32) * Math.PI) / 24),
  );
  const opts = {
    maxSlope: 0.22,
    roadWidth: 3,
    nearOtherDeck: () => false,
    waypoints: pts.filter((_, i) => !(i % 24)),
    gridSize,
    size: 256,
    cellSize: 1,
    heights,
    seaLevel: 0,
    waterLevel: new Float32Array(n),
    blocked: () => false,
    repelled: () => false,
    lockedPads: new Uint8Array(n),
    riverMask: new Float32Array(n),
  };
  const steep = pts.slice(0, 25).filter((_, i) => i !== 8 && i !== 16);
  const section = { ...opts, waypoints: [steep[0]!, steep.at(-1)!] };
  let attempts = 0;
  const unchanged = ensureGentleSpans(steep, [], {
    ...section,
    blocked: () => {
      attempts++;
      return true;
    },
  });
  assert.ok(attempts > 0);
  assert.deepEqual(unchanged, steep);
  steep.forEach((point, i) => assert.equal(unchanged[i], point));
  const detour = ensureGentleSpans(steep, [], section);
  assert.ok(detour.some(([, z]) => z !== 0));
  assert.deepEqual([detour[0], detour.at(-1)], section.waypoints);
  const tied = indexRoute(pts, { ...opts, waypoints: [pts[0]!, [0.5, 0], pts[192]!] });
  assert.equal(tied.anchored([0, 0], 96), false);
  assert.equal(tied.anchored([1, 0], 97), true);
  // Exhaustive search output for eight alternating ascents and descents.
  for (const [maxSlope, length] of [
    [0.22, 753],
    [0.3, 625],
    [0.4, 377],
  ] as const) {
    const result = ensureGentleSpans(pts, [], { ...opts, maxSlope });
    assert.equal(result.length, length);
  }
  for (const maxSlope of [0.22, 0.4]) {
    for (const count of [512, 1024]) {
      let reads = 0;
      const points = Array.from(
        { length: count },
        (_, i) =>
          new Proxy([i, 0] as const, {
            get(target, key) {
              reads++;
              return Reflect.get(target, key);
            },
          }),
      );
      const route = indexRoute(points, {
        ...opts,
        maxSlope,
        waypoints: points.filter((_, i) => i % 8 === 0),
      });
      const accepted: (readonly [number, number])[] = [];
      points.forEach((p, i) => {
        route.anchored(p, i);
        accepted.push(p);
        route.accept(accepted);
        if (i % 8 === 0) assert.equal(route.excluding(i, i + 8)([i, 1], [i, 0], [i + 8, 0]), false);
      });
      assert.ok(reads < count * 50, String(reads));
    }
  }
};

export const verifyRoadQueries = (source: WorldSourceUnit) => {
  verifyExclusion(source);
  verifyAlignment();
  verifyDeckSequences();
  verifyReturnCrossings();
  verifyDeckScaling();
  verifyTunnels();
  verifySwitchbacks();
};

export const slopedTunnel = (xs: readonly number[]): WorldCompiledCave => ({
  name: 'cut',
  profile: 'bored_tunnel',
  section: testBridgeProfiles.cave('test.ashfox', 'bored_tunnel').value,
  lighting: 'none',
  connectRoads: true,
  entrance: [-8, 10, -10],
  exit: [8, 10, -10],
  direction: [1, 0],
  radius: 3,
  height: 4,
  portals: [],
  chambers: [],
  openings: [],
  walkableCells: 0,
  segments: [-8, ...xs, 8].map((x) => ({
    center: [x, 10, -10],
    radius: 3,
    height: 4,
    floorY: 10 + x / 2,
    ceilingY: 14 + x / 2,
    profile: 'bored_tunnel',
  })),
});
