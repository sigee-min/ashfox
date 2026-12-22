import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as P from '../../../../packages/library/sdk/spec/pcgPlacement.ts';
import { parseWorldSource } from '../../src/project/world';
import { registerTest } from '../support/pending';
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
const rA = { archetypeId: 'hut', roles: ['house'], footprintRange: [2, 12, 2, 12] as const };
const rB: W.SkirtKind[] = ['none', 'plinth', 'retaining', 'pilings', 'keel'];
const rule: W.ArchetypeRule = { ...rA, maxSlope: 1.5, allowedSkirts: rB, priority: 1 };
const sp0 = { speciesId: 'oak', layer: 1, minVergeDist: 1, spacing: 3.5, canopyRadius: 2 };
const sp: W.SpeciesRule[] = [{ ...sp0, source: src(9) }];
const rtA = { id: 'rd', priority: 5, width: 3, maxCut: 24, maxFill: 24, allowBridge: true };
const rt: W.RouteIntent = { ...rtA, waypoints: [pt(-24, -4), pt(0, 0), pt(24, 4)], source: src(1) };
const cvA = { id: 'c0', ownerCell: pt(0, 0), radius: 3, height: 4, waterLevel: -4 };
const cvB = { entrance: [0, 4, 2] as const, exit: [14, 4, 2] as const, lighting: 'torch' };
const cvC = { chambers: 1, branches: 0, minX: -3, maxX: 17, minZ: -1, maxZ: 5 };
const cv: W.PcgCaveRegion = { ...cvA, ...cvB, ...cvC };
const lA = { role: 'house', priority: 10, footprint: pt(6, 6), facingDeg: 0, setback: 1 };
const lB = { padFalloff: 2, maxSlope: 1.5, access: 'any' as const, maxRoadDist: S };
const lC = { maxWaterDist: S, elevationPolicy: 'dry' as const, archetypeHint: 'hut' };
const lot = (id: string, x: number, z: number): W.ParcelIntent =>
  Object.assign({ id, position: pt(x, z), source: src(2) }, lA, lB, lC);
const mk = (x: number, ex: readonly W.PcgFeatureSpec[] = []): W.PcgRegionSpec => {
  const a = { worldId: 'r', macroSpec: mkM(64, 8, ex), tileConfig: CFG, routes: [rt], caves: [cv] };
  const b = { parcels: [lot('lot_a', x, -12), lot('lot_far', -24, 24)], species: sp };
  return { ...a, ...b, archetypes: [rule] };
};
const kOf = (c: W.PcgFieldTileCoord) => `${c.tx},${c.tz}`;
const dOf = (ts: readonly W.PcgRegionTile[]) => ts.map((t) => t.outputDigest);
const pS = (p: readonly W.PcgNavPortal[], s: W.PcgSeamSide) =>
  p.filter((q) => q.side === s).map((q) => ({ ...q, side: '' }));
const run = async (): Promise<void> => {
  const plan = W.createPcgRegionPlan(mk(-16));
  const bad = (r: number) => () => W.evaluatePcgTile(plan, { tx: 0, tz: 0 }, { supportRadius: r });
  for (const r of [0, 2, -1]) assert.throws(bad(r), /unsupported/);
  const cs = [-2, -1, 0, 1].flatMap((tx) => [-2, -1, 0, 1].map((tz) => ({ tx, tz })));
  const reads: W.PcgReadEvent[] = [];
  const base = W.evaluatePcgRegion(plan, cs, { onRead: (ev) => reads.push(ev) });
  assert.ok(reads.length > 0 && reads.every((ev) => ev.radius <= 1));
  const byK = new Map(base.map((t) => [kOf(t.coord), t]));
  for (const r of [0, 2, -1]) {
    assert.throws(() => W.evaluatePcgRegion(plan, [], { supportRadius: r }), /unsupported/);
    assert.throws(
      () => W.updatePcgRegionCache(plan, plan, byK, cs, { supportRadius: r }),
      /unsupported/,
    );
  }
  assert.deepEqual(dOf(base), dOf(W.evaluatePcgRegion(plan, [...cs].reverse())));
  const par = await Promise.all([...cs].reverse().map(async (c) => W.evaluatePcgTile(plan, c)));
  for (const t of par) assert.equal(t.outputDigest, byK.get(kOf(t.coord))!.outputDigest);
  assert.equal(W.evaluatePcgTile(plan, cs[0]!).outputDigest, byK.get('-2,-2')!.outputDigest);
  const k = (x: number, z: number) => byK.get(`${x},${z}`)!;
  for (const x of [-2, -1, 0])
    for (const z of [-2, -1, 0]) {
      assert.equal(k(x, z).seams.east.digest, k(x + 1, z).seams.west.digest);
      assert.equal(k(x, z).seams.south.digest, k(x, z + 1).seams.north.digest);
      assert.deepEqual(pS(k(x, z).portals, 'east'), pS(k(x + 1, z).portals, 'west'));
      assert.deepEqual(pS(k(x, z).portals, 'south'), pS(k(x, z + 1).portals, 'north'));
    }
  const own: string[] = [];
  for (const t of base) {
    const [hf, gf, pf] = [t.heightField.heights, t.gradeField.heights, t.parcelField.heights];
    assert.ok(hf !== gf && gf !== pf);
    for (const p of t.placements)
      (P.readPcgPlacement(p, [t.coord.tx, t.coord.tz], S, p.id), own.push(p.id));
    for (const r of t.placementRefs) P.readPcgPlacementRef(r, [t.coord.tx, t.coord.tz], r.id);
  }
  assert.ok(new Set(own).size === own.length && own.includes('lot_a') && own.includes('lot_far'));
  const d = (p: W.PcgRegionPlan) => dOf(W.evaluatePcgRegion(p, cs));
  const [lotP, cache0] = [W.createPcgRegionPlan(mk(-14)), new Map(byK)];
  const incL = W.updatePcgRegionCache(plan, lotP, cache0, cs);
  assert.ok(incL.rebuiltKeys.length < cs.length && incL.reusedKeys.includes('1,1'));
  assert.deepEqual([incL.closure.dirtyKeys, dOf(incL.tiles)], [incL.rebuiltKeys, d(lotP)]);
  const cf = { kind: 'stratified_cliff' as const, cx: -24, cz: -40, radius: 14, relief: 26 };
  const upP = W.createPcgRegionPlan(mk(-16, [cf]));
  const incU = W.updatePcgRegionCache(plan, upP, cache0, cs);
  assert.ok(incU.closure.dirtyCoarseCells > 0 && incU.closure.downstreamCoarseCells > 0);
  assert.deepEqual(dOf(incU.tiles), d(upP));
  const eqTile = (a: readonly W.PcgRegionTile[], b: readonly W.PcgRegionTile[]) => {
    assert.deepEqual(dOf(a), dOf(b));
    a.forEach((t, i) => {
      assert.deepEqual(t.supportDigest, b[i]!.supportDigest);
      assert.deepEqual(t.water, b[i]!.water);
    });
  };
  const archP = W.createPcgRegionPlan({ ...mk(-16), archetypes: [{ ...rule, priority: 2 }] });
  const incA = W.updatePcgRegionCache(plan, archP, cache0, cs);
  assert.deepEqual([incA.rebuiltKeys.length, incA.reusedKeys.length], [11, 5]);
  assert.ok(incA.reusedKeys.every((key) => incA.cache.get(key) === cache0.get(key)));
  assert.ok(incA.rebuiltKeys.every((key) => incA.closure.reasons[key]?.includes('archetype')));
  eqTile(incA.tiles, W.evaluatePcgRegion(archP, cs));
  const tReads: W.PcgReadEvent[] = [];
  const dHit = W.updatePcgRegionCache(plan, plan, cache0, cs, {
    riverFluxThreshold: 4.5,
    onRead: (ev) => tReads.push(ev),
  });
  assert.deepEqual([dHit.rebuiltKeys.length, dHit.reusedKeys.length, tReads.length], [0, 16, 0]);
  assert.ok(dHit.reusedKeys.every((key) => dHit.cache.get(key) === cache0.get(key)));
  const dRev = W.updatePcgRegionCache(plan, plan, dHit.cache, cs, {
    onRead: (ev) => tReads.push(ev),
  });
  assert.deepEqual([dRev.rebuiltKeys.length, dRev.reusedKeys.length, tReads.length], [0, 16, 0]);
  assert.ok(dRev.reusedKeys.every((key) => dRev.cache.get(key) === dHit.cache.get(key)));
  const wCold = (t: number) => W.evaluatePcgRegion(plan, cs, { riverFluxThreshold: t });
  const [cLo, cHi] = [wCold(1), wCold(1000000)];
  let wCache: W.PcgRegionCache = new Map();
  for (const [th, exp] of [
    [1, cLo],
    [1000000, cHi],
    [1, cLo],
  ] as const) {
    const prev = wCache.size;
    const res = W.updatePcgRegionCache(plan, plan, wCache, cs, { riverFluxThreshold: th });
    assert.deepEqual([res.rebuiltKeys.length, res.reusedKeys.length, res.cache.size], [16, 0, 16]);
    const want = prev ? 'water' : 'uncached';
    assert.ok(res.rebuiltKeys.every((key) => res.closure.reasons[key]?.includes(want)));
    eqTile(res.tiles, exp);
    wCache = res.cache;
  }
  const hiMap = new Map(cHi.map((t) => [kOf(t.coord), t]));
  const ks = cHi.map((t) => kOf(t.coord));
  const mix = new Map(ks.slice(0, 8).map((key, i) => [key, (i < 4 ? hiMap : wCache).get(key)!]));
  const mReads: W.PcgReadEvent[] = [];
  const wm = W.updatePcgRegionCache(plan, plan, mix, cs, {
    riverFluxThreshold: 1000000,
    onRead: (ev) => mReads.push(ev),
  });
  assert.deepEqual([wm.reusedKeys, wm.rebuiltKeys.length, wm.cache.size], [ks.slice(0, 4), 12, 16]);
  assert.ok(ks.slice(4, 8).every((key) => wm.closure.reasons[key]?.includes('water')));
  assert.ok(ks.slice(8).every((key) => wm.closure.reasons[key]?.includes('uncached')));
  assert.ok(wm.reusedKeys.every((key) => wm.cache.get(key) === hiMap.get(key)));
  assert.ok(mReads.every((ev) => !wm.reusedKeys.includes(kOf(ev)) && ev.radius <= 1));
  eqTile(wm.tiles, cHi);
  const c0 = { tx: 0, tz: 0 };
  const e0 = W.evaluateErosionTile(
    W.evaluateMacroTile(plan.macroSpec, c0, CFG, 1),
    plan.macroSummary,
    CFG,
  );
  const badC = [new Map<string, W.PcgRegionTile>(), cache0, mix];
  for (const th of [NaN, Infinity, -Infinity]) {
    let n = 0;
    const o = { riverFluxThreshold: th, onRead: () => (n += 1) };
    assert.throws(() => W.evaluatePcgTile(plan, c0, o), /riverFluxThreshold/);
    for (const q of [cs, []])
      assert.throws(() => W.evaluatePcgRegion(plan, q, o), /riverFluxThreshold/);
    for (const c of badC) {
      const snap = [...c.entries()];
      for (const q of [cs, []])
        assert.throws(() => W.updatePcgRegionCache(plan, plan, c, q, o), /riverFluxThreshold/);
      assert.ok(c.size === snap.length && snap.every(([k, v]) => c.get(k) === v));
    }
    assert.throws(() => W.evaluateWaterTile(e0, plan.macroSummary, CFG, th), /riverFluxThreshold/);
    assert.equal(n, 0);
  }
  const cold0 = byK.get('0,0')!;
  for (const [why, specA] of [
    ['route', { ...mk(-16), routes: [] }],
    ['cave', { ...mk(-16), caves: [] }],
  ] as const) {
    const pA = W.createPcgRegionPlan(specA);
    const cA = new Map([['0,0', W.evaluatePcgTile(pA, c0)]]);
    for (const prev of [plan, pA]) {
      const r = W.updatePcgRegionCache(prev, plan, cA, [c0]);
      assert.deepEqual([r.rebuiltKeys, r.reusedKeys], [['0,0'], []]);
      assert.ok(r.closure.reasons['0,0']?.includes(why));
      assert.equal(r.tiles[0]!.outputDigest, cold0.outputDigest);
      assert.equal(r.tiles[0]!.supportDigest.combined, cold0.supportDigest.combined);
    }
  }
  const hF = 'docs/showcase/assets/worlds/fantasy_harbor.ashfox';
  const h = W.planWorldRegion(parseWorldSource(readFileSync(resolve(hF), 'utf8'), hF));
  const hC = [0, -1].map((v) => ({ tx: v, tz: v }));
  assert.ok(W.evaluatePcgRegion(h, hC).every((t) => t.heightField.heights.every(Number.isFinite)));
  const spK = (km: number, ex: readonly W.PcgFeatureSpec[] = []) =>
    W.createPcgRegionPlan({ ...mk(-16), macroSpec: mkM(km / 2, km / 64, ex) });
  const [q4, s4, s16] = [{ tx: -10, tz: 12 }, spK(4096), spK(16384)];
  const [t4, b16] = [W.evaluatePcgTile(s4, q4), W.evaluatePcgTile(s16, q4).stats.residentBytes];
  assert.ok(Math.max(t4.stats.residentBytes, b16) < 65536 && s16.macroSummary.sampleCount <= 4225);
  const sF = spK(4096, [{ ...F[0]!, cx: -160, cz: 224, radius: 20 }]);
  const iF = W.updatePcgRegionCache(s4, sF, new Map([['-10,12', t4]]), [q4]);
  assert.ok(s4.macroSummary.digest === sF.macroSummary.digest && s4.digest !== sF.digest);
  assert.deepEqual(dOf(iF.tiles), dOf(W.evaluatePcgRegion(sF, [q4])));
  const cA = new Map([['0,0', cold0]]);
  const pEq = (t: W.PcgRegionTile, c: W.PcgRegionTile) =>
    assert.deepEqual(
      [t.tileVerts, t.heightField.heights, t.seams, t.supportDigest, t.outputDigest],
      [c.tileVerts, c.heightField.heights, c.seams, c.supportDigest, c.outputDigest],
    );
  const pBas = W.createPcgRegionPlan(
    mk(-16, [{ kind: 'basin', cx: 4, cz: 4, radius: 2, relief: 5 }]),
  );
  const pRes = W.createPcgRegionPlan({
    ...mk(-16),
    tileConfig: { ...CFG, tileCells: 16, cellSize: 1 },
  });
  const pSeed = W.createPcgRegionPlan({ ...mk(-16), tileConfig: { ...CFG, seed: 999 } });
  assert.equal(plan.macroSummary.digest, pBas.macroSummary.digest);
  for (const [p, why] of [
    [pRes, 'config'],
    [pSeed, 'config'],
    [pBas, 'macro_upstream'],
  ] as const) {
    const r = W.updatePcgRegionCache(p, p, cA, [c0]);
    assert.deepEqual([r.rebuiltKeys, r.reusedKeys, r.closure.reasons['0,0']], [['0,0'], [], [why]]);
    pEq(r.tiles[0]!, W.evaluatePcgTile(p, c0));
  }
  const [c1, bReads] = [{ tx: 1, tz: 1 }, [] as W.PcgReadEvent[]];
  const bas1 = W.evaluatePcgTile(pBas, c1);
  const mixB = new Map([
    ['0,0', cold0],
    ['1,1', bas1],
  ]);
  const mx = W.updatePcgRegionCache(pBas, pBas, mixB, [c1, c0], { onRead: (e) => bReads.push(e) });
  assert.deepEqual(
    [mx.rebuiltKeys, mx.reusedKeys, mx.closure.reasons['0,0']],
    [['0,0'], ['1,1'], ['macro_upstream']],
  );
  assert.ok(mx.cache.get('1,1') === bas1 && bReads.every((e) => kOf(e) === '0,0' && e.radius <= 1));
  const [ab, coldBas] = [
    W.updatePcgRegionCache(plan, pBas, cache0, [...cs].reverse()),
    W.evaluatePcgRegion(pBas, cs),
  ];
  assert.deepEqual([ab.rebuiltKeys, ab.reusedKeys.length], [['-1,-1', '0,-1', '-1,0', '0,0'], 12]);
  assert.ok(ab.reusedKeys.every((key) => ab.cache.get(key) === cache0.get(key)));
  assert.ok(ab.rebuiltKeys.every((key) => ab.closure.reasons[key]?.includes('macro_upstream')));
  ab.tiles.forEach((t, i) => pEq(t, coldBas[i]!));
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
    );
    assert.deepEqual([r.rebuiltKeys, r.reusedKeys, r.closure.reasons['0,0']], [['0,0'], [], [why]]);
    pEq(r.tiles[0]!, cold0);
  }
  console.log('pcg region tests ok');
};
registerTest(run());
