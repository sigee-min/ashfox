import { testThemes } from '../support/look';
import { testStructureCatalog } from '../support/look';
import { testGrowth, testKits } from '../support/fixtures';
import { planVillageLayout } from '../../src/compiler/world/village/plan';
import { LocalSites } from '../../src/compiler/world/village/localSites';
import {
  planningContext,
  SettlementKeepouts,
} from '../../src/compiler/world/village/planningContext';
import { ClearanceIndex } from '../../src/compiler/world/village/siteClearance';
import assert from 'node:assert/strict';
import type { VillageTerrainEnv, Xz } from '../../src/compiler/world/village/contract';
import { openGroundPoints } from '../../src/compiler/world/village/groundSearch';
import {
  settleOnLot,
  placeRequestedBuildings,
} from '../../src/compiler/world/village/planRequests';
import { createStreetProbe } from '../../src/compiler/world/village/plazaGrade';
import { planFarmPlots } from '../../src/compiler/world/dressing/farmland';
import { placementWorldPoint, placementsOverlap } from '../../src/compiler/world/footprint';
import {
  clampPadYToStreetAndNeighbors,
  isPadLevelWithNeighbors,
  siteBoxAt,
  siteRejection,
  PriorPlacements,
  type SitePlanCtx,
  type BuildingRequest,
} from '../../src/compiler/world/village/siteCheck';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_SETTLEMENT_RADIUS_MAX } from '../../src/project/world/limits';
import { testWorldStructures } from '../support/world';

const otherVillage = (at: Xz, radius: number) => {
  const keepouts = new SettlementKeepouts();
  keepouts.add('other', at, radius);
  return keepouts;
};
const file = 'ground.ashfox';
const world = (radius: number, x: number) => `ashfox 1
world probe {
  import "../hut.ashfox" as hut;
  terrain { size = 64u; }
  settlement hamlet {
    at = (${x}, 0);
    radius = ${radius}u;
    buildings { use home : hut { facing = east; } }
  }
}`;

assert.throws(
  () => parseWorldSource(world(WORLD_SETTLEMENT_RADIUS_MAX + 1, 0), file),
  (error: unknown) =>
    error instanceof WorldInputError &&
    error.detail.code === 'world.syntax' &&
    error.detail.expected === `settlement radius <= ${WORLD_SETTLEMENT_RADIUS_MAX}` &&
    error.diagnostics[0]?.location?.line === 7,
);

// The bounded row merge preserves the previous stable sort, including exact score ties.
const at: Xz = [25.4, -2.2];
const plaza: Xz = [22, 2];
const reference: Xz[] = [];
for (let z = -22; z <= 18; z += 1) {
  for (let x = 5; x <= 32; x += 1) reference.push([x, z]);
}
const score = ([x, z]: Xz) => Math.hypot(x - plaza[0], z - plaza[1]);
reference.sort((a, b) => score(a) - score(b));
assert.deepEqual([...openGroundPoints(at, 20.5, plaza, 64)], reference);

const flatContext = (radius: number, x: number) => {
  const source = parseWorldSource(world(radius, x), file);
  const spec = { ...source.settlements[0]!, theme: testThemes.rural };
  const size = source.terrain.size;
  const gridSize = size + 1;
  const count = gridSize ** 2;
  const heights = new Float32Array(count).fill(20);
  const env: VillageTerrainEnv = {
    growth: testGrowth,
    kits: testKits,
    chunkSize: 32,
    size,
    gridSize,
    cellSize: 1,
    seaLevel: 0,
    heights,
    baseHeights: heights,
    riverMask: new Float32Array(count),
    waterLevel: new Float32Array(count),
    roadMask: new Float32Array(count),
    roadSurface: new Uint8Array(count),
    lockedPads: new Uint8Array(count),
  };
  const center: Xz = [x, 0];
  const ctx: SitePlanCtx = {
    spec,
    env,
    theme: testThemes.rural,
    plazaCenter: center,
    plazaRadius: 5,
    plazaElevation: 20,
    zoning: {
      env,
      center,
      plazaRadius: 5,
      plazaElevation: 20,
      radius,
      tier: 'hamlet',
      plan: 'crossroads',
      theme: testThemes.rural,
      waterEdges: [],
    },
    gradeAt: () => 20,
    nearestStreet: createStreetProbe({ nodes: [], edges: [] }, center, 20),
    edges: [],
    local: new LocalSites(),
    prior: new PriorPlacements(),
    world: { keepouts: new SettlementKeepouts(), corridors: new ClearanceIndex() },
    anchors: [],
  };
  return { ctx, source };
};
const planOnFlatGround = (radius: number, x: number) => {
  const { ctx, source } = flatContext(radius, x);
  const catalog = testWorldStructures(source, { hut: [4, 5, 2] }, { hut: 'dwelling' });
  assert.equal(
    placeRequestedBuildings(ctx, catalog, file, 'last', () => {}),
    null,
  );
  assert.equal(ctx.local.parcels[0]?.streetId, 'green');
  return ctx.local.entries[0]?.placement.position;
};

// With neither plaza nor frontage sites, the largest allowed radius still picks the same
// nearest valid open-ground site as a bounded request, on either side of the terrain.
for (const x of [-27, 27]) {
  const nearest = [x - Math.sign(x) * 8, 20, 0];
  assert.deepEqual(planOnFlatGround(20, x), nearest);
  assert.deepEqual(planOnFlatGround(WORLD_SETTLEMENT_RADIUS_MAX, x), nearest);
}

for (const facingDeg of [0, 45, 90, 180, 270]) {
  const box = { position: [0, 0, 0] as const, footprint: [8, 8] as const, facingDeg };
  for (const [x, z, radius, hit] of [
    [31.9, 0, 28, true],
    [32, 0, 28, false],
    [33, 0, 28, false],
    [0, 0, 1, true],
    [7, 8, 5, false],
    [7, 7.9, 5, true],
  ] as const) {
    const [wx, , wz] = placementWorldPoint(box, [x, 0, z]);
    assert.equal(
      otherVillage([wx, wz], radius).hits(box, 'hamlet'),
      hit,
      JSON.stringify({ x, z, facingDeg }),
    );
  }
}

{
  const { ctx } = flatContext(26, 0);
  const prior = new PriorPlacements();
  const indexed = { ...ctx, prior };
  const seed = planFarmPlots(ctx, false);
  assert.ok(seed.length);
  const first = seed[0]!;
  const box = {
    position: [first.center[0], 0, first.center[1]] as const,
    footprint: first.size,
    facingDeg: first.facingDeg,
  };
  for (const sign of [-1, 1]) {
    const plotsAt = (gap: number) => {
      const [x, , z] = placementWorldPoint(box, [sign * (first.size[0] / 2 + gap), 0, 0]);
      return planFarmPlots(
        { ...ctx, world: { ...ctx.world, keepouts: otherVillage([x, z], 2) } },
        false,
      );
    };
    assert.deepEqual(plotsAt(2)[0], first);
    assert.notDeepEqual(plotsAt(1.9)[0], first);
  }
  let reads = 0;
  const hut = {
    settlement: 'other',
    structure: 'hut',
    alias: 'first',
    position: [18, 20, 0],
    footprint: [8, 2],
    facingDeg: 90,
    padElevation: 20,
    maxClearanceDelta: 0,
    building: testStructureCatalog.building(['hall']),
  } as const;
  const site = siteBoxAt(ctx.env, 14, 0, 0, { footprint: [4, 4] });
  assert.equal(siteRejection(indexed, site), null);
  for (const n of [128, 256]) {
    for (let i = 0; i < n; i++)
      prior.add({
        ...hut,
        get position() {
          reads++;
          return [100 + i, 20, 0] as const;
        },
      });
    reads = 0;
    assert.deepEqual(planFarmPlots(indexed, false), seed);
    ctx.env.riverMask.fill(1);
    assert.deepEqual(planFarmPlots(indexed, false), []);
    assert.equal(siteRejection(indexed, site), 'terrain');
    ctx.env.riverMask.fill(0);
    assert.equal(reads, 0);
  }
  prior.add(hut);
  assert.equal(siteRejection(indexed, site), 'building');
  prior.add({ ...hut, alias: 'second', position: [13, 20, 0] });
  prior.add({ ...hut, alias: 'third', position: [14, 20, 0] });
  const visited: string[] = [];
  assert.ok(
    prior.some(site, (p) => {
      visited.push(p.alias);
      return placementsOverlap(site, p);
    }),
  );
  assert.deepEqual(visited, ['first', 'second']);

  const wide = { ...site, position: [16, 0, 8], footprint: [12, 4] } as const;
  const bins = new PriorPlacements();
  const candidates = (
    [
      [16, 13],
      [20, 8],
      [12, 8],
    ] as const
  ).map(([x, z]) => ({
    ...hut,
    position: [x, 20, z] as const,
    footprint: [2, 2] as const,
  }));
  for (const candidate of candidates) bins.add(candidate);
  const exhaustive: number[] = [];
  const expected = candidates.some((p) => {
    exhaustive.push(p.position[0]);
    return placementsOverlap(wide, p);
  });
  const actual: number[] = [];
  assert.equal(
    bins.some(wide, (p) => {
      actual.push(p.position[0]);
      return placementsOverlap(wide, p);
    }),
    expected,
  );
  assert.deepEqual(exhaustive, [16, 20]);
  assert.deepEqual(actual, exhaustive);
}

// The stored entrance and the pad query share the offset in the snapped building frame.
for (const facing of [90, 270]) {
  for (const offset of [undefined, 0, 2]) {
    const { ctx } = flatContext(30, 0);
    const req: BuildingRequest = {
      structure: 'hut',
      alias: 'door',
      footprint: [8, 4],
      span: ctx.spec.span,
      structureRef: {
        id: 'hut',
        size: [8, 4, 4],
        ...(offset === undefined
          ? {}
          : { doorThresholds: [{ wall: 'south', localBlock: [3 + offset, 0, 3] }] as const }),
      },
    } as const;
    const site = siteBoxAt(ctx.env, 14, 0, facing, req);
    const sign = facing === 90 ? 1 : -1;
    const expected = [14 + 3 * sign, offset ? -sign * offset : 0];
    const probes: Xz[] = [];
    const entry = settleOnLot(
      {
        ...ctx,
        nearestStreet: (at) => {
          probes.push(at);
          return { dist: 0, elev: at[1] === 0 ? 20 : 30 };
        },
      },
      req,
      site,
      { id: 'lane', rank: 'avenue' },
    );
    assert.deepEqual(entry.placement.doorThreshold, expected);
    assert.deepEqual(probes.at(-1), expected);
    assert.equal(entry.placement.padElevation, offset ? 28 : 20);
  }
}

// The index must discard distant geometry before reading exact positions or segment endpoints.
{
  const { ctx } = flatContext(30, 0);
  const corridors = new ClearanceIndex();
  const indexed = { ...ctx, world: { ...ctx.world, corridors } };
  const site = siteBoxAt(ctx.env, 14, 0, 90, { footprint: [8, 4] });
  const probe = () => [
    siteRejection(indexed, site),
    clampPadYToStreetAndNeighbors(indexed, site, 20),
    isPadLevelWithNeighbors(indexed, site, 20),
  ];
  const reference = probe();
  let reads = 0;
  const add = (x: number, padElevation: number, alias: string) => {
    ctx.local.addEntry({
      doorThreshold: [x, 0],
      span: ctx.spec.span,
      placement: {
        settlement: 'hamlet',
        structure: 'hut',
        alias,
        footprint: [4, 2],
        facingDeg: 0,
        padElevation,
        maxClearanceDelta: 0,
        get position() {
          reads++;
          return [x, padElevation, 0] as const;
        },
      },
    });
  };
  for (const n of [64, 128]) {
    for (let i = 0; i < n; i++) {
      add(28.01 + i, 50, 'far' + n + '_' + i);
      corridors.add({
        get a() {
          reads++;
          return [-1000, 100 + i] as const;
        },
        b: [1000, 100 + i],
        halfClear: 6,
        owners: [],
      });
    }
    reads = 0;
    assert.deepEqual(probe(), reference);
    assert.equal(reads, 0);
  }
  add(28, 50, 'limit');
  reads = 0;
  assert.deepEqual(probe(), reference);
  assert.equal(reads, 0);
  add(27.99, 50, 'high');
  assert.deepEqual(probe(), [null, 41, false]);
  add(0.01, 10, 'low');
  assert.equal(clampPadYToStreetAndNeighbors(indexed, site, 20), 19);
  ctx.local.sortEntries(new Map([['high', 1]]));
  assert.equal(clampPadYToStreetAndNeighbors(indexed, site, 20), 41);
  // A segment just touches the padded corner between the former sample stations.
  corridors.add({ a: [14, 8], b: [22, 0], halfClear: 1, owners: [] });
  assert.equal(siteRejection(indexed, site), 'road_corridor');
  add(14, 20, 'blocking');
  assert.equal(siteRejection(indexed, site), 'building');
}

// Repeated plans only look up incident paths. Through anchors have two directions but no ownership.
for (const count of [32, 64]) {
  const { source, ctx } = flatContext(30, 0);
  let reads = 0;
  const settlements = Array.from({ length: count }, (_, i) => ({
    ...ctx.spec,
    name: 's' + i,
    get at() {
      reads++;
      return [i * 20, 0] as const;
    },
  }));
  const empty = { ...source, settlements };
  for (const spec of settlements)
    assert.deepEqual(planningContext(empty).incoming(spec.name, spec.at), []);
  assert.equal(reads, 2 * count);
  const anchor = (i: number) => ({ kind: 'anchor', name: 's' + i }) as const;
  const road = {
    name: 'main',
    from: anchor(0),
    to: anchor(2),
    get through() {
      reads++;
      return [anchor(1)];
    },
    width: 4,
    surface: 'cobble',
    maxSlope: 0.2,
    span: ctx.spec.span,
  } as const;
  const trail = {
    ...road,
    name: 'trail',
    kind: 'trail',
    from: anchor(1),
    through: [],
    to: { kind: 'point', at: [20, 20] },
  } as const;
  const unit = {
    ...empty,
    roads: [road],
    routes: [{ ...trail, name: 'boat', kind: 'ferry' }, trail],
  } as const;
  reads = 0;
  const shared = planningContext(unit);
  const main = (x: number) => ({ roadName: 'main', dir: [x, 0], width: 4 });
  for (let i = 0; i < count; i++) {
    const context = planningContext(unit);
    assert.equal(context, shared);
    assert.deepEqual(context.incoming('s0', [0, 0]), [main(1)]);
    assert.deepEqual(context.incoming('s2', [40, 0]), [main(-1)]);
    assert.deepEqual(context.incoming('s1', [20, 0]), [
      main(-1),
      main(1),
      { roadName: 'trail', dir: [0, 1], width: 4 },
    ]);
  }
  assert.equal(reads, count + 1);
  const box = siteBoxAt(ctx.env, 0, 0, 0, { footprint: [2, 2] });
  assert.equal(shared.corridors.hits(box, 0, 's0'), false);
  assert.equal(shared.corridors.hits(box, 0, 's1'), true);
  assert.equal(shared.corridors.hits(box), true);
}

// Compare complete plans across cold and shared contexts, with and without remote geometry.
{
  const { ctx, source } = flatContext(26, 0);
  const catalog = testWorldStructures(source, { hut: [4, 5, 2] }, { hut: 'dwelling' });
  const plan = (unit: typeof source) =>
    planVillageLayout(
      unit,
      ctx.spec,
      { ...ctx.env, propDensity: 0 },
      catalog,
      file,
      new PriorPlacements(),
    );
  const expected = plan(source);
  assert.equal(expected.entries.length, 6);
  const remote = { ...ctx.spec, name: 'distant', at: [200, 200] as const, buildings: [] };
  const unit = {
    ...source,
    settlements: [remote, ctx.spec],
    roads: [
      {
        name: 'distant_road',
        from: { kind: 'anchor', name: remote.name },
        to: { kind: 'point', at: [-200, 200] },
        through: [],
        width: 4,
        surface: 'cobble',
        maxSlope: 0.2,
        span: ctx.spec.span,
      },
    ],
  } as const;
  assert.deepEqual(plan(unit), expected);
  assert.deepEqual(plan(unit), expected);
}
