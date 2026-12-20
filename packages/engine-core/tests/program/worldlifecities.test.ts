import assert from 'node:assert/strict';
import * as pf from '../../src/compiler/world/parcelFaces';
import { fitPoseInParcel, subdivideCorridorFace } from '../../src/compiler/world/parcelSplit';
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
const runs = (['obb', 'grid', 'voronoi'] as const).map((mode) => {
  const res = subdivideCorridorFace(face, { ...base, mode });
  const ps = res.parcels;
  assert.ok(ps.length > 0 && res.accounting.delta <= 1e-2, mode);
  assert.ok(ps.some((p) => p.frontageAngleDeg % 90 > 2 && p.frontageAngleDeg % 90 < 88));
  assert.ok(
    ps.every(
      (p, i) =>
        p.area > 0 &&
        base.uses.includes(p.useTag) &&
        pf.pointInRing(p.entryPoint, p.outer, 1e-3) &&
        ps.slice(i + 1).every((q) => !pf.intersectConvexPolygons(p.outer, q.outer, 1e-3).length),
    ),
  );
  const fit = ps.map((p) => fitPoseInParcel(p, [5, 4], [0.5, 0.5, 0.5])).find(Boolean)!;
  const host = ps.find((p) => p.entryPoint === fit.entryPoint)!;
  assert.ok(
    fit.entryDistanceM >= 0.5 && fit.corners.every((pt) => pf.pointInRing(pt, host.outer, 1e-3)),
  );
  assert.equal(fitPoseInParcel(ps[0]!, [5, 4], [20, 20, 20]), null);
  return ps.map((p) => p.id).join(',');
});
assert.equal(new Set(runs).size, 3);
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
console.log('worldlife city plan tests ok');
