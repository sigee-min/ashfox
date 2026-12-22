import assert from 'node:assert/strict';
import * as R from '../../src/compiler/world/regions';

const r0: R.RegionRevision = { number: 0, edits: [] };
type Args = [string, number, number, number, number, ...R.RegionLandform[]];
const mk = ([id, bm, s, sea, rel, ...landforms]: Args): R.RegionTerrainSpec => ({
  ...{ id, blockMeters: bm, widthMeters: s, depthMeters: s, seaLevelMeters: sea },
  ...{ baseElevationMeters: 10, reliefMeters: rel, maxBuildSlopeTicks: 2, landforms },
});
const lf = (kind: 'basin' | 'ridge', r: number, d: number): R.RegionLandform => ({
  ...{ kind, xMeters: 0, zMeters: 0, radiusMeters: r, deltaMeters: d },
});
const bs = mk(['b', 1, 512, -20, 12, lf('basin', 140, 16)]);
const rg = mk(['r', 1, 256, -20, 10, lf('ridge', 64, 12)]);
const hf = mk(['h', 0.5, 128, -20, 10, lf('basin', 40, 12)]);
const eq = (a: R.RegionTile, b: R.RegionTile) => {
  assert.equal(a.footprint.digest, b.footprint.digest);
  assert.deepEqual(a.edgeExits, b.edgeExits);
  assert.deepEqual([a.heights, a.waterLevelTicks, a.flow], [b.heights, b.waterLevelTicks, b.flow]);
};
[0, -1, 3, 7, 128, Number.NaN].forEach((b) => assert.throws(() => R.checkedTileBlocks(b)));
assert.deepEqual(R.tileOfBlock(-65, -1, 64), { tx: -2, tz: -1 });
assert.throws(() => R.region(17, mk(['f', 1, 128, -20, 0]), { tx: 10, tz: 0 }, r0));
assert.ok(Number.isSafeInteger(R.packCellKey(-1234, 5678)));
const d0 = R.region(17, bs, { tx: -1, tz: -1 }, r0).footprint.digest;
assert.equal(d0, R.region(17, bs, { tx: -1, tz: -1 }, { number: 9, edits: [] }).footprint.digest);
const check = (seed: number, spec: R.RegionTerrainSpec, rev: R.RegionRevision) => {
  const n = R.normalizeTerrain(spec);
  const T = n.tileBlocks;
  const W = (n.maxTx - n.minTx) * T;
  const D = (n.maxTz - n.minTz) * T;
  const rng = { minTx: n.minTx, minTz: n.minTz, maxTx: n.maxTx, maxTz: n.maxTz };
  const c = new AbortController();
  const it = R.iterateRegionRange(seed, spec, rng, rev, { signal: c.signal });
  assert.ok(!it.next().done && (c.abort(new Error('stop')), true));
  assert.throws(() => it.next(), /stop/);
  const un = [...R.iterateRegionRange(seed, spec, rng, rev)];
  const rv = [...un].reverse().map((t) => R.region(seed, spec, t.tile, rev));
  const [H, K, L] = [new Int32Array(W * D), new Uint8Array(W * D), new Int32Array(W * D)];
  const lks = new Map<string, R.LakeSummary>();
  un.forEach((t, i) => {
    eq(R.region(seed, spec, t.tile, rev), t);
    eq(rv[un.length - 1 - i]!, t);
    t.lakeOwners.forEach((l) => assert.deepEqual(l, lks.get(l.id) ?? (lks.set(l.id, l), l)));
    for (let j = 0; j < T * T; j += 1) {
      const g = (t.minZ + ((j / T) | 0) - n.minTz * T) * W + t.minX + (j % T) - n.minTx * T;
      [H[g], K[g], L[g]] = [t.heights[j]!, t.waterKind[j]!, t.waterLevelTicks[j]!];
    }
  });
  const ds = [1, -1, W, -W];
  for (let g = 0; g < W * D; g += 1) {
    if (!K[g]) continue;
    const x = g % W;
    for (const d of ds)
      if (!((d === 1 && x === W - 1) || (d === -1 && !x) || g + d < 0 || g + d >= W * D))
        assert.ok(K[g + d]! > 0 || H[g + d]! >= L[g]!);
    if (K[g] !== R.WATER_STREAM) continue;
    const [seen, st] = [new Set([g]), [g]];
    let ok = false;
    while (st.length && !ok) {
      const cur = st.pop()!;
      const [cx, cz] = [cur % W, (cur / W) | 0];
      if (!cx || !cz || cx === W - 1 || cz === D - 1 || K[cur]! >= R.WATER_LAKE) ok = true;
      else
        for (const d of ds)
          if (K[cur + d] && L[cur + d]! <= L[cur]! && !seen.has(cur + d))
            seen.add(cur + d) && st.push(cur + d);
    }
    assert.ok(ok);
  }
  return un;
};
const se = mk(['s', 1, 256, 8, 12]);
const fl = mk(['f', 1, 128, -20, 0]);
const cs = [bs, bs, rg, se, fl, hf];
[17, 3, 99, 17, 3, 17].forEach((s, i) => check(s, cs[i]!, r0));
for (const e of [
  { id: 'ch', x: -208, z: 32, radiusBlocks: 32, deltaTicks: 30 },
  { id: 'lo', x: 112, z: 0, radiusBlocks: 32, deltaTicks: -30 },
]) {
  const rev = { number: 1, edits: [e] };
  const [a, b] = [check(17, bs, r0), check(17, bs, rev)];
  const inv = R.invalidateRegionDependents(17, bs, r0, rev);
  const ds = new Set(inv.dirty.map((t) => `${t.tx},${t.tz}`));
  assert.ok(ds.size > 0 && ds.size < a.length);
  a.forEach((t, i) => {
    const k = `${t.tile.tx},${t.tile.tz}`;
    assert.equal(t.footprint.digest !== b[i]!.footprint.digest, ds.has(k));
    assert.ok(
      ds.has(k) || t.heights.every((v, j) => v === b[i]!.heights[j] && t.flow[j] === b[i]!.flow[j]),
    );
  });
}
const [m1, m2] = [1, 0.5].map((bm) =>
  R.buildCatchmentSummary(17, R.normalizeTerrain(mk(['m', bm, 256, -20, 12])), []),
);
assert.equal(m1!.rawTicks.length, m2!.rawTicks.length);
m1!.rawTicks.forEach((v, i) => assert.ok(Math.abs(v * 0.5 - m2!.rawTicks[i]! * 0.25) <= 0.5));
