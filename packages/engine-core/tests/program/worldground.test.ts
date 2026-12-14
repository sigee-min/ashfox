import assert from 'node:assert/strict';
import type { VillageTerrainEnv, Xz } from '../../src/compiler/world/village/contract';
import { openGroundPoints } from '../../src/compiler/world/village/groundSearch';
import { placeRequestedBuildings } from '../../src/compiler/world/village/planRequests';
import { createStreetProbe } from '../../src/compiler/world/village/plazaGrade';
import { planFarmPlots } from '../../src/compiler/world/village/farmland';
import { placementWorldPoint, placementsOverlap } from '../../src/compiler/world/footprint';
import {
  hitsKeepout,
  siteRejection,
  planCorridors,
  PriorPlacements,
  type SitePlanCtx,
} from '../../src/compiler/world/village/siteCheck';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_SETTLEMENT_RADIUS_MAX } from '../../src/project/world/limits';
import { testWorldStructures } from '../support/world';

const file = 'ground.ashfox';
const world = (radius: number, x: number) => `ashfox 1
world probe {
  import "../hut.ashfox" as hut;
  terrain { size = 64u; }
  settlement hamlet {
    at = (${x}, 0);
    radius = ${radius}u;
    buildings { hut as home { facing = east; } }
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
  const spec = source.settlements[0]!;
  const size = source.terrain.size;
  const gridSize = size + 1;
  const count = gridSize ** 2;
  const heights = new Float32Array(count).fill(20);
  const env: VillageTerrainEnv = {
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
    regime: 'rural',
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
      regime: 'rural',
      waterEdges: [],
    },
    gradeAt: () => 20,
    nearestStreet: createStreetProbe({ nodes: [], edges: [] }, center, 20),
    edges: [],
    entries: [],
    parcels: [],
    prior: new PriorPlacements(),
    keepouts: [],
    corridors: planCorridors([]),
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
  assert.equal(ctx.parcels[0]?.streetId, 'green');
  return ctx.entries[0]?.placement.position;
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
      hitsKeepout(box, [{ at: [wx, wz], radius }]),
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
      return planFarmPlots({ ...ctx, keepouts: [{ at: [x, z], radius: 2 }] }, false);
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
    role: 'hall',
  } as const;
  const site = { position: [14, 0, 0], footprint: [4, 4], facingDeg: 0 } as const;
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
