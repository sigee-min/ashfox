import assert from 'node:assert/strict';
import { ART_DIRECTION_VECTORS } from '../../../../packages/library/sdk/spec/artDirection';
import {
  evaluateMacroColor,
  type PcgFieldSample,
} from '../../src/export/targets/gltf/world/pcg/weathering';

const base: PcgFieldSample = {
  height: 10,
  waterLevel: 10,
  slope: 0,
  curvature: 0,
  moisture: 0,
  flow: 0,
  exposure: 1,
  sediment: 0,
  materialId: 11,
  albedo: [0.42, 0.42, 0.4],
  roughness: 0.85,
};
const ev = (ov: Partial<PcgFieldSample> = {}) => evaluateMacroColor({ ...base, ...ov });
const lum = (c: readonly [number, number, number]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const { tolerances, wetWallStoneAlbedo, wetWallStoneRoughness } =
  ART_DIRECTION_VECTORS.expectedWire;
const dists = [0, 0.25, 0.5, 0.99, 1, 1.01] as const;
const rows = [
  (d: number) => ({ supportHeight: 10, height: 10 + d, moisture: 1, hasWater: false }),
  (d: number) => ({ supportHeight: 260, height: 260 + d, moisture: 1, hasWater: false }),
  (d: number) => ({ supportHeight: 10.5, height: 10.5 + d, moisture: 1, hasWater: false }),
  (d: number) => ({ hasWater: true, waterLevel: 4, height: 4 + d }),
].map((p) => dists.map((d) => ev(p(d))));
for (const r of rows) {
  assert.ok(r[0]!.wetMask === 1 && r[0]!.wetMask > r[1]!.wetMask && r[1]!.wetMask > r[2]!.wetMask);
  assert.ok(r[2]!.wetMask > r[3]!.wetMask && r[3]!.wetMask > 0 && !r[4]!.wetMask && !r[5]!.wetMask);
  assert.ok(lum(r[0]!.albedo) < lum(r[2]!.albedo) && lum(r[4]!.albedo) === lum(base.albedo));
  assert.ok(r[0]!.roughness < r[2]!.roughness && r[4]!.roughness === 0.85);
  for (let i = 1; i < dists.length; i += 1)
    assert.ok(Math.abs((r[i]!.wetMask - r[i - 1]!.wetMask) / (dists[i]! - dists[i - 1]!)) <= 1.55);
}
for (let i = 0; i < dists.length; i += 1)
  assert.ok(Math.abs(rows[0]![i]!.wetMask - rows[1]![i]!.wetMask) <= tolerances.float);
assert.ok(
  rows[3]![0]!.albedo.every((c, j) => Math.abs(c - wetWallStoneAlbedo[j]!) <= tolerances.float),
);
assert.equal(rows[3]![0]!.roughness, wetWallStoneRoughness);
const cases: readonly [Partial<PcgFieldSample>, boolean][] = [
  [{}, true],
  [{ hasWater: false, waterLevel: 99, height: 0.2 }, true],
  [{ overheadShelter: 1, rain: 1, exposure: 0.2 }, true],
  [{ normal: [0, -1, 0], rain: 1, dripEdge: 1 }, true],
  [{ receptivity: 0, hasWater: true, waterLevel: 4, height: 4 }, true],
  [{ surfaceState: 'glass', hasWater: true, waterLevel: 4, height: 4 }, true],
  [{ surfaceState: 'water', hasWater: true, waterLevel: 4, height: 4 }, true],
];
for (const [ov, isDry] of cases) {
  const got = ev(ov);
  assert.deepEqual([got.wetMask === 0, got.albedo, got.roughness], [isDry, base.albedo, 0.85]);
}
assert.ok(
  ev({ normal: [1, 0, 0], rain: 1, drainage: 0.2 }).weathering.rain >
    ev({ normal: [1, 0, 0], rain: 1, drainage: 0.8 }).weathering.rain,
);
const drip = ev({ dripEdge: 1, rain: 0, overheadShelter: 0 });
assert.ok(drip.weathering.drip === 1 && drip.weathering.rain === 0 && drip.wetMask === 1);
const wear = ev({ curvature: 0.65 });
assert.ok(
  wear.weathering.wear === 1 && wear.wetMask === 0 && lum(wear.albedo) === lum(base.albedo),
);
assert.equal(ev({ affinity: 0, flow: 0.8, rain: 0.8 }).weathering.puddle, 0);
const sub = ev({ hasWater: true, waterLevel: 6, height: 4.5 });
assert.deepEqual(
  [sub.weathering.underwater, sub.weathering.underwaterDepthM, sub.wetMask],
  [true, 1.5, 1],
);
assert.throws(() => ev({ supportHeight: Number.NaN }));
