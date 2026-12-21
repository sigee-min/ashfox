import assert from 'node:assert/strict';
import * as R from '../../src/compiler/world/pcg/routes';
import { solveParcelField, tileOwnedPlacements } from '../../src/compiler/world/pcg/parcels';
import { solveFoundations, type SkirtKind } from '../../src/compiler/world/pcg/foundations';
import { measureEcologyClustering, solveTileEcology } from '../../src/compiler/world/pcg/ecology';

const T = 64,
  oR = { tileSize: T },
  t0 = { tx: 0, tz: 0, tileSize: T },
  oob: string[] = [];
const s = (line: number) => ({ file: 'h.world', line, column: 1 });
const sample = (x: number, z: number): R.TerrainSample => {
  const c = Math.abs(x) < 10;
  const e = c ? -2.5 : 2 + 0.04 * Math.abs(x) + 0.1 * Math.sin(z * 0.08);
  const m = c ? 1 : 0.55 + 0.25 * Math.cos(z * 0.06);
  const sx = c ? 0 : 0.04 * Math.sign(x);
  return {
    elevation: e,
    waterLevel: c ? 0 : -10,
    flowFlux: c ? 2 : 0.1,
    moisture: m,
    sun: 0.7 + 0.2 * Math.sin(x * 0.04),
    slopeX: sx,
    slopeZ: 0,
    soilDepth: 1,
  };
};
const terr: R.TerrainField = { seed: 42, seaLevel: 0, sample };
const spy: R.TerrainField = {
  seed: 42,
  seaLevel: 0,
  sample: (x, z) => (R.inOneRing(t0, x, z) || oob.push(`${x}`), sample(x, z)),
};
const r0: R.RouteIntent = {
  id: 'main',
  priority: 10,
  waypoints: [
    [-70, 0],
    [0, 0],
    [70, 0],
  ],
  width: 4,
  source: s(1),
};
const r1: R.RouteIntent = {
  id: 'spur',
  priority: 5,
  waypoints: [
    [14, 0],
    [32, 0],
  ],
  width: 4,
  source: s(2),
};
const routes = [r0, r1];
const mkP = (id: string, role: string, priority: number, position: R.Vec2, line: number) => {
  const dry = role === 'house',
    boat = role === 'boat';
  return {
    id,
    role,
    priority,
    position,
    footprint: (boat ? [3, 6] : [6, 8]) as R.Vec2,
    facingDeg: dry ? 180 : role === 'dock' ? 90 : 0,
    access: (dry ? 'road' : boat ? 'water' : 'both') as 'road' | 'water' | 'both',
    elevationPolicy: (dry ? 'dry' : boat ? 'water_surface' : 'shore') as
      'dry' | 'shore' | 'water_surface',
    minWaterDepth: boat ? 1 : 0,
    dryMargin: boat ? 0 : 0.4,
    archetypeHint: role,
    source: s(line),
  };
};
const h0 = mkP('house_w', 'house', 10, [-28, 12], 10);
const parcels = [
  h0,
  mkP('lighthouse_e', 'lighthouse', 20, [18, -14], 11),
  mkP('dock_e', 'dock', 15, [10, 12], 12),
  mkP('boat_0', 'boat', 12, [0, 0], 13),
];
const mkR = (id: string, sk: SkirtKind[], wa = true) => ({
  archetypeId: id,
  roles: [id],
  footprintRange: [2, 12, 4, 12] as const,
  maxSlope: 0.6,
  allowedSkirts: sk,
  waterAdjacent: wa,
  priority: 1,
});
const rules = [
  mkR('house', ['none', 'plinth', 'retaining'], false),
  mkR('lighthouse', ['none', 'plinth', 'retaining', 'pilings']),
  mkR('dock', ['plinth', 'pilings']),
  mkR('boat', ['keel']),
];
const sp = { speciesId: 'pine', layer: 1, minVergeDist: 2, spacing: 3.5, canopyRadius: 1.8 };
const flora = [{ ...sp, source: s(20) }];
const rfA = R.solveRouteField(terr, routes, oR),
  rfB = R.solveRouteField(terr, [r1, r0], oR);
assert.equal(JSON.stringify(rfA.corridors), JSON.stringify(rfB.corridors));
assert.ok(
  rfA.corridors[0]!.isMacro &&
    rfA.bridges.length === 1 &&
    rfA.bridges[0]!.mid[1] >= rfA.bridges[0]!.waterLevel + 2,
);
for (const st of rfA.corridors.flatMap((c) => c.stations))
  if (!st.isBridge) assert.ok(st.y >= st.waterLevel + 0.5);
const pfA = solveParcelField(rfA, parcels);
assert.equal(
  JSON.stringify(pfA.parcels),
  JSON.stringify(solveParcelField(rfB, [...parcels].reverse()).parcels),
);
for (const it of pfA.parcels) if (it.role !== 'boat') assert.ok(it.entryDryMargin >= 0.4 - 1e-4);
const plan = solveFoundations(pfA, rules);
for (const sk of [...plan.skirts, ...plan.bridgeSkirts]) {
  assert.ok(
    sk.kind === 'keel'
      ? sk.skirtBottomY < sk.baseY
      : sk.skirtBottomY <= Math.min(...sk.perimeterDepths.map((pt) => pt.groundY)),
  );
}
const own = [-1, 0].flatMap((tx) =>
  [-1, 0].flatMap((tz) => {
    const o = tileOwnedPlacements({ tx, tz, tileSize: T }, pfA.parcels, rfA.bridges);
    return [...o.parcels.map((q) => q.id), ...o.bridges.map((b) => b.id)];
  }),
);
assert.deepEqual([...own].sort(), ['boat_0', 'dock_e', 'house_w', 'lighthouse_e', 'main:bridge:0']);
const pfSpy = solveParcelField(R.solveRouteField(spy, routes, oR), parcels);
oob.length = 0;
const veg = solveTileEcology(pfSpy, flora, t0);
assert.ok(
  oob.length === 0 &&
    veg.length > 0 &&
    veg.every((v) => {
      const sm = pfA.sample(v.position[0], v.position[2]);
      return !sm.insideParcelClearance && sm.roadInfluence === 0 && sm.rawElevation > sm.waterLevel;
    }),
);
const box = { minX: 0, maxX: T, minZ: 0, maxZ: T };
for (const seed of [1, 7, 42])
  assert.ok(
    measureEcologyClustering(solveTileEcology(pfA, flora, t0, { seed }), box).clarkEvansR < 1,
  );
const bad: (readonly [string, () => unknown, number])[] = [
  ['duplicate_id', () => R.solveRouteField(terr, [r0, r0], oR), 1],
  [
    'route_water_blocked',
    () => R.solveRouteField(terr, [{ ...r0, id: 'x', allowBridge: false, source: s(31) }], oR),
    31,
  ],
  [
    'parcel_overlap',
    () => solveParcelField(rfA, [h0, { ...h0, id: 'x', priority: 1, source: s(32) }]),
    32,
  ],
  [
    'flooded_parcel',
    () => solveParcelField(rfA, [{ ...h0, id: 'x', position: [0, 20], source: s(33) }]),
    33,
  ],
  [
    'support_radius_exceeded',
    () => solveTileEcology(pfA, [{ ...sp, spacing: 65, source: s(34) }], t0),
    34,
  ],
];
for (const [c, fn, l] of bad)
  assert.throws(
    fn,
    (e: unknown) => e instanceof R.PcgConstraintError && e.code === c && e.source.line === l,
  );
