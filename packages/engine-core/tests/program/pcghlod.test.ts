import assert from 'node:assert/strict';
import { projectLodReferenceDistance } from '../../../../packages/library/sdk/spec/look';
import * as W from '../../src/exports/world';

const f =
  (bump = 0): W.PcgFieldSampler =>
  (x, z) => {
    const r = Math.exp(-((x + 32) ** 2 + (z + 12) ** 2) / 5e3) * (36 + bump);
    const h = Math.sin(x * 0.015) * 14 + Math.cos(z * 0.013) * 12 + r + (x < -128 ? -4 : 6);
    const w = h < 0 ? 1 : 0;
    return {
      height: h,
      waterLevel: 0,
      slope: Math.min(1, Math.abs(Math.cos(x * 0.015)) * 0.4 + r * 0.015),
      curvature: r > 8 ? 0.65 : -0.25,
      moisture: h < 8 ? 0.85 : 0.35,
      flow: 0.3,
      exposure: 0.6,
      sediment: w ? 0.7 : 0.2,
      materialId: w ? 1 : h > 22 ? 3 : 2,
      roughness: w ? 0.45 : 0.82,
      albedo: w ? [0.28, 0.26, 0.2] : h > 22 ? [0.48, 0.47, 0.46] : [0.22, 0.36, 0.16],
    };
  };
const lvs: W.PcgTileCoord[] = '-2,-2 -1,-2 -2,-1 -1,-1 0,-1 1,-1 -1,0 0,0 1,0 3,0 4,0 -5,3 6,-5'
  .split(' ')
  .map((p) => ({ level: 64, tx: Number(p.split(',')[0]), tz: Number(p.split(',')[1]) }));
const lm = { id: 'b', x: -30, z: -20, widthM: 8, depthM: 8, baseY: 12, heightM: 28 };
const opts = {
  gridRes: 16,
  seaLevel: 0,
  landmarks: [{ ...lm, color: [0.7, 0.7, 0.6] as const, materialId: 4 }],
};
const base = W.buildHlodPyramid(lvs, f(), opts);
const noLm = W.buildHlodPyramid(lvs, f(), { gridRes: 16, seaLevel: 0 });
const rev = W.buildHlodPyramid([...lvs].reverse(), f(), opts);
const TIER: Record<W.PcgTileLevel, number> = { 64: 0, 256: 3, 1024: 4, 4096: 5 };
for (const [k, t] of base.tiles) {
  const sumW = t.materialWeights.reduce((a, w) => a + w.weight, 0);
  const okM = W.auditTileMesh(t.mesh, t.coord, t.boundsMin, t.boundsMax).ok;
  const dist = projectLodReferenceDistance(t.metricErrorM, TIER[t.coord.level], 'balanced');
  const bin = W.encodeTileBinary(t);
  const revBin = W.encodeTileBinary(rev.tiles.get(k)!);
  const eq = Buffer.compare(bin, revBin) === 0;
  const trailerHash = new DataView(bin.buffer, bin.byteOffset, bin.byteLength).getUint32(
    bin.byteLength - 4,
    true,
  );
  assert.ok(!('children' in t) && t.payloadBytes <= W.PCG_CHUNK_PAYLOAD_LIMIT_BYTES, k);
  assert.ok(bin.byteLength === t.payloadBytes && trailerHash === t.hash, k);
  assert.ok(t.coverage > 0 && t.coverage <= 1 && Math.abs(sumW - 1) < 1e-5 && okM && eq, k);
  assert.ok(t.triangleCount === noLm.tiles.get(k)!.triangleCount && t.referenceDistanceM === dist);
}
assert.equal(base.tiles.get('64:-1:-1')!.landmarkProxies.length, 1);
assert.equal(base.tiles.get('4096:-1:-1')!.landmarkProxies.length, 1);
const ch = W.buildLeafLodChain({ level: 64, tx: -1, tz: -1 }, f(), opts);
assert.ok(ch[0].metricErrorM <= ch[1].metricErrorM && ch[1].metricErrorM <= ch[2].metricErrorM);
assert.ok(ch.every((t) => W.auditTileMesh(t.mesh, t.coord, t.boundsMin, t.boundsMax).ok));

const smap = new Map(base.tiles);
const lut: W.PcgEdgeLookup = (lv, s, x, z) => {
  const tx = Math.floor((x - (s === 'px' ? 1e-3 : -1e-3)) / lv);
  const tz = Math.floor((z - (s === 'pz' ? 1e-3 : -1e-3)) / lv);
  return smap.get(`${lv}:${tx}:${tz}`)?.edges[s];
};
const st = (k: string, n: W.PcgNeighborLevels) => {
  const out = W.stitchPyramidTile(base.tiles.get(k)!, n, lut, opts);
  smap.set(k, out);
  return out;
};
const s4 = st('4096:0:0', {});
const s1 = st('1024:-1:0', { nz: 64, px: 4096, pxnz: 256 });
const s2 = st('256:0:-1', { nx: 64, pz: 4096, nxpz: 1024 });
const s0 = st('64:-1:-1', { px: 256, pz: 1024, pxpz: 4096 });
const rows: (readonly [W.PcgHlodTile, W.PcgEdgeSide, W.PcgHlodTile, W.PcgEdgeSide])[] = [
  [s0, 'px', s2, 'nx'],
  [s0, 'pz', s1, 'nz'],
  [s2, 'pz', s4, 'nz'],
  [s1, 'px', s4, 'nx'],
  [st('64:3:0', { px: 256 }), 'px', base.tiles.get('256:1:0')!, 'nx'],
  [st('256:-1:-1', { px: 1024 }), 'px', base.tiles.get('1024:0:-1')!, 'nx'],
];
for (const [a, as, b, bs] of rows) {
  const au = W.auditTileSeam(a.edges[as], b.edges[bs]);
  assert.ok(au.ok && W.auditTileMesh(a.mesh, a.coord, a.boundsMin, a.boundsMax).ok, a.key);
}
const ed: W.PcgTileCoord = { level: 64, tx: -1, tz: -1 };
const mod: W.PcgFieldSampler = (x, z, s) =>
  x > -64 && x < 0 && z > -64 && z < 0 ? f(18)(x, z, s) : f()(x, z, s);
const [inc, full] = [
  W.updateHlodLeaf(base.summaries, ed, mod, opts),
  W.buildHlodPyramid(lvs, mod, opts),
];
assert.deepEqual(inc.rebuiltTileKeys, ['64:-1:-1', '256:-1:-1', '1024:-1:-1', '4096:-1:-1']);
assert.equal(inc.summaries.get('64:0:0'), base.summaries.get('64:0:0'));
for (const k of inc.rebuiltTileKeys)
  assert.equal(inc.summaries.get(k)!.hash, full.summaries.get(k)!.hash);

const binEq = (a: W.PcgHlodTile, b: W.PcgHlodTile) =>
  Buffer.compare(W.encodeTileBinary(a), W.encodeTileBinary(b)) === 0;
const flat = (m = 2): W.PcgFieldSampler => {
  const s = { ...f()(0, 0, 1), height: 3, waterLevel: -10, slope: 0, curvature: 0, materialId: m };
  return () => s;
};
const flv: W.PcgTileCoord[] = [
  { level: 64, tx: 0, tz: 0 },
  { level: 64, tx: 1, tz: 0 },
];
const flm = { ...lm, x: 30, z: 20, color: [0.7, 0.7, 0.6] as const, materialId: 4 };
const fopts = (ov: Partial<W.PcgLandmarkInput> = {}): W.PcgHlodOptions => ({
  ...opts,
  landmarks: [{ ...flm, ...ov }],
});
const fb = W.buildHlodPyramid(flv, flat(), fopts());
const tiers = ['64:0:0', '256:0:0', '1024:0:0', '4096:0:0'];
const muts: readonly (readonly [string, Partial<W.PcgLandmarkInput>])[] = [
  ['height', { heightM: 40 }],
  ['sameLenId', { id: 'c' }],
  ['color', { color: [0.8, 0.7, 0.6] }],
  ['material', { materialId: 5 }],
  ['footprint', { widthM: 10 }],
  ['boundsX', { x: 31 }],
  ['baseY', { baseY: 13 }],
];
for (const [label, ov] of muts) {
  const next = W.buildHlodPyramid(flv, flat(), fopts(ov));
  for (const k of tiers) {
    const [a, b] = [fb.tiles.get(k)!, next.tiles.get(k)!];
    assert.ok(a.hash !== b.hash && !binEq(a, b), `${label}:${k}`);
    if (label === 'height') assert.deepEqual([a.boundsMax[1], b.boundsMax[1]], [40, 52], k);
  }
  assert.ok(binEq(fb.tiles.get('64:1:0')!, next.tiles.get('64:1:0')!), label);
}
const tallClean = W.buildHlodPyramid(flv, flat(), fopts({ heightM: 40 }));
const tallInc = W.updateHlodLeaf(fb.summaries, flv[0]!, flat(), fopts({ heightM: 40 }));
assert.equal(tallInc.summaries.get('64:1:0'), fb.summaries.get('64:1:0'));
for (const k of tiers) {
  const [ti, tc] = [tallInc.tiles.get(k)!, tallClean.tiles.get(k)!];
  assert.ok(ti.hash === tc.hash && binEq(ti, tc), k);
}
const leaf0 = fb.tiles.get('64:0:0')!;
const wDiff = { ...leaf0, materialWeights: [{ materialId: 2, weight: 0.9999999 }] };
const utf8Tile = W.buildHlodPyramid(flv, flat(), fopts({ id: 'tower-α' })).tiles.get('64:0:0')!;
const pad = W.PCG_CHUNK_PAYLOAD_LIMIT_BYTES - leaf0.payloadBytes;
const buildId = (id: string) => W.buildHlodPyramid([flv[0]!], flat(), fopts({ id }));
assert.notEqual(leaf0.hash, W.buildHlodPyramid(flv, flat(7), fopts()).tiles.get('64:0:0')!.hash);
assert.ok(!binEq(leaf0, wDiff));
assert.equal(utf8Tile.payloadBytes, leaf0.payloadBytes + 7);
assert.equal(W.encodeTileBinary(utf8Tile).byteLength, utf8Tile.payloadBytes);
assert.equal(
  W.encodeTileBinary(buildId('b' + 'x'.repeat(pad)).tiles.get('64:0:0')!).byteLength,
  W.PCG_CHUNK_PAYLOAD_LIMIT_BYTES,
);
assert.throws(() => buildId('b' + 'x'.repeat(pad + 1)));
assert.throws(() => buildId('x'.repeat(3_000_000)));
assert.throws(() =>
  W.encodeTileBinary({
    ...leaf0,
    landmarkProxies: [{ ...leaf0.landmarkProxies[0]!, id: 'x'.repeat(3_000_000) }],
  }),
);
const sup =
  (sy: number, baseSy = sy): W.PcgFieldSampler =>
  (x, z, sp) => ({
    ...f()(x, z, sp),
    height: sy + 0.25,
    supportHeight: baseSy,
    hasWater: false,
    moisture: 0.8,
    flow: 0,
    overheadShelter: x > 32 ? 1 : 0,
    rain: 0.6,
    dripEdge: z > 32 ? 0.5 : 0,
    curvature: 0.4,
  });
const [pA, pB] = [
  W.buildHlodPyramid([flv[0]!], sup(10), opts),
  W.buildHlodPyramid([flv[0]!], sup(210), opts),
];
assert.deepEqual(pA.tiles.get('64:0:0')!.wetMasks, pB.tiles.get('64:0:0')!.wetMasks);
assert.deepEqual(pA.tiles.get('4096:0:0')!.shelterMasks, pB.tiles.get('4096:0:0')!.shelterMasks);
assert.notEqual(
  pA.tiles.get('64:0:0')!.hash,
  W.updateHlodLeaf(pA.summaries, flv[0]!, sup(10, 8), opts).tiles.get('64:0:0')!.hash,
);
