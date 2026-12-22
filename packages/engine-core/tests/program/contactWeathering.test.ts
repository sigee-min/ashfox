import assert from 'node:assert/strict';
import { ART_DIRECTION_VECTORS } from '../../../../packages/library/sdk/spec/artDirection';
import * as W from '../../src/exports/world';
import { regionTileToFieldSampler as toS } from '../../src/export/targets/gltf/world/pcg/reduce';
import {
  evaluateMacroColor as em,
  resolveWaterState as rw,
  type PcgFieldSample as S,
} from '../../src/export/targets/gltf/world/pcg/weathering';

const [cfg, d0h] = [
  { seed: 707, cellSize: 8, seaLevel: 0 },
  { height: 10, waterLevel: 10 },
];
const m0 = { slope: 0, curvature: 0, moisture: 0, flow: 0, exposure: 1, sediment: 0 };
const b: S = { ...m0, ...d0h, materialId: 11, albedo: [0.42, 0.42, 0.4], roughness: 0.85 };
const ev = (o: Partial<S> = {}) => em({ ...b, ...o });
const {
  tolerances: tol,
  wetWallStoneAlbedo: wA,
  wetWallStoneRoughness: wR,
} = ART_DIRECTION_VECTORS.expectedWire;
const ds = [0, 0.25, 0.5, 0.99, 1, 1.01];
const ps = [
  (d: number) => ({ supportHeight: 10, height: 10 + d, moisture: 1, hasWater: false }),
  (d: number) => ({ supportHeight: 260, height: 260 + d, moisture: 1, hasWater: false }),
  (d: number) => ({ supportHeight: 10.5, height: 10.5 + d, moisture: 1, hasWater: false }),
  (d: number) => ({ hasWater: true, waterLevel: 4, height: 4 + d }),
].map((p) => ds.map((d) => ev(p(d))));
for (const r of ps) {
  const w = r.map((x) => x.wetMask);
  assert.ok(w[0] === 1 && w[0]! > w[1]! && w[1]! > w[2]! && w[2]! > w[3]! && w[3]! > 0);
  assert.ok(
    w[4] === 0 && w[5] === 0 && r[0]!.roughness < r[2]!.roughness && r[4]!.roughness === 0.85,
  );
  assert.ok(ds.slice(1).every((d, i) => Math.abs((w[i + 1]! - w[i]!) / (d - ds[i]!)) <= 1.55));
}
assert.ok(ds.every((_, i) => Math.abs(ps[0]![i]!.wetMask - ps[1]![i]!.wetMask) <= tol.float));
assert.ok(ps[3]![0]!.albedo.every((c, j) => Math.abs(c - wA[j]!) <= tol.float));
assert.equal(ps[3]![0]!.roughness, wR);
for (const o of [
  {},
  { hasWater: false, waterLevel: 99, height: 0.2 },
  { overheadShelter: 1, rain: 1, exposure: 0.2 },
  { normal: [0, -1, 0] as const, rain: 1, dripEdge: 1 },
  { receptivity: 0, hasWater: true, waterLevel: 4, height: 4 },
  { surfaceState: 'glass' as const, hasWater: true, waterLevel: 4, height: 4 },
  { surfaceState: 'water' as const, hasWater: true, waterLevel: 4, height: 4 },
]) {
  const g = ev(o);
  assert.deepEqual([g.wetMask, g.albedo, g.roughness], [0, b.albedo, 0.85]);
}
const rn = ev({ normal: [1, 0, 0], rain: 1, drainage: 0.2 }).weathering.rain;
const dn = ev({ normal: [1, 0, 0], rain: 1, drainage: 0.8 }).weathering.rain;
const [dp, wr] = [ev({ dripEdge: 1 }).weathering, ev({ curvature: 0.65 }).weathering];
assert.ok(rn > dn && dp.drip === 1 && !dp.rain && wr.wear === 1 && !wr.wet);
assert.ok(!ev({ affinity: 0, flow: 0.8, rain: 0.8 }).weathering.puddle);
assert.equal(ev({ hasWater: true, waterLevel: 6, height: 4.5 }).weathering.underwater, true);
assert.throws(() => ev({ supportHeight: NaN }));
// Real regional build: dry inactive water vs wet ocean bank, weatherAux, roughness & HLOD.
const nil = { routes: [], caves: [], species: [], archetypes: [], parcels: [] };
const box = {
  extentMinX: -2e3,
  extentMinZ: -2e3,
  extentMaxX: 2e3,
  extentMaxZ: 2e3,
  coarseStep: 62.5,
  noiseAmp: 0.5,
  features: [],
};
const mk = (e: number) =>
  W.createPcgRegionPlan({
    worldId: `c${e}`,
    ...nil,
    tileConfig: { ...cfg, tileCells: 8, halo: 1 },
    macroSpec: { ...cfg, ...box, baseElevation: e },
  });
const dT = W.evaluatePcgTile(mk(6), { tx: 0, tz: 0 }, { riverFluxThreshold: 1e6 });
const zf = new Float32Array(dT.water.flowMag.length);
const d0 = { ...dT, water: { ...dT.water, flowMag: zf } };
const d1 = { ...d0, water: { ...d0.water, waterLevel: new Float32Array(zf.length).fill(5.8) } };
const wT = W.evaluatePcgTile(mk(-1), { tx: 0, tz: 0 });
const k0: W.PcgTileCoord = { level: 64, tx: 0, tz: 0 };
const [l0, l1, lw] = [d0, d1, wT].map((t) => W.buildLeafLodChain(k0, toS(t), { gridRes: 8 })[0]);
assert.ok(!Math.max(...l0!.wetMasks) && !Math.max(...l1!.wetMasks));
assert.ok(Math.min(...lw!.wetMasks) === 1 && lw!.roughness[0]! < l0!.roughness[0]!);
assert.ok(Buffer.from(l0!.mesh.weatherAux.buffer).equals(Buffer.from(l1!.mesh.weatherAux.buffer)));
const [cP, fP] = [toS(wT), toS(d0)].map((s) => W.buildHlodPyramid([k0], s, { gridRes: 8 }));
const inc = W.updateHlodLeaf(cP!.summaries, k0, toS(d0), { gridRes: 8 });
assert.equal(inc.tiles.get('4096:0:0')!.hash, fP!.tiles.get('4096:0:0')!.hash);
assert.notEqual(cP!.tiles.get('4096:0:0')!.hash, fP!.tiles.get('4096:0:0')!.hash);
const sup =
  (sy: number): W.PcgFieldSampler =>
  () => ({ ...b, height: sy + 0.25, supportHeight: sy, hasWater: false, moisture: 0.8 });
const [pA, pB] = [10, 210].map((y) =>
  W.buildHlodPyramid([k0], sup(y), { gridRes: 8 }).tiles.get('4096:0:0')!,
);
assert.deepEqual(pA!.wetMasks, pB!.wetMasks);
// Inactive water levels (-100, 0.2, 99) stay identical through level 4096; bank distance is metric.
const dryS =
  (wl: number, hasWater = false): W.PcgFieldSampler =>
  () => ({ ...b, height: 0.2, waterLevel: wl, hasWater });
const lvs = ['64:0:0', '256:0:0', '1024:0:0', '4096:0:0'] as const;
const dP = [-100, 0.2, 99].map((wl) => W.buildHlodPyramid([k0], dryS(wl), { gridRes: 8 }));
for (const [i, wl] of [-100, 0.2, 99].entries()) {
  assert.ok(W.buildLeafLodChain(k0, dryS(wl), { gridRes: 8 }).every((t) => !t.waterMesh));
  for (const lv of lvs) {
    const [a, c] = [dP[0]!.tiles.get(lv)!, dP[i]!.tiles.get(lv)!];
    assert.ok(!c.waterMesh && c.hash === a.hash && c.boundsMax[1] === a.boundsMax[1]);
    assert.deepEqual(
      [c.boundsMin, c.mesh.positions, c.mesh.weatherAux],
      [a.boundsMin, a.mesh.positions, a.mesh.weatherAux],
    );
  }
}
const wc = W.buildHlodPyramid([k0], dryS(99, true), { gridRes: 8 }).tiles.get('4096:0:0')!;
assert.ok(wc.waterMesh && wc.boundsMax[1] === 99 && Math.min(...wc.wetMasks) === 1);
const k1: W.PcgTileCoord = { level: 64, tx: 1, tz: 0 };
const mx =
  (wl: number): W.PcgFieldSampler =>
  (wx) => ({ ...b, height: wx >= 32 ? 8 : 10, waterLevel: wx >= 32 ? 10 : wl, hasWater: wx >= 32 });
const mP = [-100, 10, 99].map((wl) => W.buildHlodPyramid([k0, k1], mx(wl), { gridRes: 8 }));
const mI = W.updateHlodLeaf(mP[0]!.summaries, k0, mx(99), { gridRes: 8 });
for (const lv of lvs) {
  const [a, c, t] = [mP[0]!.tiles.get(lv)!, mP[2]!.tiles.get(lv)!, mI.tiles.get(lv)!];
  assert.ok(c.hash === a.hash && t.hash === a.hash && c.boundsMax[1] === 10 && !!c.waterMesh);
  assert.ok(c.waterMesh!.positions.filter((_, j) => j % 3 === 1).every((y) => y === 10));
}
assert.ok(
  W.auditTileSeam(mP[2]!.tiles.get('64:0:0')!.edges.px, mP[2]!.tiles.get('64:1:0')!.edges.nx).ok,
);
const fTile = (cells: number, rv = false) => {
  const r =
    cells === 8
      ? d0
      : W.evaluatePcgTile(
          W.createPcgRegionPlan({
            worldId: 'b16',
            ...nil,
            tileConfig: { ...cfg, cellSize: 4, tileCells: 16, halo: 1 },
            macroSpec: { ...cfg, ...box, cellSize: 4, baseElevation: 10 },
          }),
          { tx: 0, tz: 0 },
          { riverFluxThreshold: 1e6 },
        );
  const [n, idx] = [r.water.oceanMask.length, (cells >> 1) * (cells + 1) + (5 * cells) / 8];
  const [z, h, om, rm, wl] = [
    new Float32Array(n),
    new Float32Array(n).fill(10),
    new Uint8Array(n),
    new Float32Array(n),
    new Float32Array(n).fill(10),
  ];
  if (rv) [rm[idx], wl[idx]] = [0.8, 11.2];
  else om[idx] = 1;
  return toS({
    ...r,
    treeShade: z,
    parcelField: { ...r.parcelField, heights: h },
    heightField: { ...r.heightField, heights: h },
    climate: { ...r.climate, moisture: z, sunExposure: new Float32Array(n).fill(1) },
    water: {
      ...r.water,
      oceanMask: om,
      lakeMask: new Uint8Array(n),
      riverMask: rm,
      waterDepth: z,
      flowMag: z,
      waterLevel: wl,
    },
  });
};
const [f8, f16, fR] = [fTile(8), fTile(16), fTile(8, true)];
for (const sp of [f8, f16]) {
  const [far, edge, n1, n2, n3, hit] = [32, 39, 39.01, 39.5, 39.75, 40].map((x) => sp(x, 32, 8));
  assert.ok(
    !far!.hasWater && far!.waterDistanceM === (sp === f8 ? 8 : undefined) && !em(far!).wetMask,
  );
  assert.ok(!edge!.hasWater && edge!.waterDistanceM === 1 && !em(edge!).wetMask);
  assert.ok(
    em(hit!).wetMask === 1 &&
      em(n3!).wetMask > em(n2!).wetMask &&
      em(n2!).wetMask > em(n1!).wetMask &&
      em(n1!).wetMask > 0,
  );
}
const rv = fR(39.5, 32, 8);
assert.ok(
  rv.waterDistanceM === 0.5 &&
    !rw(rv).hasSurface &&
    !em(rv).weathering.underwater &&
    em(rv).wetMask > 0,
);
