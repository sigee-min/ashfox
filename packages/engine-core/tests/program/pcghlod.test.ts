import assert from 'node:assert/strict';
import { projectLodReferenceDistance } from '../../../../packages/library/sdk/spec/look';
import * as P from '../../src/export/targets/gltf/world/pcg/pyramid';
import * as S from '../../src/export/targets/gltf/world/pcg/seams';
import type {
  PcgFieldSampler,
  PcgTileLevel,
} from '../../src/export/targets/gltf/world/pcg/weathering';

const f =
  (bump = 0): PcgFieldSampler =>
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
const lvs: S.PcgTileCoord[] = '-2,-2 -1,-2 -2,-1 -1,-1 0,-1 1,-1 -1,0 0,0 1,0 3,0 4,0 -5,3 6,-5'
  .split(' ')
  .map((p) => ({ level: 64, tx: Number(p.split(',')[0]), tz: Number(p.split(',')[1]) }));
const lm = { id: 'b', x: -30, z: -20, widthM: 8, depthM: 8, baseY: 12, heightM: 28 };
const opts = {
  gridRes: 16,
  seaLevel: 0,
  landmarks: [{ ...lm, color: [0.7, 0.7, 0.6] as const, materialId: 4 }],
};
const base = P.buildHlodPyramid(lvs, f(), opts);
const noLm = P.buildHlodPyramid(lvs, f(), { gridRes: 16, seaLevel: 0 });
const rev = P.buildHlodPyramid([...lvs].reverse(), f(), opts);
const TIER: Record<PcgTileLevel, number> = { 64: 0, 256: 3, 1024: 4, 4096: 5 };
for (const [k, t] of base.tiles) {
  const sumW = t.materialWeights.reduce((a, w) => a + w.weight, 0);
  const okM = S.auditTileMesh(t.mesh, t.coord, t.boundsMin, t.boundsMax).ok;
  const dist = projectLodReferenceDistance(t.metricErrorM, TIER[t.coord.level], 'balanced');
  const eq = Buffer.compare(P.encodeTileBinary(t), P.encodeTileBinary(rev.tiles.get(k)!)) === 0;
  assert.ok(!('children' in t) && t.payloadBytes <= P.PCG_CHUNK_PAYLOAD_LIMIT_BYTES, k);
  assert.ok(t.coverage > 0 && t.coverage <= 1 && Math.abs(sumW - 1) < 1e-5 && okM && eq, k);
  assert.ok(t.triangleCount === noLm.tiles.get(k)!.triangleCount && t.referenceDistanceM === dist);
}
assert.equal(base.tiles.get('64:-1:-1')!.landmarkProxies.length, 1);
assert.equal(base.tiles.get('4096:-1:-1')!.landmarkProxies.length, 1);
const ch = P.buildLeafLodChain({ level: 64, tx: -1, tz: -1 }, f(), opts);
assert.ok(ch[0].metricErrorM <= ch[1].metricErrorM && ch[1].metricErrorM <= ch[2].metricErrorM);
assert.ok(ch.every((t) => S.auditTileMesh(t.mesh, t.coord, t.boundsMin, t.boundsMax).ok));

const smap = new Map(base.tiles);
const lut: S.PcgEdgeLookup = (lv, s, x, z) => {
  const tx = Math.floor((x - (s === 'px' ? 1e-3 : -1e-3)) / lv);
  const tz = Math.floor((z - (s === 'pz' ? 1e-3 : -1e-3)) / lv);
  return smap.get(S.pcgTileKey({ level: lv, tx, tz }))?.edges[s];
};
const st = (k: string, n: S.PcgNeighborLevels) => {
  const out = P.stitchPyramidTile(base.tiles.get(k)!, n, lut, opts);
  smap.set(k, out);
  return out;
};
const s4 = st('4096:0:0', {});
const s1 = st('1024:-1:0', { nz: 64, px: 4096, pxnz: 256 });
const s2 = st('256:0:-1', { nx: 64, pz: 4096, nxpz: 1024 });
const s0 = st('64:-1:-1', { px: 256, pz: 1024, pxpz: 4096 });
const rows: (readonly [P.PcgHlodTile, S.PcgEdgeSide, P.PcgHlodTile, S.PcgEdgeSide])[] = [
  [s0, 'px', s2, 'nx'],
  [s0, 'pz', s1, 'nz'],
  [s2, 'pz', s4, 'nz'],
  [s1, 'px', s4, 'nx'],
  [st('64:3:0', { px: 256 }), 'px', base.tiles.get('256:1:0')!, 'nx'],
  [st('256:-1:-1', { px: 1024 }), 'px', base.tiles.get('1024:0:-1')!, 'nx'],
];
for (const [a, as, b, bs] of rows) {
  const au = S.auditTileSeam(a.edges[as], b.edges[bs]);
  assert.ok(au.ok && S.auditTileMesh(a.mesh, a.coord, a.boundsMin, a.boundsMax).ok, a.key);
}
const ed: S.PcgTileCoord = { level: 64, tx: -1, tz: -1 };
const mod: PcgFieldSampler = (x, z, s) =>
  x > -64 && x < 0 && z > -64 && z < 0 ? f(18)(x, z, s) : f()(x, z, s);
const [inc, full] = [
  P.updateHlodLeaf(base.summaries, ed, mod, opts),
  P.buildHlodPyramid(lvs, mod, opts),
];
assert.deepEqual(inc.rebuiltTileKeys, P.affectedTileKeys(ed));
assert.equal(inc.summaries.get('64:0:0'), base.summaries.get('64:0:0'));
for (const k of inc.rebuiltTileKeys)
  assert.equal(inc.summaries.get(k)!.hash, full.summaries.get(k)!.hash);
