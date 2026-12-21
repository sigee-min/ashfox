import assert from 'node:assert/strict';
import * as pf from '../../src/compiler/world/parcelFaces';
import {
  fitPoseInParcel,
  subdivideCorridorFace,
  type ParcelRecipe,
} from '../../src/compiler/world/parcelSplit';
import { assertTierPlanShapes } from '../support/villageplans';

// Split from worldlife.test.ts by settlement tier: walled cities and metropolises lay out
// the largest village plans, so they compile in their own unit.
assertTierPlanShapes('cities');

// S4 oriented corridor-face parcel contracts (one row per contract).
const [c, s] = [Math.cos((23 * Math.PI) / 180), Math.sin((23 * Math.PI) / 180)];
const rot = (x: number, z: number): pf.Pt2 => [x * c - z * s, x * s + z * c];
const poly = (id: string, pts: readonly pf.Pt2[]) =>
  pts.map((a, i) => ({ id: `${id}${i}`, a, b: pts[(i + 1) % pts.length]!, width: 0 }));
const outer = [rot(0, 0), rot(48, 0), rot(48, 22), rot(24, 22), rot(24, 44), rot(0, 44)];
const hole = [rot(8, 8), rot(16, 8), rot(16, 16), rot(8, 16)];
const segs = [
  ...poly('o', outer),
  { id: 'dup', a: outer[0]!, b: outer[1]!, width: 0 },
  { id: 'spur', a: rot(48, 10), b: rot(58, 10) },
  { id: 'br', a: rot(10, -4), b: rot(34, 48), kind: 'bridge' as const, level: 1, width: 4 },
];
const ext = pf.extractCorridorFaces(segs, {
  protectedAreas: [{ id: 'h', ring: hole, kind: 'hole' }],
  source: 's4.ashfox',
});
const rev = pf.extractCorridorFaces([...segs].reverse(), {
  protectedAreas: [{ id: 'h', ring: [...hole].reverse(), kind: 'hole' }],
});
const face = ext.faces[0]!;
assert.equal(ext.faces.length, 1);
assert.equal(ext.crossings.length, 2);
assert.ok(ext.danglingEdges.includes('spur') && ext.mergedCoincidentCount >= 1);
assert.ok(face.holes.length === 1 && pf.ringArea(face.outer) > face.area);
assert.ok(rev.faces[0]!.id === face.id && Math.abs(rev.faces[0]!.area - face.area) < 1e-6);
const base = {
  axisWeights: [1.3, 1] as const,
  spacing: 1,
  setbacks: [1, 0.5, 1] as const,
  parcelArea: [60, 260] as const,
  frontageBounds: [5, 36] as const,
  uses: ['civic', 'garden', 'dwelling'],
  contourBias: 0.4,
  seed: 42,
  slopeAt: () => [0.2, 0.1] as const,
};
const onSeg = (p: pf.Pt2, a: pf.Pt2, b: pf.Pt2, tol = 1e-3): boolean => {
  const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
  const len = Math.hypot(dx, dz);
  const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / (len * len);
  const cr = Math.abs(dx * (p[1] - a[1]) - dz * (p[0] - a[0]));
  return len > tol && cr <= tol * len && t >= -tol / len && t <= 1 + tol / len;
};
const checkSub = (f: pf.CorridorFace, rec: Omit<ParcelRecipe, 'mode'>) =>
  (['obb', 'grid', 'voronoi'] as const).map((mode) => {
    const res = subdivideCorridorFace(f, { ...rec, mode });
    const [minA, maxA] = rec.parcelArea;
    const [minF, maxF] = rec.frontageBounds;
    assert.ok(res.parcels.length > 0 && res.accounting.delta <= 1e-2, mode);
    res.parcels.forEach((p, i) => {
      const a = pf.ringArea(p.outer);
      const [e0, e1] = p.frontageEdge;
      const fl = Math.hypot(e1[0] - e0[0], e1[1] - e0[1]);
      const bs = f.boundarySegments.find(
        (s) =>
          s.sources[0]?.parentId === p.entryEdgeId &&
          s.sources[0]?.segmentId === p.entrySegmentId &&
          onSeg(p.entryPoint, s.a, s.b),
      );
      const idOk =
        bs &&
        p.entryKind === bs.kind &&
        p.entryStreetId === (bs.kind === 'surface' ? p.entryEdgeId : null);
      const bOk =
        Math.abs(a - p.area) < 1e-4 &&
        Math.abs(fl - p.frontageLength) < 1e-4 &&
        a >= minA - 1e-4 &&
        a <= maxA + 1e-4 &&
        fl >= minF - 1e-3 &&
        fl <= maxF + 1e-3;
      const gOk =
        rec.uses.includes(p.useTag) &&
        pf.pointInRing(p.entryPoint, p.outer, 1e-3) &&
        res.parcels
          .slice(i + 1)
          .every((q) => !pf.intersectConvexPolygons(p.outer, q.outer, 1e-3).length);
      assert.ok(idOk && bOk && gOk, mode);
    });
    return res;
  });
const runs = checkSub(face, base).map((res) => {
  const ps = res.parcels;
  assert.ok(ps.some((p) => p.frontageAngleDeg % 90 > 2 && p.frontageAngleDeg % 90 < 88));
  const fit = ps.map((p) => fitPoseInParcel(p, [5, 4], [0.5, 0.5, 0.5])).find(Boolean)!;
  const host = ps.find((p) => p.entryPoint === fit.entryPoint)!;
  assert.ok(
    fit.entryDistanceM >= 0.5 && fit.corners.every((pt) => pf.pointInRing(pt, host.outer, 1e-3)),
  );
  assert.equal(fitPoseInParcel(ps[0]!, [5, 4], [20, 20, 20]), null);
  return ps.map((p) => p.id).join(',');
});
assert.equal(new Set(runs).size, 3);
// Issue #3323: 40m square (normal & reversed), prefix-overlapping IDs, boundary vs street, setback.
const sq: pf.Pt2[] = [
  [0, 0],
  [40, 0],
  [40, 40],
  [0, 40],
];
const sqBase: Omit<ParcelRecipe, 'mode'> = {
  ...base,
  axisWeights: [1, 1],
  setbacks: [0, 0, 0],
  parcelArea: [60, 110],
  frontageBounds: [5, 9],
  uses: ['a'],
  contourBias: 0,
};
const mkSq = (ids: readonly string[], width = 0, bIdx = -1) =>
  ids.map((id, i) => ({
    id: `${id}_0`,
    parentId: id,
    a: sq[i]!,
    b: sq[(i + 1) % 4]!,
    width,
    kind: i === bIdx ? ('boundary' as const) : ('surface' as const),
  }));
const sqRows: [pf.CorridorSegmentInput[], number, typeof sqBase, (string | null)[]][] = [
  [mkSq(['south', 'east', 'north', 'west']), 0, sqBase, ['east', 'north', 'south', 'west']],
  [
    mkSq(['main', 'main_east', 'boundary_0', 'main_west'], 0, 2),
    0,
    sqBase,
    ['main', 'main_east', 'main_west', null],
  ],
  [
    mkSq(['south', 'east', 'north', 'west'], 4),
    2,
    { ...sqBase, setbacks: [2, 0, 0], parcelArea: [40, 140], frontageBounds: [5, 12] },
    ['east', 'north', 'south', 'west'],
  ],
];
for (const [ss, sb, rec, exp] of sqRows) {
  const fwd = checkSub(pf.extractCorridorFaces(ss, { setbackM: sb }).faces[0]!, rec);
  const bwd = checkSub(pf.extractCorridorFaces([...ss].reverse(), { setbackM: sb }).faces[0]!, rec);
  assert.deepEqual(
    bwd.map((r) => r.parcels.map((p) => [p.id, p.entryStreetId])),
    fwd.map((r) => r.parcels.map((p) => [p.id, p.entryStreetId])),
  );
  assert.ok(exp.every((id) => fwd[1]!.parcels.some((p) => p.entryStreetId === id)));
  assert.ok(
    fwd.every(
      (r) =>
        r.residuals.length > 0 &&
        r.parcels.every((p) => p.entryEdgeId !== 'boundary_0' || p.entryKind === 'boundary'),
    ),
  );
}
const gid = (contourBias: number, axisWeights: readonly [number, number]) =>
  subdivideCorridorFace(face, { ...base, mode: 'grid', contourBias, axisWeights }).parcels.map(
    (p) => p.id,
  );
assert.notDeepEqual(gid(0, [1, 1]), gid(1, [1, 1]));
assert.deepEqual(gid(0, [1, 1]), gid(0, [1, 1]));
const slim = pf.extractCorridorFaces(poly('t', [rot(0, 0), rot(10, 0), rot(10, 3), rot(0, 3)]))
  .faces[0]!;
const tiny = subdivideCorridorFace(slim, { ...base, mode: 'obb' });
assert.ok(!tiny.parcels.length && tiny.residuals.length > 0 && tiny.accounting.delta <= 1e-2);
assert.ok(Math.abs(tiny.accounting.residualArea - 30) < 1e-3);
assert.throws(
  () => pf.extractCorridorFaces([{ id: 'b', a: [NaN, 0], b: [1, 0] }], { source: 'bad.ashfox' }),
  /bad\.ashfox/,
);
// Issue #3362: independent setbacks, whole-envelope containment, and convex-CCW precondition.
const pBase = subdivideCorridorFace(face, { ...base, mode: 'obb' }).parcels[0]!;
const pts = (...ns: number[]): pf.Pt2[] =>
  Array.from({ length: ns.length / 2 }, (_, i) => [ns[i * 2]!, ns[i * 2 + 1]!]);
const mkP = (outer: readonly pf.Pt2[], entryPoint: pf.Pt2, inwardNormal: pf.Pt2, fl: number) => ({
  ...pBase,
  outer,
  frontageLength: fl,
  inwardNormal,
  entryPoint,
  obb: { center: [5, 3] as const, width: fl, depth: 6, angleDeg: 0 },
});
const rect = mkP(pts(0, 0, 10, 0, 10, 6, 0, 6), [5, 0], [0, 1], 10);
const rRect = mkP(
  pts(0, 0, 10, 0, 10, 6, 0, 6).map(([x, z]) => rot(x, z)),
  rot(5, 0),
  rot(0, 1),
  10,
);
const slant = mkP(pts(0, 0, 6, 0, 10, 6, 0, 6), [4, 0], [0, 1], 6);
const fitCases: [typeof rect, readonly [number, number, number], number | null][] = [
  [rect, [1, 0, 2], null],
  [rect, [1, 0.1, 2], null],
  [rect, [1, 0.1, 1], 1],
  [rect, [1, 0, 1], 1],
  [rect, [0, 0, 0], 0],
  [rRect, [0, 0, 0], 0],
  [slant, [1, 0.5, 0], 2],
];
for (const [p, sb, exp] of fitCases) {
  assert.equal(fitPoseInParcel(p, [4, 4], sb)?.entryDistanceM ?? null, exp, JSON.stringify(sb));
}
const notch = mkP(pts(0, 0, 10, 0, 10, 6, 6, 6, 6, 3, 4, 3, 4, 6, 0, 6), [5, 0], [0, 1], 10);
assert.throws(() => fitPoseInParcel(notch, [4, 4], [1, 0, 0]), /convex CCW/);
console.log('worldlife city plan tests ok');
