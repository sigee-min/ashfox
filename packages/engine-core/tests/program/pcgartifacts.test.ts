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
const sk: W.PcgArchetypeSocket[] = [
  { id: 'd', position: [0, 0, 2], normal: [0, 0, 1], kind: 'door' },
];
const pr = [{ id: 'h', maxDistanceM: 32, mesh: tri(0.5) }];
const k0 = { archetypeId: 'hut', variantId: 0, exterior: tri(2), interiorProps: pr, sockets: sk };
const kit: W.PcgArchetypeSource = { ...k0, boundsMin: [-2, 0, -2], boundsMax: [2, 4, 2] };
const l0 = { role: 'house', priority: 10, footprint: p2(6, 6), setback: 1, padFalloff: 2 };
const l1 = { maxSlope: 1.5, access: 'any' as const, maxRoadDist: 64, maxWaterDist: 64 };
const l2 = { elevationPolicy: 'dry' as const, archetypeHint: 'hut', source: s2 };
const lot = (id: string, x: number, z: number, facingDeg = 0): W.ParcelIntent =>
  Object.assign({ id, position: p2(x, z), facingDeg }, l0, l1, l2);
const r0 = { archetypeId: 'hut', roles: ['house'], maxSlope: 1.5, priority: 1 };
const r1: W.ArchetypeRule = Object.assign(r0, {
  footprintRange: [2, 12, 2, 12] as const,
  allowedSkirts: ['none', 'plinth'] as W.SkirtKind[],
});
const rt0 = { id: 'rd', priority: 5, width: 4, maxCut: 24, maxFill: 24, allowBridge: true };
const rt: W.RouteIntent = { ...rt0, waypoints: [p2(-96, 0), p2(96, 0)], source: s2 };
const cv0 = { id: 'c0', ownerCell: p2(0, 0), entrance: [24, 4, 24] as const, exit: null };
const cv1 = { radius: 10, height: 4, waterLevel: -4, lighting: 'torch', chambers: 1, branches: 0 };
const cv: W.PcgCaveRegion = { ...cv0, ...cv1, minX: 14, maxX: 34, minZ: 14, maxZ: 34 };
const ft: W.PcgFeatureSpec[] = [{ kind: 'delta', cx: -20, cz: -12, radius: 48, relief: 14 }];
const mkP = (km: number, dx = 0): W.PcgRegionPlan => {
  const [h, cs] = [(km * 1000) / 2, Math.max(16, (km * 1000) / 64)];
  const m0 = { seed: 707, cellSize: 8, seaLevel: 0, baseElevation: 6, noiseAmp: 1.5 };
  const m1 = { extentMinX: -h, extentMinZ: -h, extentMaxX: h, extentMaxZ: h, coarseStep: cs };
  const cfg = { seed: 707, cellSize: 8, tileCells: 8, halo: 1, seaLevel: 0 };
  const ps = [lot('a', -4 + dx, 12, 90), lot('b', 8, 12), lot('f', 272, 272)];
  const a = { worldId: `w${km}`, macroSpec: { ...m0, ...m1, features: ft }, tileConfig: cfg };
  const b = { routes: [rt], caves: [cv], parcels: ps, species: [], archetypes: [r1] };
  return W.createPcgRegionPlan({ ...a, ...b });
};
const mem = (ms = 0, fail = -1) => {
  const [blobs, w] = [
    new Map<string, Uint8Array>(),
    { root: undefined as Uint8Array | undefined, n: 0 },
  ];
  const write: W.PcgArtifactSink['write'] = async (p, b) => {
    if (w.n++ === fail) throw new Error('disk_fail');
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    blobs.set(p, b.slice());
  };
  const commitRoot: W.PcgArtifactSink['commitRoot'] = async (p, b) =>
    void (blobs.set(p, b.slice()), (w.root = b.slice()));
  return { sink: { write, commitRoot }, blobs, root: () => w.root };
};
const role = (b: Uint8Array) =>
  JSON.parse(
    new TextDecoder().decode(
      b.subarray(20, 20 + new DataView(b.buffer, b.byteOffset).getUint32(12, true)),
    ),
  ).nodes[0].extras.ashfoxRole;
const run = async (): Promise<void> => {
  const cs = [p2(-1, 0), p2(0, 0), p2(1, 0), p2(0, 1), p2(4, 4)];
  const [p, s1, sN, kits] = [mkP(4), mem(), mem(1), [kit, { ...kit, archetypeId: 'dup' }]];
  const pub = (o: Partial<W.PcgPublishOptions> & { sink: W.PcgArtifactSink }) =>
    W.publishPcgRegion({ plan: p, coords: cs, archetypes: kits, ...o });
  const r1p = await pub({ maxWorkers: 1, sink: s1.sink });
  const rNp = await pub({ coords: [...cs].reverse(), maxWorkers: 4, sink: sN.sink });
  ok(!Buffer.compare(r1p.macroBytes, rNp.macroBytes) && r1p.stats.uniqueArchetypes === 1);
  ok(r1p.stats.uniqueInteriorProps === 1 && r1p.stats.maxArtifactBytes <= 2_097_152);
  const [pay, bp] = [new Uint8Array(64).fill(7), W.createCreditBoundedSink(mem(5).sink, 100)];
  await Promise.all(['a', 'b', 'c'].map((k) => bp.write(`${k}.bin`, pay, pcgSha256Hex(pay))));
  ok(bp.stats().peakInFlightBytes <= 100 && bp.stats().peakBackpressureWaits >= 1);
  const ch = I.readPcgTile(r1p.macro, (k) => s1.blobs.get(k), 0, 0)!;
  const g = (k: string) => s1.blobs.get(ch.artifacts.find((a) => a.kind === k)!.path)!;
  const mn = Math.floor(ch.boundsMin[1]);
  const hf: M.WorldHeightBinFormat = {
    layout: M.WORLD_HEIGHT_BIN_LAYOUT,
    samplesPerAxis: 9,
    spacing: 8,
    decodeMin: mn,
    decodeMax: mn + 64,
  };
  ok(role(g('mesh')) === 'terrain' && M.decodeWorldHeightBin(g('height'), hf).heights.length);
  ok(typeof W.decodePcgNavWalkable(g('nav'), 9, 0, 0) === 'boolean');
  ok(G.decodeVoxelGiPayload(g('gi'), { cx: 0, cz: 0 }).length === 1);
  ok(
    !G.decodeVoxelRayPayload(g('ray'), { cx: 0, cz: 0 }).cx && readAsubSubData(g('sub'), (c) => c),
  );
  const pA = I.readPcgTile(r1p.macro, (k) => s1.blobs.get(k), -1, 0)!.placements[0]!;
  const ar = r1p.archetypeRegistry.byHash.get(pA.archetypeHash)!;
  const wD = W.resolvePlacementSocketWorld(pA, 64, sk[0]!).position[0];
  ok(pA.interiorPropsRefs.length === 1 && pA.collision.boundsMin[1] <= -pA.skirt);
  ok(Math.abs(wD - (-64 + pA.localTransform.position[0] + 2)) < 1e-4);
  ok(
    role(ar.exteriorGlb) === 'structure_exterior' &&
      role(ar.interiorProps[0]!.glb) === 'interior_props',
  );
  for (const b of [
    ['mesh', 'height'],
    ['mesh', 'height', 'nav', 'gi'],
  ] as PcgArtifactKind[][])
    assert.throws(() => W.validatePcgArtifactSet(new Set(b), true, 'x'));
  const [fS, aS, ac, e] = [mem(0, 1), mem(), new AbortController(), mkP(4, 2)];
  ac.abort(new Error('cancel'));
  await assert.rejects(() => pub({ sink: fS.sink }), /disk_fail/);
  await assert.rejects(() => pub({ signal: ac.signal, sink: aS.sink }), /cancel/);
  await assert.rejects(async () => bp.write('x.bin', pay, '0'.repeat(64)), /digest/);
  ok(!fS.root() && !aS.root() && !bp.stats().rootCommitted);
  const inc = await pub({ plan: e, previousPlan: p, previous: r1p.state, sink: mem().sink });
  const ful = await pub({ plan: e, sink: mem().sink });
  ok(inc.stats.chunksReused > 0 && inc.macroDigest === ful.macroDigest);
  const p16 = await pub({ plan: mkP(16), coords: [p2(-1, 0), p2(4, 4)], sink: mem().sink });
  const loc = I.locatePcgPage(r1p.macro, 0, 0)!;
  ok(I.validatePcgIndex(inc.macro, inc.state.pagesByPath).length === 2);
  ok(
    p16.stats.maxArtifactBytes <= 2_097_152 &&
      p16.macro.pages.length === 2 &&
      !I.decodePcgPageBytes(s1.blobs.get(loc.path)!, r1p.macro, loc).px,
  );
};
registerTest(run());
