import assert from 'node:assert/strict';
import * as R from '../../src/compiler/world/pcg/routes';
import * as P from '../../src/compiler/world/pcg/parcels';
import * as F from '../../src/compiler/world/pcg/foundations';
import * as E from '../../src/compiler/world/pcg/ecology';

const T = 64;
const t0 = { tx: 0, tz: 0, tileSize: T };
const J = JSON.stringify;
const src = (line: number) => ({ file: 'h.world', line, column: 1 });
const pt = (x: number, z: number) => [x, z] as const;
const sm = (x: number, z: number) => {
  const c = Math.abs(x) < 10;
  const e = c ? -2.5 : 2 + 0.04 * Math.abs(x) + 0.1 * Math.sin(z * 0.08);
  const [m, s] = [c ? 1 : 0.55 + 0.25 * Math.cos(z * 0.06), 0.7 + 0.2 * Math.sin(x * 0.04)];
  const [w, f, sx] = c ? [0, 2, 0] : [-10, 0.1, 0.04 * Math.sign(x)];
  const a = { elevation: e, waterLevel: w, flowFlux: f, moisture: m, sun: s };
  return { ...a, slopeX: sx, slopeZ: 0, soilDepth: 1 };
};
const oob: number[] = [];
const terr = { seed: 42, seaLevel: 0, sample: sm };
const inR = (x: number, z: number) => Math.min(x, z) >= -T && Math.max(x, z) <= 2 * T;
const spy = { ...terr, sample: (x: number, z: number) => (inR(x, z) || oob.push(x), sm(x, z)) };
const w0 = [pt(-70, 0), pt(0, 0), pt(70, 0)];
const r0 = { id: 'main', priority: 10, waypoints: w0, width: 4, source: src(1) };
const r1 = { id: 'spur', priority: 5, waypoints: [pt(14, 0), pt(32, 0)], width: 4, source: src(2) };
const f0 = { footprint: pt(6, 8), facingDeg: 0, minWaterDepth: 0, dryMargin: 0.4 };
const mS = { ...f0, access: 'both' as const, elevationPolicy: 'shore' as const };
const mH = { ...f0, facingDeg: 180, access: 'road' as const, elevationPolicy: 'dry' as const };
const mB = { footprint: pt(3, 6), facingDeg: 0, minWaterDepth: 1, dryMargin: 0 };
const mW = { ...mB, access: 'water' as const, elevationPolicy: 'water_surface' as const };
const mk = (id: string, role: string, p: number, q: R.Vec2, l: number) =>
  Object.assign({ id, role, priority: p, position: q }, { archetypeHint: role, source: src(l) });
const ps: P.ParcelIntent[] = [
  { ...mH, ...mk('house_w', 'house', 10, pt(-28, 12), 10) },
  { ...mS, ...mk('lighthouse_e', 'lighthouse', 20, pt(18, -14), 11) },
  { ...mS, ...mk('dock_e', 'dock', 15, pt(10, 12), 12), facingDeg: 90 },
  { ...mW, ...mk('boat_0', 'boat', 12, pt(0, 0), 13) },
];
const rfA = R.solveRouteField(terr, [r0, r1], { tileSize: T });
const rfB = R.solveRouteField(terr, [r1, r0], { tileSize: T });
assert.equal(J(rfA.corridors), J(rfB.corridors));
const b0 = rfA.bridges[0]!;
assert.ok(rfA.corridors[0]!.isMacro && rfA.bridges.length === 1 && b0.mid[1] >= b0.waterLevel + 2);
for (const k of rfA.corridors.flatMap((c) => c.stations))
  assert.ok(Math.abs(k.grade) <= 0.25 + 1e-6 && (k.isBridge || k.y >= k.waterLevel + 0.5));
const pfA = P.solveParcelField(rfA, ps);
assert.equal(J(pfA.parcels), J(P.solveParcelField(rfB, [...ps].reverse()).parcels));
assert.ok(pfA.parcels.every((p) => p.role === 'boat' || p.entryDryMargin >= 0.4 - 1e-4));
const rd = { footprintRange: [2, 12, 4, 12] as const, maxSlope: 0.6, priority: 1 };
const lSk: F.SkirtKind[] = ['none', 'plinth', 'retaining', 'pilings'];
const rw = { ...rd, waterAdjacent: true };
const rules: F.ArchetypeRule[] = [
  { ...rd, archetypeId: 'house', roles: ['house'], allowedSkirts: ['none', 'plinth', 'retaining'] },
  { ...rw, archetypeId: 'lighthouse', roles: ['lighthouse'], allowedSkirts: lSk },
  { ...rw, archetypeId: 'dock', roles: ['dock'], allowedSkirts: ['plinth', 'pilings'] },
  { ...rw, archetypeId: 'boat', roles: ['boat'], allowedSkirts: ['keel'] },
];
const plan = F.solveFoundations(pfA, rules);
const skOk = (k: F.SkirtDescriptor, n: number) =>
  k.perimeterDepths.length === n &&
  (k.kind === 'keel'
    ? k.skirtBottomY < k.baseY
    : k.skirtBottomY <= Math.min(...k.perimeterDepths.map((q) => q.groundY)));
assert.ok(plan.skirts.every((k) => skOk(k, 9)) && plan.bridgeSkirts.every((k) => skOk(k, 3)));
const own = [-1, 0].flatMap((tx) => [-1, 0].map((tz) => ({ tx, tz, tileSize: T })));
const ow = (t: R.TileAddress) => P.tileOwnedPlacements(t, pfA.parcels, rfA.bridges);
const ids = own.flatMap((t) => [...ow(t).parcels, ...ow(t).bridges].map((q) => q.id));
assert.deepEqual(ids.sort(), ['boat_0', 'dock_e', 'house_w', 'lighthouse_e', 'main:bridge:0']);
const sp = { speciesId: 'pine', layer: 1, minVergeDist: 2, spacing: 3.5, canopyRadius: 1.8 };
const fl = [{ ...sp, source: src(20) }];
const pfS = P.solveParcelField(R.solveRouteField(spy, [r0, r1], { tileSize: T }), ps);
oob.length = 0;
const veg = E.solveTileEcology(pfS, fl, t0);
assert.equal(J(veg), J(E.solveTileEcology(pfA, fl, t0)));
const okV = (v: E.VegetationPlacement) => {
  const q = pfA.sample(v.position[0], v.position[2]);
  return !q.insideParcelClearance && q.roadInfluence === 0 && q.rawElevation > q.waterLevel;
};
assert.ok(!oob.length && veg.length > 0 && veg.every(okV));
const bx = { minX: 0, maxX: T, minZ: 0, maxZ: T };
const cl = (seed: number) =>
  E.measureEcologyClustering(E.solveTileEcology(pfA, fl, t0, { seed }), bx).clarkEvansR;
for (const seed of [1, 7, 42]) assert.ok(cl(seed) < 1);
const h0 = ps[0]!,
  bR = { ...r0, id: 'x', allowBridge: false, source: src(31) },
  bS = { ...sp, spacing: 65, source: src(34) };
const bP = (p: number, q: R.Vec2, l: number) =>
  Object.assign({}, h0, { id: 'x', priority: p, position: q, source: src(l) });
const bad = [
  ['duplicate_id', () => R.solveRouteField(terr, [r0, r0], { tileSize: T }), 1],
  ['route_water_blocked', () => R.solveRouteField(terr, [bR], { tileSize: T }), 31],
  ['parcel_overlap', () => P.solveParcelField(rfA, [h0, bP(1, h0.position, 32)]), 32],
  ['flooded_parcel', () => P.solveParcelField(rfA, [bP(10, pt(0, 20), 33)]), 33],
  ['support_radius_exceeded', () => E.solveTileEcology(pfA, [bS], t0), 34],
] as const;
const okE = (c: string, l: number) => (e: unknown) =>
  e instanceof R.PcgConstraintError && e.code === c && e.source.line === l;
for (const [c, fn, l] of bad) assert.throws(fn, okE(c, l));
