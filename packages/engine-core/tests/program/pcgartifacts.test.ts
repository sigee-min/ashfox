import assert from 'node:assert/strict';
import * as I from '../../../../packages/library/sdk/spec/pcgIndex';
import { pcgSha256Hex, type PcgArtifactKind } from '../../../../packages/library/sdk/spec/pcgTile';
import * as G from '../../../../packages/library/sdk/spec/voxelGi';
import * as M from '../../../../packages/library/sdk/spec/worldManifest';
import { readAsubSubData } from '../../../../packages/library/sdk/spec/worldWire';
import * as W from '../../src/exports/world';
import { registerTest } from '../support/pending';
const ok: (v: unknown) => asserts v = assert.ok;
const p2 = (x: number, z: number) => [x, z] as const;
const s2 = { file: 'a', line: 2, column: 1 };
const tri = (s: number) => ({ positions: new Float32Array([-s, 0, -s, s, 0, -s, 0, s, 0]) });
const sk = [{ id: 'd', position: [0, 0, 2], normal: [0, 0, 1], kind: 'door' }] as const;
const pr = [{ id: 'h', maxDistanceM: 32, mesh: tri(0.5) }];
const k0 = { archetypeId: 'hut', variantId: 0, exterior: tri(2), interiorProps: pr, sockets: sk };
const kit: W.PcgArchetypeSource = { ...k0, boundsMin: [-2, 0, -2], boundsMax: [2, 4, 2] };
const b0 = { seed: 707, cellSize: 8, seaLevel: 0 };
const t0 = { ...b0, tileCells: 8, halo: 1 };
const l0 = { role: 'house', priority: 10, footprint: p2(6, 6), setback: 1, padFalloff: 2 };
const l1 = { maxSlope: 1.5, access: 'any', maxRoadDist: 64, maxWaterDist: 64 } as const;
const l2 = { elevationPolicy: 'dry', archetypeHint: 'hut', source: s2 } as const;
const lot = (id: string, x: number, z: number, facingDeg = 0): W.ParcelIntent =>
  Object.assign({ id, position: p2(x, z), facingDeg }, l0, l1, l2);
const c1 = { id: 'c0', ownerCell: p2(0, 0), entrance: [24, 4, 24] as const, exit: null };
const c2 = { radius: 10, height: 4, waterLevel: -4, lighting: 'torch', chambers: 1, branches: 0 };
const cv: W.PcgCaveRegion = Object.assign(c1, c2, { minX: 14, maxX: 34, minZ: 14, maxZ: 34 });
const r0 = { archetypeId: 'hut', roles: ['house'], maxSlope: 1.5, priority: 1 };
const sK: W.SkirtKind[] = ['none', 'plinth'];
const rl: W.ArchetypeRule = { ...r0, footprintRange: [2, 12, 2, 12], allowedSkirts: sK };
const base = { routes: [], caves: [cv], species: [], archetypes: [rl] };
const mkP = (km: number, dx = 0) => {
  const [h, cs] = [km * 500, Math.max(16, km * 15.625)];
  const m0 = { ...b0, baseElevation: 6, noiseAmp: 1.5, coarseStep: cs, features: [] };
  const m1 = { extentMinX: -h, extentMinZ: -h, extentMaxX: h, extentMaxZ: h };
  const cfg = { worldId: `w${km}`, macroSpec: { ...m0, ...m1 }, tileConfig: t0 };
  const parcels = [lot('a', -4 + dx, 12, 90), lot('b', 8, 12), lot('f', 272, 272)];
  return W.createPcgRegionPlan({ ...cfg, ...base, parcels });
};
const mem = (ms = 0, fail = -1) => {
  const blobs = new Map<string, Uint8Array>();
  const hits = new Map<string, number>();
  let [root, n] = [undefined as Uint8Array | undefined, 0];
  const write = async (p: string, b: Uint8Array) => {
    if (n++ === fail) throw new Error('disk_fail');
    if (ms) await new Promise((r) => setTimeout(r, ms));
    blobs.set(p, b.slice());
    hits.set(p, (hits.get(p) ?? 0) + 1);
  };
  const commitRoot = async (p: string, b: Uint8Array) => void blobs.set(p, (root = b.slice()));
  return { sink: { write, commitRoot }, blobs, hits, root: () => root };
};
const u32 = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset).getUint32(12, true);
const role = (b: Uint8Array) =>
  JSON.parse(new TextDecoder().decode(b.subarray(20, 20 + u32(b)))).nodes[0].extras.ashfoxRole;
const run = async (): Promise<void> => {
  const cs = [p2(-1, 0), p2(0, 0), p2(1, 0), p2(0, 1), p2(4, 4)];
  const [p, s1, sN, kits] = [mkP(4), mem(), mem(1), [kit, { ...kit, archetypeId: 'dup' }]];
  const pub = (o: Partial<W.PcgPublishOptions> & { sink: W.PcgArtifactSink }) =>
    W.publishPcgRegion({ plan: p, coords: cs, archetypes: kits, ...o });
  const r1 = await pub({ maxWorkers: 1, sink: s1.sink });
  const rN = await pub({ coords: [...cs].reverse(), maxWorkers: 4, sink: sN.sink });
  ok(!Buffer.compare(r1.macroBytes, rN.macroBytes) && r1.stats.uniqueArchetypes === 1);
  ok(r1.stats.uniqueInteriorProps === 1 && r1.stats.maxArtifactBytes <= 2_097_152);
  const [pay, bp] = [new Uint8Array(64).fill(7), W.createCreditBoundedSink(mem(5).sink, 100)];
  await Promise.all(['a', 'b', 'c'].map((k) => bp.write(`${k}.bin`, pay, pcgSha256Hex(pay))));
  ok(bp.stats().peakInFlightBytes <= 100 && bp.stats().peakBackpressureWaits >= 1);
  const ch = I.readPcgTile(r1.macro, (k) => s1.blobs.get(k), 0, 0)!;
  const g = (k: string) => s1.blobs.get(ch.artifacts.find((a) => a.kind === k)!.path)!;
  const [mn, o0] = [Math.floor(ch.boundsMin[1]), { cx: 0, cz: 0 }];
  const hf = { layout: 'column_top_u16' as const, samplesPerAxis: 9, spacing: 8 };
  const h = M.decodeWorldHeightBin(g('height'), { ...hf, decodeMin: mn, decodeMax: mn + 64 });
  const nv = typeof W.decodePcgNavWalkable(g('nav'), 9, 0, 0) === 'boolean';
  ok(role(g('mesh')) === 'terrain' && h.heights.length > 0 && nv);
  const [gi, ry] = [G.decodeVoxelGiPayload(g('gi'), o0), G.decodeVoxelRayPayload(g('ray'), o0)];
  ok(gi.length === 1 && !ry.cx && readAsubSubData(g('sub'), (c) => c));
  const pA = I.readPcgTile(r1.macro, (k) => s1.blobs.get(k), -1, 0)!.placements[0]!;
  const ar = r1.archetypeRegistry.byHash.get(pA.archetypeHash)!;
  const wD = W.resolvePlacementSocketWorld(pA, 64, sk[0]).position[0];
  ok(pA.interiorPropsRefs.length === 1 && pA.collision.boundsMin[1] <= -pA.skirt);
  ok(Math.abs(wD - (-64 + pA.localTransform.position[0] + 2)) < 1e-4);
  const [ex, ip] = [role(ar.exteriorGlb), role(ar.interiorProps[0]!.glb)];
  ok(ex === 'structure_exterior' && ip === 'interior_props');
  const m = ['mesh', 'height'] as const;
  const bad: PcgArtifactKind[][] = [[...m], [...m, 'nav', 'gi']];
  for (const b of bad) assert.throws(() => W.validatePcgArtifactSet(new Set(b), true, 'x'));
  const [fS, aS, ac, e] = [mem(0, 1), mem(), new AbortController(), mkP(4, 2)];
  ac.abort(new Error('cancel'));
  await assert.rejects(() => pub({ sink: fS.sink }), /disk_fail/);
  await assert.rejects(() => pub({ signal: ac.signal, sink: aS.sink }), /cancel/);
  await assert.rejects(async () => bp.write('x.bin', pay, '0'.repeat(64)), /digest/);
  ok(!fS.root() && !aS.root() && !bp.stats().rootCommitted);
  const inc = await pub({ plan: e, previousPlan: p, previous: r1.state, sink: mem().sink });
  const ful = await pub({ plan: e, sink: mem().sink });
  ok(inc.stats.chunksReused > 0 && inc.macroDigest === ful.macroDigest);
  const p16 = await pub({ plan: mkP(16), coords: [p2(-1, 0), p2(4, 4)], sink: mem().sink });
  ok(I.validatePcgIndex(inc.macro, inc.state.pagesByPath).length === 2);
  ok(p16.stats.maxArtifactBytes <= 2_097_152 && p16.macro.pages.length === 2);
  const px = (id: string, c: readonly [number, number, number], m: number) => ({
    ...kit,
    archetypeId: id,
    proxyColor: c,
    proxyMaterialId: m,
  });
  const [red, grn, blu] = [
    px('hut', [1, 0, 0], 2),
    px('dup', [0, 1, 0], 3),
    px('hut', [0, 0, 1], 4),
  ];
  const [sA, sB, sE] = [mem(), mem(), mem()];
  const [rA, rB] = await Promise.all([
    pub({ archetypes: [red, grn], sink: sA.sink }),
    pub({ archetypes: [grn, red], sink: sB.sink }),
  ]);
  for (const r of [rA, rB]) {
    const [ht, dp] = ['hut#0', 'dup#0'].map((k) => r.archetypeRegistry.byVariantKey.get(k)!);
    ok(ht!.proxyMaterialId === 2 && ht!.proxyColor[0] === 1);
    ok(dp!.proxyMaterialId === 3 && dp!.proxyColor[1] === 1);
  }
  const hA = rA.archetypeRegistry.byVariantKey.get('hut#0')!;
  const [eP, iP] = [hA.exteriorPath, hA.interiorProps[0]!.path];
  ok(!Buffer.compare(rA.macroBytes, rB.macroBytes) && rA.stats.uniqueArchetypes === 1);
  ok(rA.stats.uniqueInteriorProps === 1 && sA.hits.get(eP) === 1 && sA.hits.get(iP) === 1);
  const [baseK, giK] = ['height,mesh,nav,sub', 'gi,height,mesh,nav,ray,sub'];
  const dA = kits.map((k) => ({
    ...k,
    proxyColor: [0.68, 0.65, 0.6] as const,
    proxyMaterialId: 1,
  }));
  const expDef = { gridRes: 16, includeGiRay: true, cellsPerPageAxis: 16, archetypes: dA };
  const [store, cNo44] = [new Map(s1.blobs), cs.slice(0, 4)];
  let prev = r1;
  const rows: readonly [Partial<W.PcgPublishOptions>, number, string, boolean?][] = [
    [{}, 5, giK],
    [expDef, 5, giK],
    [{ includeGiRay: false }, 0, baseK],
    [{ includeGiRay: true }, 0, giK],
    [{ coords: cNo44 }, 4, giK],
    [{ coords: cs }, 4, giK],
    [{ gridRes: 8 }, 0, giK],
    [{ archetypes: [blu, grn] }, 2, giK, true],
  ];
  for (const [opts, expR, expK, isPx] of rows) {
    const [curS, clnS] = [isPx ? sE : mem(), mem()];
    const [src, srcS] = isPx ? [rA, sA.blobs] : [prev, store];
    const [inc2, cln] = await Promise.all([
      pub({ ...opts, previous: src.state, previousPlan: p, sink: curS.sink }),
      pub({ ...opts, sink: clnS.sink }),
    ]);
    const pgs = I.validatePcgIndex(inc2.macro, inc2.state.pagesByPath);
    const [mP, cP] = [inc2.state.pagesByPath, cln.state.pagesByPath];
    const eqP = (i: number) =>
      !Buffer.compare(mP.get(inc2.macro.pages[i]!.path)!, cP.get(cln.macro.pages[i]!.path)!);
    const keys = pgs
      .flatMap((pg) => pg.chunks.map((c) => `${c.cx},${c.cz}`))
      .sort()
      .join('|');
    const want = (opts.coords ?? cs)
      .map(([x, z]) => `${x},${z}`)
      .sort()
      .join('|');
    const gotK = I.readPcgTile(inc2.macro, (k) => mP.get(k), 0, 0)!.artifacts.map((a) => a.kind);
    ok(inc2.stats.chunksReused === expR && !Buffer.compare(inc2.macroBytes, cln.macroBytes));
    ok(pgs.length === cln.macro.pages.length && pgs.every((_, i) => eqP(i)) && keys === want);
    ok(gotK.join(',') === expK);
    for (const pg of pgs)
      for (const r of [...pg.chunks, ...pg.hlod])
        for (const a of r.artifacts)
          ok(pcgSha256Hex((curS.blobs.get(a.path) ?? srcS.get(a.path))!) === a.digest);
    if (isPx) ok(!sE.hits.has(eP) && !sE.hits.has(iP));
    else {
      prev = inc2;
      for (const [k, v] of curS.blobs) store.set(k, v);
    }
  }
};
registerTest(run());
