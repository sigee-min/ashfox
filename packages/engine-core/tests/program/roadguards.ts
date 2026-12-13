import assert from 'node:assert/strict';
import { createRoadRouter, type RoadRouteOptions } from '../../src/compiler/world/astar';
import { computeAStarEdgeCost } from '../../src/compiler/world/astarCost';
import { isPointOnBridgeDeck } from '../../src/compiler/world/bridgeDeck';
import { toDeckFootprints } from '../../src/compiler/world/bridgeAlign';
import { compileRoadNetwork, routeBlocker } from '../../src/compiler/world/layout';
import { indexBridgeReach, indexRoadBridges } from '../../src/compiler/world/roadBridges';
import type { RoadCompileCtx } from '../../src/compiler/world/roadGradePass';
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
  const shared = { ...fine, bridges: indexRoadBridges(overlap) };
  for (const owner of [ferry, second]) {
    const guarded = routeBlocker(shared, owner, [[28, 0]]);
    const free = routeBlocker(shared, owner, [[0, 0]]);
    assert.ok(guarded(center));
    assert.ok(!free(center));
    assert.ok(guarded(center));
  }
};

const verifyOwner = (context: Context) => {
  const { source } = context();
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
      const ctx = { ...context(), source: input, bridges: indexRoadBridges(input) };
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
export const verifyRoadGuards = (context: Context) => {
  verifyFerries(context());
  verifyOwner(context);
  verifyReach(context());
  assert.ok(measureSparse(256) <= 2 * measureSparse(128));
};
