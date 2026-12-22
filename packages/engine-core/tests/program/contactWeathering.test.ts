import assert from 'node:assert/strict';
import { ART_DIRECTION_VECTORS } from '../../../../packages/library/sdk/spec/artDirection';
import * as W from '../../src/exports/world';
import { regionTileToFieldSampler as toS } from '../../src/export/targets/gltf/world/pcg/reduce';
import {
  evaluateMacroColor as em,
  resolveWaterState as rw,
  type PcgFieldSample as S,
} from '../../src/export/targets/gltf/world/pcg/weathering';

const d0h = { height: 10, waterLevel: 10 };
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
// Real regional tile fixtures: dry inactive water vs wet ocean bank, weatherAux, roughness & HLOD.
const mkTile = (elev: number, cells = 8, wet = false): W.PcgRegionTile => {
  const [tv, n] = [cells + 1, (cells + 1) ** 2];
  const [h, norms, z, zu, bio] = [
    new Float32Array(n).fill(elev),
    new Float32Array(n * 3),
    new Float32Array(n),
    new Uint8Array(n),
    new Float32Array(n * 6),
  ];
  for (let i = 0; i < n; i++) [norms[i * 3 + 1], bio[i * 6 + 3]] = [1, 1];
  const om = new Uint8Array(n).fill(wet ? 1 : 0);
  const wl = new Float32Array(n).fill(wet ? Math.max(0, elev) : 0);
  const wd = new Float32Array(n).fill(wet ? Math.max(0, -elev) : 0);
  const e = '';
  const sm = { side: 'north' as const, heights: h, waterLevels: wl, occupancy: zu, digest: e };
  const sd: W.PcgSupportDigest = {
    ...{ config: e, macroPad: e, macroInputs: e, summary: e, routes: e, parcels: e },
    ...{ caves: e, ecology: e, archetypes: e, water: e, combined: e },
  };
  const habitat = {
    ...{ dominantBiome: 3, meanTemp: 0, meanMoisture: 0, meanSoil: 0, meanSun: 1 },
    ...{ meanTreeShade: 0, vegetationCount: 0, speciesCounts: {}, clusteringR: 1 },
  };
  return {
    ...{ coord: { tx: 0, tz: 0 }, tileSize: 64, tileVerts: tv, habitat, supportDigest: sd },
    ...{ boundsMin: [0, elev, 0], boundsMax: [64, Math.max(elev, 0), 64], outputDigest: e },
    ...{
      heightField: { heights: h, normals: norms, sedimentDelta: z },
      parcelField: { heights: h },
    },
    ...{ occupancyField: { flags: zu, cavePortalMask: zu, ownerX: 0, ownerZ: 0 }, treeShade: z },
    water: {
      waterLevel: wl,
      waterDepth: wd,
      flowMag: z,
      riverMask: z,
      lakeMask: zu,
      oceanMask: om,
    },
    climate: { moisture: z, sunExposure: new Float32Array(n).fill(1), biomeWeights: bio },
    ...{ placements: [], placementRefs: [], skirts: [], candidates: [], caves: [], portals: [] },
    seams: { north: sm, south: sm, east: sm, west: sm },
  };
};
const dT = mkTile(6);
const zf = new Float32Array(dT.water.flowMag.length);
const d0 = { ...dT, water: { ...dT.water, flowMag: zf } };
const d1 = { ...d0, water: { ...d0.water, waterLevel: new Float32Array(zf.length).fill(5.8) } };
const wT = mkTile(-1, 8, true);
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
  const r = cells === 8 ? d0 : mkTile(10, 16);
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
// Shared water edges agree across orientations, mirrors, differing levels and HLOD updates.
const eTile = (c: W.PcgTileCoord, pts: readonly (readonly [number, number, number])[]) => {
  const n = d0.water.oceanMask.length;
  const [h, om, wd, z] = [
    new Float32Array(n).fill(10),
    new Uint8Array(n),
    new Float32Array(n),
    new Float32Array(n),
  ];
  const wl = h.slice();
  for (const [x, gz, lv] of pts) [om[gz * 9 + x], wd[gz * 9 + x], wl[gz * 9 + x]] = [1, 1, lv];
  const w = {
    ...d0.water,
    oceanMask: om,
    lakeMask: new Uint8Array(n),
    riverMask: z,
    waterDepth: wd,
    flowMag: z,
    waterLevel: wl,
  };
  return toS({
    ...d0,
    coord: { tx: c.tx, tz: c.tz },
    treeShade: z,
    parcelField: { ...d0.parcelField, heights: h },
    heightField: { ...d0.heightField, heights: h },
    climate: { ...d0.climate, moisture: z, sunExposure: new Float32Array(n).fill(1) },
    water: w,
  });
};
type Pt = readonly [number, number, number];
const ep = (ns: boolean, e: readonly number[], s: number, l0: number, l1 = l0): Pt[] =>
  e.map((g, i) => (ns ? [g, s, i ? l1 : l0] : [s, g, i ? l1 : l0]));
for (const [ns, swap, eA, l0, l1, expM, expL] of [
  [false, false, [4, 5], 11, 11, 1, 11],
  [false, true, [4, 5], 11, 11, 1, 11],
  [false, false, [4, 5], 11, 13, 1, 12],
  [true, false, [4, 5], 11, 11, 1, 11],
  [true, true, [4, 5], 11, 13, 1, 12],
  [false, false, [], 11, 11, 0, 10],
  [false, false, [4], 11, 11, 0, 10],
] as const) {
  const kB: W.PcgTileCoord = ns ? { level: 64, tx: 0, tz: 1 } : { level: 64, tx: 1, tz: 0 };
  const [pA, pB] = [ep(ns, eA, 8, l0, l1), ep(ns, eA, 0, l0, l1)];
  const [iA, iB] = [ep(ns, [4, 5], 7, 20), ep(ns, [4, 5], 1, 20)];
  const [sA, sB] = [eTile(k0, swap ? pA : [...pA, ...iA]), eTile(kB, swap ? [...pB, ...iB] : pB)];
  const [[tA], [tB]] = [sA, sB].map((s, i) => W.buildLeafLodChain(i ? kB : k0, s, { gridRes: 16 }));
  const [ea, eb] = ns ? [tA!.edges.pz, tB!.edges.nz] : [tA!.edges.px, tB!.edges.nx];
  const au = W.auditTileSeam(ea, eb);
  assert.deepEqual(
    [ea.waterMask[9], ea.waterLevels[9], eb.waterMask[9], eb.waterLevels[9]],
    [expM, expL, expM, expL],
  );
  assert.ok(au.ok && !au.maxWaterGapM && !au.maxWetGap && !au.maxRoughnessGap);
  if (expM) {
    const wy = (t: W.PcgHlodTile, v: number) => {
      const p = t.waterMesh!.positions;
      for (let i = 0; i < p.length; i += 3)
        if (p[i + (ns ? 2 : 0)] === 64 && p[i + (ns ? 0 : 2)] === v) return p[i + 1];
      return undefined;
    };
    for (const t of [tA!, tB!])
      assert.deepEqual(
        [32, 36, 40].map((v) => wy(t, v)),
        [l0, expL, l1],
      );
  }
  if (!ns && !swap && l0 === l1 && expM) {
    const rt: W.PcgFieldSampler = (wx, wz, sp) => (wx >= 64 ? sB : sA)(wx, wz, sp);
    const cold = W.buildHlodPyramid([k0, kB], rt, { gridRes: 16 });
    const s0 = W.buildHlodPyramid([k0, kB], eTile(k0, []), { gridRes: 16 }).summaries;
    const inc = W.updateHlodLeaf(W.updateHlodLeaf(s0, k0, rt, { gridRes: 16 }).summaries, kB, rt, {
      gridRes: 16,
    });
    assert.equal(inc.tiles.get('4096:0:0')!.hash, cold.tiles.get('4096:0:0')!.hash);
  }
}
