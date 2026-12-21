import assert from 'node:assert/strict';
import { registerTest } from '../support/pending';
import * as G from '../../src/compiler/world/pcg/graph';
import * as M from '../../src/compiler/world/pcg/macro';
import { evaluateErosionTile as evEro } from '../../src/compiler/world/pcg/erosion';
import { evaluateWaterTile as evWat } from '../../src/compiler/world/pcg/water';
import * as C from '../../src/compiler/world/pcg/climate';

const CFG = { seed: 4242, cellSize: 2, tileCells: 8, halo: 1, seaLevel: 0 };
const F: readonly M.PcgFeatureSpec[] = [
  { kind: 'ravine', cx: -32, cz: -24, radius: 18, relief: 16 },
  { kind: 'tributary', cx: 8, cz: -28, radius: 22, relief: 12 },
  { kind: 'basin', cx: -28, cz: 24, radius: 20, relief: 18 },
  { kind: 'delta', cx: 28, cz: 28, radius: 24, relief: 10 },
  { kind: 'stratified_cliff', cx: -4, cz: 0, radius: 22, relief: 30, strataStep: 4 },
  { kind: 'sea_cliff', cx: 36, cz: -8, radius: 22, relief: 26 },
];
const mk = (e: number): M.PcgMacroSpec => ({
  ...{ seed: 4242, cellSize: 2, seaLevel: 0, baseElevation: 4, noiseAmp: 2.5, coarseStep: 8 },
  ...{ extentMinX: -e, extentMinZ: -e, extentMaxX: e, extentMaxZ: e, features: F },
});
const ev = (sp: M.PcgMacroSpec, s: M.PcgMacroSummary, tx: number, tz: number) => {
  const m = M.evaluateMacroTile(sp, { tx, tz }, CFG);
  const [mD, sD] = [G.fieldDigestHex(m.heights), G.fieldDigestHex(s.spillLevel)];
  const e = evEro(m, s, CFG);
  const w = evWat(e, s, CFG, 2.5);
  assert.ok(G.fieldDigestHex(m.heights) === mD && G.fieldDigestHex(s.spillLevel) === sD);
  return { m, e, w, c: C.evaluateClimateTile(e, w, s, CFG) };
};
const nd = (id: string, inputs: string[], supportRadius: number) => ({
  ...{ id, unit: 'm' as const, inputs, supportRadius, digest: id },
});
const [eq, Q] = [(a: number, b: number, t: number) => Math.abs(a - b) <= t, G.PCG_QUANT];
const seam = (a: ReturnType<typeof ev>, b: ReturnType<typeof ev>, dx: number) => {
  for (let k = 0; k < 9; k++) {
    const [i, j] = dx ? [k * 9 + 8, k * 9] : [72 + k, k];
    assert.ok(eq(a.e.heights[i]!, b.e.heights[j]!, Q.height));
    assert.ok(eq(a.w.waterLevel[i]!, b.w.waterLevel[j]!, Q.water));
    assert.ok(eq(a.w.flowX[i]!, b.w.flowX[j]!, Q.flow) && eq(a.w.flowZ[i]!, b.w.flowZ[j]!, Q.flow));
    for (let u = 0; u < 3; u++)
      assert.ok(eq(a.e.normals[i * 3 + u]!, b.e.normals[j * 3 + u]!, Q.normal));
  }
};
const run = async (): Promise<void> => {
  assert.equal(G.createPcgDag(CFG.seed, 2).order.length, 5);
  assert.throws(() => G.buildPcgGraph([nd('a', ['b'], 0), nd('b', ['a'], 0)], 1), /cycle/);
  assert.throws(() => G.buildPcgGraph([nd('a', [], 1), nd('b', ['a'], 1)], 1), /support/);
  const [sp, sum] = [mk(64), M.buildMacroSummary(mk(64))];
  const [spBig, sumBig] = [mk(256), M.buildMacroSummary(mk(256))];
  const cs = [-2, -1, 0, 1, 2].flatMap((x) => [-2, -1, 0, 1, 2].map((z) => [x, z] as const));
  const fAt = (x: number, z: number) => M.sampleMacroSummaryBilinear(sum, x, z).flux;
  const fwd = new Map(cs.map(([x, z]) => [`${x},${z}`, ev(sp, sum, x, z)]));
  const par = await Promise.all(
    [...cs].reverse().map(async ([x, z]) => [x, z, ev(sp, sum, x, z)] as const),
  );
  const sig = (t: ReturnType<typeof ev>) => `${t.e.digest}|${t.w.digest}|${t.c.digest}`;
  for (const [x, z, t] of par) assert.equal(sig(t), sig(fwd.get(`${x},${z}`)!));
  assert.equal(ev(sp, sum, -2, -2).e.digest, fwd.get('-2,-2')!.e.digest);
  for (const x of [-1, 0])
    for (const z of [-1, 0])
      (seam(fwd.get(`${x},${z}`)!, fwd.get(`${x + 1},${z}`)!, 1),
        seam(fwd.get(`${x},${z}`)!, fwd.get(`${x},${z + 1}`)!, 0));
  const st = { lo: 1, hi: 0, ret: 0, dep: 0, lk: 0, rv: 0, dp: 0, wE: 0, sE: 0, sk: 0, up: 0 };
  for (const [x, z] of cs) {
    const { e, w, c } = fwd.get(`${x},${z}`)!;
    assert.ok(e.stats.maxReadRadius <= 1 && !w.stats.maxReadRadius && !c.stats.maxReadRadius);
    st.wE = Math.max(st.wE, e.massBalance.waterError);
    st.sE = Math.max(st.sE, e.massBalance.sedimentError);
    for (let i = 0; i < e.heights.length; i++) {
      st.lo = Math.min(st.lo, e.strataResistance[i]!);
      st.hi = Math.max(st.hi, e.strataResistance[i]!);
      st.ret = Math.max(st.ret, e.coastalRetreat[i]!);
      st.dep = Math.max(st.dep, e.deltaDeposit[i]!);
      st.lk = Math.max(st.lk, w.lakeMask[i]!);
      st.rv = Math.max(st.rv, w.riverMask[i]!);
      st.dp = Math.max(st.dp, 1 - e.normals[i * 3 + 1]!);
      st.sk += w.hasDownhillExit[i] ? 0 : 1;
      const ws = c.biomeWeights.subarray(i * 6, i * 6 + 6).reduce((p, q) => p + q, 0);
      assert.ok(Math.abs(ws - 1) <= 1e-3);
      if (w.riverMask[i]! > 0 && w.flowMag[i]! > 0.05) {
        const gx = x * 8 + (i % 9) + Math.sign(w.flowX[i]!);
        const gz = z * 8 + ((i / 9) | 0) + Math.sign(w.flowZ[i]!);
        const nt = fwd.get(`${Math.floor(gx / 8)},${Math.floor(gz / 8)}`);
        const ni = (gz - Math.floor(gz / 8) * 8) * 9 + (gx - Math.floor(gx / 8) * 8);
        if (nt && nt.w.waterLevel[ni]! > w.waterLevel[i]! + 0.5) st.up++;
      }
    }
  }
  assert.ok(fAt(28, 44) > fAt(28, 28) && st.lo < 0.45 && st.hi > 0.85 && st.ret > 0);
  assert.ok(st.dep > 0 && st.lk === 1 && st.rv > 0.5 && st.dp > 0.15);
  assert.ok(st.wE <= 1e-9 && st.sE <= 1e-9 && !st.sk && !st.up);
  const [b, r] = [ev(spBig, sumBig, 0, 0), fwd.get('0,0')!];
  const stat = (t: ReturnType<typeof ev>) => `${t.m.stats.sampleCount}|${t.e.stats.scratchBytes}`;
  assert.equal(stat(b), stat(r));
  assert.equal(b.e.stats.stencilReads, r.e.stats.stencilReads);
  console.log('pcg fields tests ok');
};
registerTest(run());
