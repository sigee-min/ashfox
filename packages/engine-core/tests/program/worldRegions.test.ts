import assert from 'node:assert/strict';
import * as R from '../../src/compiler/world/regions';

const r0: R.RegionRevision = { number: 0, edits: [] };
type Args = [string, number, number, number, number, ...R.RegionLandform[]];
const mk = ([id, bm, s, sea, rel, ...landforms]: Args): R.RegionTerrainSpec => ({
  ...{ id, blockMeters: bm, widthMeters: s, depthMeters: s, seaLevelMeters: sea },
  ...{ baseElevationMeters: 10, reliefMeters: rel, maxBuildSlopeTicks: 2, landforms },
});
const lf = (kind: 'basin' | 'ridge', r: number, d: number, wet = true): R.RegionLandform => ({
  ...{ kind, xMeters: 0, zMeters: 0, radiusMeters: r, deltaMeters: d, retainWater: wet },
});
const bs = mk(['b', 1, 512, -20, 12, lf('basin', 140, 16)]);
const rg = mk(['r', 1, 256, -20, 10, lf('ridge', 64, 12)]);
const hf = mk(['h', 0.5, 128, -20, 10, lf('basin', 40, 12)]);
const eq = (a: R.RegionTile, b: R.RegionTile) => {
  assert.equal(a.footprint.digest, b.footprint.digest);
  assert.deepEqual(a.edgeExits, b.edgeExits);
  assert.deepEqual([a.heights, a.waterLevelTicks, a.flow], [b.heights, b.waterLevelTicks, b.flow]);
  assert.deepEqual([a.waterDistance, a.slope], [b.waterDistance, b.slope]);
};
[0, -1, 3, 7, 128, Number.NaN].forEach((b) => assert.throws(() => R.checkedTileBlocks(b)));
assert.deepEqual(R.tileOfBlock(-65, -1, 64), { tx: -2, tz: -1 });
assert.throws(() => R.region(17, mk(['f', 1, 128, -20, 0]), { tx: 10, tz: 0 }, r0));
assert.ok(Number.isSafeInteger(R.packCellKey(-1234, 5678)));
const d0 = R.region(17, bs, { tx: -1, tz: -1 }, r0).footprint.digest;
assert.equal(d0, R.region(17, bs, { tx: -1, tz: -1 }, { number: 9, edits: [] }).footprint.digest);
const check = (seed: number, spec: R.RegionTerrainSpec, rev: R.RegionRevision, band = 16) => {
  const n = R.normalizeTerrain(spec);
  const T = n.tileBlocks;
  const W = (n.maxTx - n.minTx) * T;
  const D = (n.maxTz - n.minTz) * T;
  const rng = { minTx: n.minTx, minTz: n.minTz, maxTx: n.maxTx, maxTz: n.maxTz };
  const c = new AbortController();
  const opts = { signal: c.signal, shoreBandBlocks: band };
  const it = R.iterateRegionRange(seed, spec, rng, rev, opts);
  assert.ok(!it.next().done && (c.abort(new Error('stop')), true));
  assert.throws(() => it.next(), /stop/);
  const un = [...R.iterateRegionRange(seed, spec, rng, rev, { shoreBandBlocks: band })];
  const one = (t: R.SignedTile) => R.region(seed, spec, t, rev, undefined, band);
  const rv = [...un].reverse().map((t) => one(t.tile));
  const [S, N] = [new Uint16Array(W * D), new Uint16Array(W * D)];
  const [H, K, L] = [new Int32Array(W * D), new Uint8Array(W * D), new Int32Array(W * D)];
  const lks = new Map<string, R.LakeSummary>();
  un.forEach((t, i) => {
    eq(one(t.tile), t);
    eq(rv[un.length - 1 - i]!, t);
    t.lakeOwners.forEach((l) => assert.deepEqual(l, lks.get(l.id) ?? (lks.set(l.id, l), l)));
    for (let j = 0; j < T * T; j += 1) {
      const g = (t.minZ + ((j / T) | 0) - n.minTz * T) * W + t.minX + (j % T) - n.minTx * T;
      [H[g], K[g], L[g]] = [t.heights[j]!, t.waterKind[j]!, t.waterLevelTicks[j]!];
      [S[g], N[g]] = [t.slope[j]!, t.waterDistance[j]!];
    }
  });
  const ds = [1, -1, W, -W];
  const inside = (g: number, d: number) =>
    d === 1 || d === -1 ? (g % W) + d >= 0 && (g % W) + d < W : g + d >= 0 && g + d < W * D;
  const far = Uint16Array.from(K, (k) => (k ? 0 : R.NO_WATER_IN_BAND));
  for (let n = 1; n <= band; n += 1)
    for (let g = 0; g < W * D; g += 1)
      if (far[g]! > n && ds.some((d) => inside(g, d) && far[g + d] === n - 1)) far[g] = n;
  assert.deepEqual(N, far);
  for (let g = 0; g < W * D; g += 1)
    if (ds.every((d) => inside(g, d)))
      assert.equal(S[g], Math.max(...ds.map((d) => Math.abs(H[g]! - H[g + d]!))));
  for (let g = 0; g < W * D; g += 1) {
    if (!K[g]) continue;
    for (const d of ds) if (inside(g, d)) assert.ok(K[g + d]! > 0 || H[g + d]! >= L[g]!);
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
[17, 3, 99, 17, 3, 17].forEach((s, i) => check(s, cs[i]!, r0, [16, 4, 0, 16, 1, 16][i]!));
for (const e of [
  { id: 'ch', x: -208, z: 32, radiusBlocks: 32, deltaTicks: 30 },
  { id: 'lo', x: 112, z: 0, radiusBlocks: 32, deltaTicks: -30 },
]) {
  const rev = { number: 1, edits: [e] };
  const [a, b] = [check(17, bs, r0), check(17, bs, rev)];
  const inv = R.invalidateRegionDependents(17, bs, r0, rev, 16);
  const ds = new Set(inv.dirty.map((t) => `${t.tx},${t.tz}`));
  assert.ok(ds.size > 0 && ds.size < a.length);
  a.forEach((t, i) => {
    const k = `${t.tile.tx},${t.tile.tz}`;
    assert.equal(t.footprint.digest !== b[i]!.footprint.digest, ds.has(k));
    assert.ok(
      ds.has(k) || t.heights.every((v, j) => v === b[i]!.heights[j] && t.flow[j] === b[i]!.flow[j]),
    );
    assert.ok(ds.has(k) || t.waterDistance.every((v, j) => v === b[i]!.waterDistance[j]));
  });
}
const central = (tiles: R.RegionTile[], kind: R.WaterKind, over: number) =>
  tiles.flatMap((t) =>
    [...t.waterLevelTicks].filter(
      (v, j) =>
        v > over && t.waterKind[j] === kind && Math.hypot(t.minX + (j % 64), t.minZ + j / 64) < 64,
    ),
  ).length;
const basins = (id: string, size: number, sea: number, rel: number, r: number, d: number) =>
  [true, false].map((wet) => check(17, mk([id, 1, size, sea, rel, lf('basin', r, d, wet)]), r0));
for (const [[wet, dry], sea, flooded] of [
  [basins('b', 512, -20, 12, 140, 16), -40, false] as const,
  [basins('c', 256, 6, 4, 60, 12), 12, true] as const,
]) {
  assert.ok(central(wet!, R.WATER_LAKE, sea) && !central(dry!, R.WATER_LAKE, sea));
  assert.ok(central(dry!, R.WATER_STREAM, sea));
  assert.equal(central(dry!, R.WATER_LAKE, sea - 1) > 0, flooded);
  assert.notEqual(wet![0]!.footprint.digest, dry![0]!.footprint.digest);
}
const [o1, o2] = basins('o', 256, 8, 6, 70, 12); // Open to the sea: wet and dry are one.
o1!.forEach((tile, i) => assert.deepEqual(tile.waterKind, o2![i]!.waterKind));
const [m1, m2] = [1, 0.5].map((bm) =>
  R.buildCatchmentSummary(17, R.normalizeTerrain(mk(['m', bm, 256, -20, 12])), []),
);
assert.equal(m1!.rawTicks.length, m2!.rawTicks.length);
m1!.rawTicks.forEach((v, i) => assert.ok(Math.abs(v * 0.5 - m2!.rawTicks[i]! * 0.25) <= 0.5));
