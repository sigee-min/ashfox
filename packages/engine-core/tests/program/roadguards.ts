import { testBridgeProfiles } from '../support/look';
type RoadRouteOptions = Parameters<
  ReturnType<typeof import('../../src/compiler/world/astar').createRoadRouter>
>[0];
import { deckBounds, deckGrid } from '../../src/compiler/world/bridgeColumns';
import { prepareRoadBridgesAndBanks } from '../../src/compiler/world/bridgeSynth';
import { WorldInputError } from '../../src/project/world/contract';
import { WORLD_BRIDGE_MAX_STAMPS } from '../../src/project/world/limits';
import assert from 'node:assert/strict';
import { createRoadRouter } from '../../src/compiler/world/astar';
import { computeAStarEdgeCost } from '../../src/compiler/world/astarCost';
import { isPointOnBridgeDeck } from '../../src/compiler/world/bridgeDeck';
import { toDeckFootprints } from '../../src/compiler/world/bridgeAlign';
import { compileRoadNetwork } from '../../src/compiler/world/layout';
import { indexBridgeReach, indexRoadBridges } from '../../src/compiler/world/roadBridges';
import {
  routeBlocker,
  gradeSingleRoutedEntry,
  type RoadCompileCtx,
} from '../../src/compiler/world/roadGradePass';
import type { RoadBridgeZone } from '../../src/compiler/world/roadGrade';

type Context = () => RoadCompileCtx;
const deck = { name: 'deck', onRoad: 'crossing', at: [0, 0], span: 8, style: 'arch' } as const;

const verifyFerries = (ctx: RoadCompileCtx) => {
  const gridSize = 1025;
  const fine = { ...ctx, gridSize, cellSize: 1 / 16, buildings: new Uint8Array(gridSize ** 2) };
  const ferry = { ...ctx.source.roads[0]!, kind: 'ferry' as const, width: 32 };
  const center = 512 * gridSize + 512;
  const hypot = Math.hypot,
    set = Map.prototype.set;
  let visits = 0,
    clears = 0;
  try {
    Math.hypot = (...args) => {
      visits++;
      return hypot(...args);
    };
    Map.prototype.set = function (key, value) {
      if (value === false) clears++;
      return set.call(this, key, value);
    };
    for (let i = 0; i < 100; i++) {
      const blocked = routeBlocker(fine, { ...ferry, name: 'boat_' + i }, [
        [0, 0],
        [1, 0],
      ]);
      assert.equal(blocked(center), false);
      assert.equal(blocked(center + 205), false);
    }
  } finally {
    Math.hypot = hypot;
    Map.prototype.set = set;
  }
  assert.equal(clears, 0);
  assert.equal(visits, 0);
  const second = { ...ferry, name: 'boat' };
  const overlap = {
    ...ctx.source,
    routes: [second],
    bridges: [deck, { ...deck, onRoad: second.name, name: 'other' }],
  };
  const shared = {
    ...fine,
    bridges: indexRoadBridges(overlap, gridSize, testBridgeProfiles, 'test.ashfox'),
  };
  for (const owner of [ferry, second]) {
    const guarded = routeBlocker(shared, owner, [[28, 0]]);
    const free = routeBlocker(shared, owner, [[0, 0]]);
    assert.ok(guarded(center));
    assert.ok(!free(center));
    assert.ok(guarded(center));
  }
};

const verifyOwner = (context: Context) => {
  const { source, gridSize } = context();
  const owner = { ...source.roads[0]!, width: 32 };
  const neighbor = {
    ...owner,
    name: 'lane',
    width: 2,
    from: { kind: 'point', at: [-28, 12] },
    to: { kind: 'point', at: [28, 12] },
  } as const;
  for (const roads of [
    [owner, neighbor],
    [neighbor, owner],
  ]) {
    const run = (bridge: typeof deck & { readonly width?: number }) => {
      const input = { ...source, roads, bridges: [bridge] };
      const ctx = {
        ...context(),
        source: input,
        bridges: indexRoadBridges(input, gridSize, testBridgeProfiles, 'test.ashfox'),
      };
      const blocked = routeBlocker(ctx, neighbor, []);
      const cell = (z: number) => (32 + z) * 65 + 32;
      assert.equal(routeBlocker(ctx, owner, [])(cell(0)), false);
      for (const z of [12, 16, 23, 24, 25]) {
        assert.equal(blocked(cell(z)), z <= 23);
        assert.equal(ctx.bridges.detour(neighbor.name, 0, z), z <= 24);
      }
      const result = compileRoadNetwork(
        input,
        [],
        ctx.lockedPads,
        ctx.heights,
        ctx.roadMask,
        ctx.roadSurface,
        ctx.water,
        65,
        1,
        ctx.file,
        testBridgeProfiles,
      );
      const footprint = toDeckFootprints(result.bridgePlans)[0]!;
      assert.equal(footprint.width, 32);
      for (const z of [12, 16, 16.000001])
        assert.equal(isPointOnBridgeDeck(footprint, 0, z), z <= 16);
      const lane = result.roads.find((r) => r.name === neighbor.name)!;
      assert.ok(lane.points.every(([x, , z]) => !isPointOnBridgeDeck(footprint, x, z)));
      return result;
    };
    assert.deepEqual(run(deck), run({ ...deck, width: 32 }));
  }
};

const exhaustive = (bridges: readonly RoadBridgeZone[]) => {
  const near = (factor: number) => (x: number, z: number) =>
    bridges.some((b) => Math.hypot(x - b.x, z - b.z) <= b.span * factor);
  return { edge: near(0.55), corridor: near(1) };
};

const verifyReach = (ctx: RoadCompileCtx) => {
  const route = createRoadRouter(ctx.gridSize);
  const opts = {
    ...ctx,
    ...ctx.water,
    kind: 'road',
    name: 'crossing',
    surfaceIndex: 2,
    width: 3,
    maxSlope: 0.3,
    gradeTerrain: true,
    seaLevel: 0,
    size: 64,
    blocked: () => false,
    repelled: () => false,
    waypoints: [
      [-24, 0],
      [0, 0],
      [-24, 2],
    ],
  } as const;
  const center = 32 * 65 + 32;
  ctx.water.waterLevel[center] = 20;
  const cost = (reach: RoadRouteOptions['bridgeReach']) =>
    computeAStarEdgeCost(
      {
        ...opts,
        softSlopeCap: 0.18,
        selfAvoid: new Set(),
        bridgeEdge: reach.edge,
      },
      center - 1,
      center,
      1,
      0,
      1,
    );
  for (const span of [8, 16])
    for (const factor of [0.55, 1])
      for (const delta of [-1e-8, 0, 1e-8]) {
        const bridges = [
          { x: 0, z: span * factor + delta, span, width: 4 },
          { x: 30, z: 30, span: 4, width: 2 },
        ];
        const indexed = indexBridgeReach(bridges),
          reference = exhaustive(bridges);
        assert.equal(indexed.edge!(0, 0), reference.edge(0, 0));
        assert.equal(indexed.corridor(0, 0), reference.corridor(0, 0));
        assert.equal(cost(indexed), cost(reference));
        assert.equal(cost(indexed), reference.edge(0, 0) ? 1 : 4000);
        const result = route({ ...opts, bridgeReach: indexed });
        assert.ok(result);
        assert.deepEqual(result, route({ ...opts, bridgeReach: reference }));
      }
};

const measureSparse = (n: number) => {
  let reads = 0;
  const bridges = Array.from({ length: n }, (_, i) => ({
    get x() {
      reads++;
      return i;
    },
    z: 1000,
    width: 4,
    span: i % 2 ? 8 : 16,
  }));
  const reach = indexBridgeReach(bridges);
  for (let pass = 0; pass < 2; pass++)
    for (let x = 0; x < n; x++) {
      assert.equal(reach.edge!(x, 0), false);
      assert.equal(reach.corridor(x, 0), false);
    }
  assert.equal(reads, n, 'only index construction reads distant centres');
  return reads;
};

const waterFor = (ctx: RoadCompileCtx) => ({
  ...ctx.source.terrain,
  ...ctx.water,
  lakes: [],
  gridSize: ctx.gridSize,
  cellSize: ctx.cellSize,
  heights: ctx.heights,
  lockedPads: ctx.lockedPads,
});

const verifySpans = (ctx: RoadCompileCtx) => {
  const owner = ctx.source.roads[0]!;
  for (const [span, effective] of [
    [1, 6],
    [7, 8],
    [64, 64],
    [65, 64],
    [200, 64],
  ] as const) {
    for (const override of [{}, { width: 4 }]) {
      const width = override.width ?? owner.width;
      const index = indexRoadBridges(
        { ...ctx.source, bridges: [{ ...deck, span, ...override }] },
        ctx.gridSize,
        testBridgeProfiles,
        'test.ashfox',
      );
      const owned = index.owned(deck.onRoad);
      const reach = indexBridgeReach(owned);
      const [plan] = prepareRoadBridgesAndBanks(
        owned,
        owner.name,
        owner.width,
        false,
        [
          [-24, 0],
          [24, 0],
        ],
        waterFor(ctx),
        testBridgeProfiles.forRoad(),
      );
      assert.equal(plan!.span, effective);
      assert.equal(plan!.width, width);
      for (const delta of [0, 1e-7]) {
        const radius = (effective + width) / 2;
        assert.equal(index.blocked('lane', radius + 3 + delta, 0), !delta);
        assert.equal(index.detour('lane', radius + 4 + delta, 0), !delta);
        assert.equal(reach.edge!(effective * 0.55 + delta, 0), !delta);
        assert.equal(reach.corridor(effective + delta, 0), !delta);
      }
      assert.equal(index.blocked('lane', 90, 0), false);
    }
  }
};

const verifyFerrySamples = (ctx: RoadCompileCtx) => {
  for (const legs of [8, 64]) {
    const route = Array.from({ length: legs + 1 }, (_, i) => [i % 2 ? 24 : -24, 0] as const);
    const before = route.slice();
    let reads = 0;
    const observed = new Proxy(route, {
      get(target, key, receiver) {
        reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    assert.deepEqual(
      prepareRoadBridgesAndBanks(
        [],
        'boat',
        4,
        false,
        observed,
        waterFor(ctx),
        testBridgeProfiles.forRoad(),
      ),
      [],
    );
    assert.equal(reads, 0);
    assert.deepEqual(route, before);
  }
};

const verifyCosts = (ctx: RoadCompileCtx) => {
  const item = ctx.source.roads[0]!;
  const bridges = [{ ...deck, span: 7, width: 4 }];
  for (const [size, chunkSize, gridSize, lower, center, shifted] of [
    // Step 1, step below 1, then 128/43. On the coarse grid offsets -4..3 hit
    // columns -2..1 relative to the seam. Moving two metres hits only -1..1.
    [64, 32, 65, 32, 32, 32],
    [64, 31.75, 65, 32, 32, 32],
    [1536, 128, 513, 6, 8, 6],
  ] as const) {
    const terrain = { ...ctx.source.terrain, size, chunkSize };
    const ledger = indexRoadBridges(
      { ...ctx.source, terrain, bridges },
      gridSize,
      testBridgeProfiles,
      'test.ashfox',
    );
    const estimate = ledger.owned(item.name)[0]!;
    assert.equal(estimate.span, 8);
    const incidental = { ...estimate, direction: [1, 0] as const };
    assert.equal(ledger.reserveEstimate(item, ctx.file, [incidental]), lower);
    const plan = { ...incidental, at: deck.at, auto: false };
    assert.equal(ledger.reserveAligned(item, ctx.file, [plan]), center);
    for (const direction of [
      [1, 0],
      [0, 1],
    ] as const) {
      const at = [direction[0] * 2, direction[1] * 2] as const;
      assert.equal(ledger.reserveAligned(item, ctx.file, [{ ...plan, direction, at }]), shifted);
    }
    // @ts-expect-error An incidental axis cannot supply an aligned centre.
    const unresolved = () => deckBounds(deckGrid({ ...terrain, gridSize }), incidental);
    void unresolved;
  }
};

const verifyReplacement = (ctx: RoadCompileCtx) => {
  const first = ctx.source.roads[0]!;
  const second = { ...first, name: 'competing' };
  const terrain = { ...ctx.source.terrain, size: 2048, chunkSize: 128 };
  const ledger = indexRoadBridges(
    { ...ctx.source, terrain },
    1025,
    testBridgeProfiles,
    'test.ashfox',
  );
  const plan = {
    ...deck,
    profile: testBridgeProfiles.authored('test.ashfox', deck.style),
    span: 64,
    width: 32,
    direction: [1, 0] as const,
    auto: false,
  };
  // Two-metre columns. Reserve 127 * 512 + 496 + 12, leaving four.
  const bulk = [
    ...Array.from({ length: 127 }, (_, i) => ({ ...plan, name: 'bulk_' + i })),
    { ...plan, span: 62, at: [1, 0] as const },
    { ...plan, span: 24, width: 2, at: [0, 1] as const },
  ];
  const last = { ...plan, name: 'last', onRoad: second.name, span: 8, width: 1 };
  const shifted = { ...last, at: [1, 0] as const };
  const rejected = (name: string) => (e: unknown) =>
    e instanceof WorldInputError &&
    e.detail.code === 'world.bounds' &&
    e.detail.span === first.span &&
    e.detail.actual === name &&
    e.detail.expected.includes('bridge kit stamps');
  const charge = () => ledger.reserveAligned(first, ctx.file, bulk);
  const replace = (p: typeof last | typeof shifted) => ledger.reserveAligned(second, ctx.file, [p]);
  assert.equal(charge(), WORLD_BRIDGE_MAX_STAMPS - 4);
  assert.equal(replace(last), 4);
  assert.equal(replace(last), 4);
  assert.throws(() => replace(shifted), rejected('last'));
  const grow = () =>
    ledger.reserveAligned(first, ctx.file, [
      ...bulk,
      { ...last, onRoad: first.name, name: 'grow' },
    ]);
  assert.throws(grow, rejected('grow'));
  assert.equal(ledger.reserveAligned(second, ctx.file, []), 0);
  assert.equal(ledger.reserveAligned(second, ctx.file, []), 0);
  assert.throws(() => replace(shifted), rejected('last'));
  assert.equal(replace(last), 4);
  assert.equal(ledger.reserveAligned(first, ctx.file, []), 0);
  assert.equal(replace(shifted), 5);
  assert.throws(charge, rejected('deck'));
};

const verifyBudget = (ctx: RoadCompileCtx) => {
  const item = ctx.source.roads[0]!;
  const bridges = Array.from({ length: 100 }, (_, i) => ({
    ...deck,
    name: 'deck_' + i,
    at: [(i % 10) * 16 - 72, Math.floor(i / 10) * 70 - 315] as const,
    width: 12,
    span: 64,
  }));
  const input = { ...ctx.source, terrain: { ...ctx.source.terrain, size: 768 }, bridges };
  const rejected = (error: unknown) =>
    error instanceof WorldInputError &&
    error.detail.code === 'world.bounds' &&
    error.detail.span === item.span &&
    error.detail.expected.includes('bridge kit stamps');
  let reads = 0;
  const heights = new Proxy(ctx.heights, {
    get(target, key) {
      reads++;
      return Reflect.get(target, key, target);
    },
  });
  assert.throws(
    () =>
      compileRoadNetwork(
        input,
        [],
        ctx.lockedPads,
        heights,
        ctx.roadMask,
        ctx.roadSurface,
        ctx.water,
        65,
        12,
        ctx.file,
        testBridgeProfiles,
      ),
    rejected,
  );
  assert.equal(reads, 0, 'reject mandatory cells before route sampling');
  const inputDecks = {
    ...ctx.source,
    bridges: Array.from({ length: WORLD_BRIDGE_MAX_STAMPS / (64 * 32) }, (_, i) => ({
      ...deck,
      span: 200,
      width: 32,
      name: 'edge_' + i,
    })),
  };
  const index = indexRoadBridges(inputDecks, ctx.gridSize, testBridgeProfiles, 'test.ashfox');
  const owned = index.owned(item.name);
  assert.equal(index.reserveEstimate(item, ctx.file, owned), WORLD_BRIDGE_MAX_STAMPS);
  const plans = owned.map((b) => ({ ...b, at: deck.at, direction: [1, 0] as const, auto: false }));
  index.reserveAligned(item, ctx.file, plans);
  index.reserveAligned(item, ctx.file, plans);
  const extra = { ...plans[0]!, auto: true, name: 'extra' };
  assert.throws(() => index.reserveAligned(item, ctx.file, [...plans, extra]), rejected);
  const inherited = indexRoadBridges(
    { ...ctx.source, bridges: [deck] },
    ctx.gridSize,
    testBridgeProfiles,
    'test.ashfox',
  ).owned(item.name);
  assert.throws(
    () => index.reserveEstimate({ ...item, name: 'other' }, ctx.file, inherited),
    rejected,
  );
  // A second road's generated crossing cannot consume a fully reserved network.
  ctx.water.riverMask[32 * 65 + 32] = 1;
  const second = { ...item, name: 'other' };
  const pts2d = [
    [-24, 0],
    [24, 0],
  ] as const;
  const entry = {
    item: second,
    theme: undefined,
    waypoints: pts2d,
    pts2d,
    blocked: () => false,
    repelled: () => false,
  };
  const grading = {
    ...ctx,
    bridges: index,
    get tightBuildings(): Uint8Array {
      throw new Error('alignment started');
    },
  };
  assert.throws(() => gradeSingleRoutedEntry(grading, entry, [], new Map()), rejected);
  const coarse = indexRoadBridges(
    { ...inputDecks, terrain: { ...inputDecks.terrain, size: 2048, chunkSize: 128 } },
    1025,
    testBridgeProfiles,
    'test.ashfox',
  );
  coarse.reserveAligned(item, ctx.file, [...plans, extra]);
};
export const verifyRoadGuards = (context: Context) => {
  verifySpans(context());
  verifyFerrySamples(context());
  verifyCosts(context());
  verifyReplacement(context());
  verifyBudget(context());
  verifyFerries(context());
  verifyOwner(context);
  verifyReach(context());
  assert.ok(measureSparse(256) <= 2 * measureSparse(128));
};
