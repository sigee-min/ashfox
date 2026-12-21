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
  assert.deepEqual(dOf(base), dOf(W.evaluatePcgRegion(plan, [...cs].reverse())));
  const par = await Promise.all([...cs].reverse().map(async (c) => W.evaluatePcgTile(plan, c)));
  for (const t of par) assert.equal(t.outputDigest, byK.get(kOf(t.coord))!.outputDigest);
  const iso = W.evaluatePcgTile(plan, { tx: -2, tz: -2 }).outputDigest;
  assert.equal(iso, byK.get('-2,-2')!.outputDigest);
  for (const x of [-2, -1, 0])
    for (const z of [-2, -1, 0]) {
      const a = byK.get(`${x},${z}`)!;
      const [e, s] = [byK.get(`${x + 1},${z}`)!, byK.get(`${x},${z + 1}`)!];
      assert.equal(a.seams.east.digest, e.seams.west.digest);
      assert.equal(a.seams.south.digest, s.seams.north.digest);
      assert.deepEqual(pS(a.portals, 'east'), pS(e.portals, 'west'));
      assert.deepEqual(pS(a.portals, 'south'), pS(s.portals, 'north'));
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
  const cache0: W.PcgRegionCache = new Map(byK);
  const lotP = W.createPcgRegionPlan(mk(-14));
  const incL = W.updatePcgRegionCache(plan, lotP, cache0, cs);
  assert.ok(incL.rebuiltKeys.length > 0 && incL.rebuiltKeys.length < cs.length);
  assert.ok(incL.reusedKeys.includes('1,1'));
  assert.deepEqual(dOf(incL.tiles), dOf(W.evaluatePcgRegion(lotP, cs)));
  const cf = { kind: 'stratified_cliff' as const, cx: -24, cz: -40, radius: 14, relief: 26 };
  const upP = W.createPcgRegionPlan(mk(-16, [cf]));
  const incU = W.updatePcgRegionCache(plan, upP, cache0, cs);
  assert.ok(incU.closure.dirtyCoarseCells > 0 && incU.closure.downstreamCoarseCells > 0);
  assert.deepEqual(dOf(incU.tiles), dOf(W.evaluatePcgRegion(upP, cs)));
  const hFile = readFileSync(resolve('docs/showcase/assets/worlds/fantasy_harbor.ashfox'), 'utf8');
  const h = W.planWorldRegion(parseWorldSource(hFile, 'fantasy_harbor.ashfox'));
  const hC = [0, -1].map((v) => ({ tx: v, tz: v }));
  assert.ok(W.evaluatePcgRegion(h, hC).every((t) => t.heightField.heights.every(Number.isFinite)));
  for (const km of [4096, 16384]) {
    const spK = W.createPcgRegionPlan({ ...mk(-16), macroSpec: mkM(km / 2, km / 64) });
    const tK = W.evaluatePcgTile(spK, { tx: -10, tz: 12 });
    assert.ok(spK.macroSummary.sampleCount <= 4225 && tK.stats.residentBytes < 65536);
  }
  console.log('pcg region tests ok');
};
registerTest(run());
