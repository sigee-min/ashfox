import assert from 'node:assert/strict';
import * as P from '../../../../packages/library/sdk/spec/pcgPlacement.ts';
import { pcgSha256Hex } from '../../../../packages/library/sdk/spec/pcgTile.ts';
import * as W from '../../src/exports/world';

const src = (line: number) => ({ file: 'r', line, column: 1 });
const CFG = { seed: 707, cellSize: 2, tileCells: 8, halo: 1, seaLevel: 0 };
const [S, pt] = [16, (x: number, z: number) => [x, z] as const];
const F: readonly W.PcgFeatureSpec[] = [
  { kind: 'delta', cx: -20, cz: -12, radius: 24, relief: 18 },
  { kind: 'ravine', cx: 8, cz: 0, radius: 18, relief: 14 },
  { kind: 'basin', cx: 28, cz: 20, radius: 16, relief: 12 },
];
const mkM = (e: number, cs: number, ex: readonly W.PcgFeatureSpec[] = []): W.PcgMacroSpec => ({
  ...{ seed: 707, cellSize: 2, seaLevel: 0, baseElevation: 6, noiseAmp: 1.5, coarseStep: cs },
  ...{ extentMinX: -e, extentMinZ: -e, extentMaxX: e, extentMaxZ: e, features: [...F, ...ex] },
});
const mkSum = (bumpIdx = -1): W.PcgMacroSummary => {
  const [el, sp] = [new Float32Array(16).fill(8), new Float32Array(16)];
  for (let i = 0; i < 16; i++) sp[i] = 10 - (i & 3) - (i >> 2);
  if (bumpIdx >= 0) sp[bumpIdx]! += 5;
  const g = { minX: -32, minZ: -32, step: 16, width: 4, height: 4, sampleCount: 16 };
  const a = { elevation: el, spillLevel: sp, flux: new Float32Array(16).fill(1) };
  const b = { outletIdx: new Int32Array(16).fill(-1), divideMask: new Uint8Array(16) };
  return { digest: `sum_${bumpIdx}`, ...g, ...a, ...b, horizonMaxSlope: new Float32Array(16) };
};
const rA = { archetypeId: 'hut', roles: ['house'], footprintRange: [2, 12, 2, 12] as const };
const rB: W.SkirtKind[] = ['none', 'plinth', 'retaining', 'pilings', 'keel'];
const rule: W.ArchetypeRule = { ...rA, maxSlope: 1.5, allowedSkirts: rB, priority: 1 };
const sp: W.SpeciesRule[] = [
  { speciesId: 'oak', layer: 1, minVergeDist: 1, spacing: 3.5, canopyRadius: 2, source: src(9) },
];
const rtA = { id: 'rd', priority: 5, width: 3, maxCut: 24, maxFill: 24, allowBridge: true };
const rt: W.RouteIntent = { ...rtA, waypoints: [pt(-24, -4), pt(0, 0), pt(24, 4)], source: src(1) };
const cvA = { id: 'c0', ownerCell: pt(0, 0), radius: 3, height: 4, waterLevel: -4 };
const cvB = { entrance: [0, 4, 2] as const, exit: [14, 4, 2] as const, lighting: 'torch' };
const cv: W.PcgCaveRegion = {
  ...cvA,
  ...cvB,
  chambers: 1,
  branches: 0,
  minX: -3,
  maxX: 17,
  minZ: -1,
  maxZ: 5,
};
const lA = { role: 'house', priority: 10, footprint: pt(6, 6), facingDeg: 0, setback: 1 };
const lB = {
  padFalloff: 2,
  maxSlope: 1.5,
  access: 'any' as const,
  maxRoadDist: S,
  maxWaterDist: S,
};
const lC = { elevationPolicy: 'dry' as const, archetypeHint: 'hut', source: src(2) };
const lot = (id: string, x: number, z: number): W.ParcelIntent => ({
  id,
  position: pt(x, z),
  ...lA,
  ...lB,
  ...lC,
});
const mk = (x: number, ex: readonly W.PcgFeatureSpec[] = [], bumpIdx = -1): W.PcgRegionSpec => ({
  ...{ worldId: 'r', macroSpec: mkM(64, 8, ex), macroSummary: mkSum(bumpIdx), tileConfig: CFG },
  ...{ routes: [rt], caves: [cv], parcels: [lot('lot_a', x, -12), lot('lot_far', -24, 24)] },
  ...{ species: sp, archetypes: [rule] },
});
const kOf = (c: W.PcgFieldTileCoord) => `${c.tx},${c.tz}`;
const pS = (p: readonly W.PcgNavPortal[], s: W.PcgSeamSide) =>
  p.filter((q) => q.side === s).map((q) => ({ ...q, side: '' }));
const wDig = (t: number) =>
  pcgSha256Hex(new TextEncoder().encode(JSON.stringify({ riverFluxThreshold: String(t) })));
const NIL_HAB = {
  ...{ dominantBiome: 0, meanTemp: 0, meanMoisture: 0, meanSoil: 0, meanSun: 0 },
  ...{ meanTreeShade: 0, vegetationCount: 0, speciesCounts: {}, clusteringR: 1 },
};
const evalTile = (plan: W.PcgRegionPlan, c: W.PcgFieldTileCoord, th = 4.5): W.PcgRegionTile => {
  const [tv, n] = [plan.tileConfig.tileCells + 1, (plan.tileConfig.tileCells + 1) ** 2];
  const [h, zf, zu] = [new Float32Array(n), new Float32Array(n), new Uint8Array(n)];
  for (let z = 0; z < tv; z++)
    for (let x = 0; x < tv; x++) h[z * tv + x] = (c.tx * 8 + x) * 0.25 + (c.tz * 8 + z) * 0.125;
  const { portals, seams } = W.buildNavPortalsAndSeams(c, plan.tileConfig, h, zf, zu, []);
  const oneRing = W.computeOneRingSupportDigests(
    plan,
    W.collectOneRingIds(plan.spatialPartition, c),
  );
  const idxs = plan.spatialPartition.macroFeatureBuckets.get(kOf(c)) ?? [];
  const mi = pcgSha256Hex(
    new TextEncoder().encode(JSON.stringify(idxs.map((i) => plan.inputDigests.features[i] ?? ''))),
  );
  const [cfgD, sumD, ecoD, wd] = [
    plan.inputDigests.config,
    plan.inputDigests.macroSummary,
    plan.inputDigests.species,
    wDig(th),
  ];
  const combined = W.combineSupportDigest(c, cfgD, 'pad', sumD, oneRing, ecoD, wd);
  const supportDigest: W.PcgSupportDigest = {
    ...{ config: cfgD, macroPad: 'pad', macroInputs: mi, summary: sumD, ...oneRing },
    ...{ ecology: ecoD, water: wd, combined },
  };
  return {
    ...{ coord: c, tileSize: plan.tileSize, tileVerts: tv, supportDigest },
    ...{ boundsMin: [c.tx * S, 0, c.tz * S], boundsMax: [(c.tx + 1) * S, 10, (c.tz + 1) * S] },
    ...{
      heightField: { heights: h, normals: new Float32Array(n * 3), sedimentDelta: zf },
      parcelField: { heights: h },
    },
    ...{
      occupancyField: { flags: zu, cavePortalMask: zu, ownerX: c.tx, ownerZ: c.tz },
      treeShade: zf,
    },
    water: {
      waterLevel: zf,
      waterDepth: zf,
      flowMag: zf,
      riverMask: zf,
      lakeMask: zu,
      oceanMask: zu,
    },
    climate: { moisture: zf, sunExposure: zf, biomeWeights: new Float32Array(n * 6) },
    ...{ placements: [], placementRefs: [], skirts: [], candidates: [], caves: [], portals, seams },
    ...{ habitat: NIL_HAB, outputDigest: `${kOf(c)}:${combined}:${mi}` },
  };
};

const plan = W.createPcgRegionPlan(mk(-16));
for (const r of [0, 2, -1]) {
  assert.throws(() => W.createPcgRegionPlan(mk(-16), { supportRadius: r }), /unsupported/);
  assert.throws(
    () => W.updatePcgRegionCache(plan, plan, new Map(), [], evalTile, { supportRadius: r }),
    /unsupported/,
  );
}
const cs = [-2, -1, 0, 1].flatMap((tx) => [-2, -1, 0, 1].map((tz) => ({ tx, tz })));
const byK = new Map(cs.map((c) => [kOf(c), evalTile(plan, c)]));
const k = (x: number, z: number) => byK.get(`${x},${z}`)!;
for (const x of [-2, -1, 0])
  for (const z of [-2, -1, 0]) {
    assert.equal(k(x, z).seams.east.digest, k(x + 1, z).seams.west.digest);
    assert.equal(k(x, z).seams.south.digest, k(x, z + 1).seams.north.digest);
    assert.deepEqual(pS(k(x, z).portals, 'east'), pS(k(x + 1, z).portals, 'west'));
    assert.deepEqual(pS(k(x, z).portals, 'south'), pS(k(x, z + 1).portals, 'north'));
  }

// Half-open ownership and cross-cell placementRefs across tile boundary x=0.
const spanParcel: W.ResolvedParcel = {
  id: 'hall_seam',
  role: 'house',
  priority: 10,
  position: [-1, 0, 8],
  footprint: [6, 6],
  facingDeg: 0,
  setback: 1,
  padFalloff: 2,
  padElevation: 0,
  entryWorld: [-1, 0, 8],
  entryDryMargin: 1,
  roadDist: 1,
  roadStation: null,
  waterDist: 10,
  waterDepth: 0,
  waterLevel: -1,
  slope: 0,
  isMacro: false,
  ownerCell: [-1, 0],
  archetypeHint: 'hut',
  source: src(2),
};
const emptyFnd: W.FoundationPlan = { skirts: [], bridgeSkirts: [], candidates: [] };
const oNeg = W.emitTileOwnership({ tx: -1, tz: 0 }, S, 707, [spanParcel], [], [], emptyFnd);
const oPos = W.emitTileOwnership({ tx: 0, tz: 0 }, S, 707, [spanParcel], [], [], emptyFnd);
assert.equal(oNeg.placements.length, 1);
assert.equal(oPos.placements.length, 0);
assert.deepEqual(oPos.placementRefs, [{ id: 'hall_seam', ownerCell: [-1, 0] }]);
P.readPcgPlacement(oNeg.placements[0]!, [-1, 0], S, 'neg');
P.readPcgPlacementRef(oPos.placementRefs[0]!, [0, 0], 'pos');
assert.deepEqual(W.ownerCell(-0.001, 0, S), [-1, 0]);
assert.equal(W.tileContains({ tx: 0, tz: 0, tileSize: S }, 0, 0), true);

// Incremental dirty-closure invalidation & cache compatibility checks.
const cache0 = new Map(byK);
const lotP = W.createPcgRegionPlan(mk(-14));
const incL = W.updatePcgRegionCache(plan, lotP, cache0, cs, evalTile);
assert.ok(incL.rebuiltKeys.length < cs.length && incL.reusedKeys.includes('1,1'));
assert.deepEqual(incL.closure.dirtyKeys, incL.rebuiltKeys);

const upP = W.createPcgRegionPlan(mk(-16, [], 5));
const incU = W.updatePcgRegionCache(plan, upP, cache0, cs, evalTile);
assert.ok(incU.closure.dirtyCoarseCells > 0 && incU.closure.downstreamCoarseCells > 0);
assert.ok(incU.rebuiltKeys.length > 0);

const archP = W.createPcgRegionPlan({ ...mk(-16), archetypes: [{ ...rule, priority: 2 }] });
const incA = W.updatePcgRegionCache(plan, archP, cache0, cs, evalTile);
assert.ok(incA.rebuiltKeys.length > 0 && incA.reusedKeys.length > 0);
assert.ok(incA.reusedKeys.every((key) => incA.cache.get(key) === cache0.get(key)));
assert.ok(incA.rebuiltKeys.every((key) => incA.closure.reasons[key]?.includes('archetype')));

const hit = W.updatePcgRegionCache(plan, plan, cache0, cs, evalTile, { riverFluxThreshold: 4.5 });
assert.deepEqual([hit.rebuiltKeys.length, hit.reusedKeys.length], [0, 16]);
const miss = W.updatePcgRegionCache(plan, plan, cache0, cs, (p, c) => evalTile(p, c, 99), {
  riverFluxThreshold: 99,
});
assert.deepEqual([miss.rebuiltKeys.length, miss.reusedKeys.length], [16, 0]);
assert.ok(miss.rebuiltKeys.every((key) => miss.closure.reasons[key]?.includes('water')));

for (const th of [NaN, Infinity, -Infinity]) {
  let calls = 0;
  assert.throws(
    () =>
      W.updatePcgRegionCache(plan, plan, cache0, cs, (p, c) => (calls++, evalTile(p, c)), {
        riverFluxThreshold: th,
      }),
    /riverFluxThreshold/,
  );
  assert.equal(calls, 0);
}

const cold0 = byK.get('0,0')!;
const c0 = { tx: 0, tz: 0 };
for (const [why, specA] of [
  ['route', { ...mk(-16), routes: [] }],
  ['cave', { ...mk(-16), caves: [] }],
] as const) {
  const pA = W.createPcgRegionPlan(specA);
  const r = W.updatePcgRegionCache(pA, plan, new Map([['0,0', evalTile(pA, c0)]]), [c0], evalTile);
  assert.deepEqual([r.rebuiltKeys, r.reusedKeys], [['0,0'], []]);
  assert.ok(r.closure.reasons['0,0']?.includes(why));
}
for (const [f, why] of [
  ['config', 'config'],
  ['macroInputs', 'macro_upstream'],
  ['macroPad', 'macro_upstream'],
  ['combined', 'config'],
] as const) {
  const r = W.updatePcgRegionCache(
    plan,
    plan,
    new Map([['0,0', { ...cold0, supportDigest: { ...cold0.supportDigest, [f]: '' } }]]),
    [c0],
    evalTile,
  );
  assert.deepEqual([r.rebuiltKeys, r.reusedKeys, r.closure.reasons['0,0']], [['0,0'], [], [why]]);
}
console.log('pcg region tests ok');
