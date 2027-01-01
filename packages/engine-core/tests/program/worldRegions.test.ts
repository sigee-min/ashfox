import assert from 'node:assert/strict';
import { terrainRing, nearestSection } from '../../src/math/terrainMask';
import { projectSegment } from '../../src/math/terrainAxis';
import { regionalTile } from '../../src/compiler/world/regional';
import { resolveTerrain, sampleZone } from '../../src/compiler/world/regional/terrain';
import { FieldWork, volumeNoise } from '../../src/compiler/world/regional/volume';
import { createHash } from 'node:crypto';
import { readRegionalWorld } from '../../src/compiler/directory/regionalWorld';
import { regionalSource } from '../../../sdk/tests/support/regionalworld';
import * as R from '../../src/compiler/world/regions';

const r0: R.RegionRevision = { number: 0, edits: [] };
type Args = [string, number, number, number, number, ...R.RegionLandform[]];
const mk = ([id, bm, s, sea, rel, ...landforms]: Args): R.RegionTerrainSpec => ({
  ...{ id, blockMeters: bm, widthMeters: s, depthMeters: s, seaLevelMeters: sea },
  ...{ baseElevationMeters: 10, reliefMeters: rel, maxBuildSlopeTicks: 2, landforms },
});
const lf = (kind: 'basin' | 'ridge', r: number, d: number, wet = true): R.RegionLandform => ({
  ...{ kind, xMeters: 0, zMeters: 0, radiusMeters: r, deltaMeters: d, retainWater: wet },
});
const bs = mk(['b', 1, 512, -20, 12, lf('basin', 140, 16)]);
const rg = mk(['r', 1, 256, -20, 10, lf('ridge', 64, 12)]);
const hf = mk(['h', 0.5, 128, -20, 10, lf('basin', 40, 12)]);
const eq = (a: R.RegionTile, b: R.RegionTile) => {
  assert.deepEqual([a.heights, a.waterLevelTicks, a.flow], [b.heights, b.waterLevelTicks, b.flow]);
  assert.deepEqual([a.waterDistance, a.slope], [b.waterDistance, b.slope]);
  assert.deepEqual([a.waterKind, a.waterRoots], [b.waterKind, b.waterRoots]);
  assert.deepEqual([a.streamAxis, a.buildable], [b.streamAxis, b.buildable]);
};
for (const blockMeters of [0, -1, 3, 7, 128, Number.NaN])
  assert.throws(() => R.normalizeTerrain({ ...mk(['f', 1, 128, -20, 0]), blockMeters }));
assert.deepEqual(R.tileOfBlock(-65, -1, 64), { tx: -2, tz: -1 });
assert.throws(() => R.region(17, mk(['f', 1, 128, -20, 0]), { tx: 10, tz: 0 }, r0));
const corner = (rev: R.RegionRevision) => R.region(17, bs, { tx: -1, tz: -1 }, rev);
eq(corner(r0), corner({ number: 9, edits: [] }));
const check = (seed: number, spec: R.RegionTerrainSpec, rev: R.RegionRevision, band = 16) => {
  const n = R.normalizeTerrain(spec);
  const T = n.tileBlocks;
  const W = (n.maxTx - n.minTx) * T;
  const D = (n.maxTz - n.minTz) * T;
  const summary = R.buildCatchmentSummary(seed, n, rev.edits);
  const un = Array.from({ length: (W / T) * (D / T) }, (_, i) => {
    const tile = { tx: n.minTx + (i % (W / T)), tz: n.minTz + Math.floor((i * T) / W) };
    return R.region(seed, spec, tile, rev, summary, band);
  });
  const one = (t: R.SignedTile) => R.region(seed, spec, t, rev, undefined, band);
  const rv = [...un].reverse().map((t) => one(t.tile));
  const [S, N] = [new Uint16Array(W * D), new Uint16Array(W * D)];
  const [H, K, L] = [new Int32Array(W * D), new Uint8Array(W * D), new Int32Array(W * D)];
  const lakes = new Map(summary.lakes.map((l) => [`${l.outletCell.x},${l.outletCell.z}`, l]));
  un.forEach((t, i) => {
    eq(one(t.tile), t);
    eq(rv[un.length - 1 - i]!, t);
    for (let j = 0; j < T * T; j += 1) {
      const g = (t.minZ + ((j / T) | 0) - n.minTz * T) * W + t.minX + (j % T) - n.minTx * T;
      [H[g], K[g], L[g]] = [t.heights[j]!, t.waterKind[j]!, t.waterLevelTicks[j]!];
      [S[g], N[g]] = [t.slope[j]!, t.waterDistance[j]!];
      if (K[g] !== R.WATER_LAKE) continue;
      const [root, { nx, stepBlocks }] = [t.waterRoots[j]!, summary];
      const x = summary.originX + (root % nx) * stepBlocks;
      const z = summary.originZ + Math.floor(root / nx) * stepBlocks;
      assert.equal(L[g], lakes.get(`${x},${z}`)?.levelTicks);
    }
  });
  const ds = [1, -1, W, -W];
  const inside = (g: number, d: number) =>
    d === 1 || d === -1 ? (g % W) + d >= 0 && (g % W) + d < W : g + d >= 0 && g + d < W * D;
  const far = Uint16Array.from(K, (k) => (k ? 0 : R.NO_WATER_IN_BAND));
  for (let n = 1; n <= band; n += 1)
    for (let g = 0; g < W * D; g += 1)
      if (far[g]! > n && ds.some((d) => inside(g, d) && far[g + d] === n - 1)) far[g] = n;
  assert.deepEqual(N, far);
  for (let g = 0; g < W * D; g += 1)
    if (ds.every((d) => inside(g, d)))
      assert.equal(S[g], Math.max(...ds.map((d) => Math.abs(H[g]! - H[g + d]!))));
  for (let g = 0; g < W * D; g += 1) {
    if (!K[g]) continue;
    for (const d of ds) if (inside(g, d)) assert.ok(K[g + d]! > 0 || H[g + d]! >= L[g]!);
    if (K[g] !== R.WATER_STREAM) continue;
    const [seen, st] = [new Set([g]), [g]];
    let ok = false;
    while (st.length && !ok) {
      const cur = st.pop()!;
      const [cx, cz] = [cur % W, (cur / W) | 0];
      if (!cx || !cz || cx === W - 1 || cz === D - 1 || K[cur]! >= R.WATER_LAKE) ok = true;
      else
        for (const d of ds)
          if (
            K[cur + d] &&
            L[cur + d]! <= L[cur]! &&
            (K[cur + d] !== R.WATER_STREAM || H[cur + d]! <= H[cur]!) &&
            !seen.has(cur + d)
          )
            seen.add(cur + d) && st.push(cur + d);
    }
    assert.ok(ok);
  }
  return un;
};
const se = mk(['s', 1, 256, 8, 12]);
const fl = mk(['f', 1, 128, -20, 0]);
const cs = [bs, bs, rg, se, fl, hf];
[17, 3, 99, 17, 3, 17].forEach((s, i) => check(s, cs[i]!, r0, [16, 4, 0, 16, 1, 16][i]!));
// A plain column raised exactly to sea level leaves the ocean. Its neighbour stays wet.
{
  const flat = mk(['shore', 1, 128, 11, 0]);
  const edits = [{ id: 'bank', x: 8, z: 8, radiusBlocks: 1, deltaTicks: 2 }];
  const tile = R.region(17, flat, { tx: 0, tz: 0 }, { number: 1, edits });
  const i = 8 * 64 + 8;
  assert.deepEqual([tile.heights[i], tile.heights[i + 1]], [22, 21]);
  assert.deepEqual([tile.waterKind[i], tile.waterKind[i + 1]], [R.WATER_NONE, R.WATER_OCEAN]);
}
// Each edit cuts the ground of its own tiles. The second one also feeds the river down to its mouth.
for (const [e, cut, downstream, apart] of [
  [{ id: 'ch', x: -208, z: 32, radiusBlocks: 32, deltaTicks: 30 }, [-3, 1], [], [2, 0]],
  [{ id: 'lo', x: 112, z: 0, radiusBlocks: 32, deltaTicks: -30 }, [1, 0], [-4, 1], [-1, 2]],
] as const) {
  const [a, b] = [check(17, bs, r0), check(17, bs, { number: 1, edits: [e] })];
  const at = ([tx, tz]: readonly number[]) => [a, b].map((t) => t[(tz! + 4) * 8 + tx! + 4]!);
  const [c0, c1] = at(cut);
  assert.notDeepEqual(c0!.heights, c1!.heights);
  const [u0, u1] = at(apart);
  eq(u0!, u1!);
  if (!downstream.length) continue;
  const [d0, d1] = at(downstream);
  assert.deepEqual(d0!.heights, d1!.heights);
  assert.ok(Math.max(...d1!.flow) > Math.max(...d0!.flow));
}
// Steep dry ground breaks into ledges. check() holds their tile order and the water's containment.
{
  const lake = { ...lf('basin', 24, 8), xMeters: 48 };
  const smooth = mk(['crag', 1, 256, 8, 0, lf('ridge', 40, 48), lake]);
  const outcrop = { slope: 0.75, spanMeters: 8, massMeters: 14, reliefMeters: 8, forms: [] };
  const pin = { id: 'pin', x: -36, z: 20, radiusBlocks: 1, deltaTicks: 24 };
  const edits = [{ id: 'cut', x: -16, z: 0, radiusBlocks: 6, deltaTicks: -20 }, pin];
  for (const rev of [r0, { number: 1, edits }]) {
    const pair = [check(17, smooth, rev), check(17, { ...smooth, outcrop }, rev)] as const;
    const repeated = [0, 0];
    pair[1].forEach((tile, t) => {
      const was = pair[0][t]!;
      assert.deepEqual([tile.waterKind, tile.waterRoots], [was.waterKind, was.waterRoots]);
      tile.heights.forEach((h, i) => {
        const [x, z] = [i % 64, i >> 6];
        const rise = (d: number) => was.heights[i + 4 * d]! - was.heights[i - 4 * d]!;
        const gentle = x > 3 && x < 60 && z > 3 && z < 60 && Math.hypot(rise(1), rise(64)) <= 12;
        const free = Math.hypot(was.minX + x - pin.x, was.minZ + z - pin.z) >= 12; // of the pin
        if ((gentle && free) || tile.waterKind[i]) assert.equal(h, was.heights[i]);
        assert.ok(Math.abs(h - was.heights[i]!) <= 2 * outcrop.reliefMeters);
        if (i % 64 > 61 || ![i, i + 1, i + 2].every((j) => tile.outcrop![j])) return;
        [was, tile].forEach(({ heights }, side) => {
          const rise = heights[i + 1]! - heights[i]!;
          if (rise && rise === heights[i + 2]! - heights[i + 1]!) repeated[side]!++;
        });
      });
    });
    assert.ok(repeated[1]! * 2 < repeated[0]!, `${repeated}`);
    // Stitched over all tiles, the pass adds nothing narrower than three columns.
    const near = [0, 1, 2, 256, 257, 258, 512, 513, 514];
    const [was, now] = pair.map((tiles) => {
      const h = new Int32Array(2 ** 16);
      for (const t of tiles)
        t.heights.forEach((v, i) => (h[(t.minZ + (i >> 6)) * 256 + t.minX + (i % 64) + 32896] = v));
      const low = (at: number) => Math.min(...near.map((d) => h[at + d]!));
      return { h, over: (at: number) => h[at]! - Math.max(...near.map((d) => low(at - d))) };
    });
    for (let at = 514; at < 2 ** 16 - 514; at++)
      if (at % 256 > 1 && at % 256 < 254)
        assert.ok(now!.over(at) <= Math.max(0, was!.over(at)), `${at % 256},${at >> 8}`);
    const at = (pin.z + 128) * 256 + pin.x + 128;
    if (rev !== r0) assert.deepEqual([now!.h[at], now!.over(at)], [was!.h[at], was!.over(at)]);
  }
}
const central = (tiles: R.RegionTile[], kind: R.WaterKind, over: number) =>
  tiles.flatMap((t) =>
    [...t.waterLevelTicks].filter(
      (v, j) =>
        v > over && t.waterKind[j] === kind && Math.hypot(t.minX + (j % 64), t.minZ + j / 64) < 64,
    ),
  ).length;
const basins = (id: string, size: number, sea: number, rel: number, r: number, d: number) =>
  [true, false].map((wet) => check(17, mk([id, 1, size, sea, rel, lf('basin', r, d, wet)]), r0));
for (const [[wet, dry], sea, flooded] of [
  [basins('b', 512, -20, 12, 140, 16), -40, false] as const,
  [basins('c', 256, 6, 4, 60, 12), 12, true] as const,
]) {
  assert.ok(central(wet!, R.WATER_LAKE, sea) && !central(dry!, R.WATER_LAKE, sea));
  assert.ok(central(dry!, R.WATER_STREAM, sea));
  assert.equal(central(dry!, R.WATER_LAKE, sea - 1) > 0, flooded);
}
const [o1, o2] = basins('o', 256, 8, 6, 70, 12); // Open to the sea: wet and dry are one.
o1!.forEach((tile, i) => assert.deepEqual(tile.waterKind, o2![i]!.waterKind));
const [m1, m2] = [1, 0.5].map((bm) =>
  R.buildCatchmentSummary(17, R.normalizeTerrain(mk(['m', bm, 256, -20, 12])), []),
);
assert.equal(m1!.rawTicks.length, m2!.rawTicks.length);
m1!.rawTicks.forEach((v, i) => assert.ok(Math.abs(v * 0.5 - m2!.rawTicks[i]! * 0.25) <= 0.5));
// The adjacent bank and the stream cross the signed tile boundary.
const coast = R.normalizeTerrain(bs);
const drainage = R.buildCatchmentSummary(17, coast, []);
const exterior = R.exteriorSampler(coast, drainage, R.riversBeyond(coast, drainage, 2048));
const bank = exterior.ground(-192, -448, 1, 16, 1);
const edge = 62 * 64 + 63;
assert.equal(exterior.ground(-128, -448, 1, 16, 1).waterKind[edge - 63], R.WATER_STREAM);
assert.deepEqual([bank.waterDistance[edge], bank.heights[edge], bank.slope[edge]], [1, 14, 1]);
for (const [x, at] of [
  [0, 53 * 64 + 40],
  [64, 54 * 64],
] as const) {
  const reach = exterior.ground(x, -448, 1, 16, 1);
  assert.ok(reach.waterKind.includes(R.WATER_STREAM));
  reach.waterDistance.forEach((d, i) => {
    if (d <= 6) assert.ok(reach.heights[i]! <= 6 + d);
  });
  assert.equal(reach.waterDistance[at], 7);
  assert.ok(reach.slope[at]! <= 2);
}

// Bank-to-bank transects of one catchment in metres. The 40 m reaches span tile seams.
for (const [m, sections] of [
  [
    1,
    [
      [-65, -783, 2],
      [-221, -397, 20],
      [-261, 708, 40],
      [-63, 972, 37],
    ],
  ],
  [
    0.5,
    [
      [-208.5, -928, 1.5],
      [-184.5, -400, 20],
      [-148, 611, 40],
      [-108, 974, 39.5],
    ],
  ],
] as const) {
  const spec = {
    ...mk(['survey', m, 2048, -89, 0, { ...lf('basin', 2800, 100), zMeters: 1112 }]),
    riverWidths: [1, 18, 40],
  };
  const summary = R.buildCatchmentSummary(17, R.normalizeTerrain(spec), []);
  let prior = 0;
  for (const [start, z, width] of sections) {
    const tiles = new Map<number, R.RegionTile>();
    const row = [];
    for (let x = start - m; x <= start + width; x += m) {
      const tile = R.tileOfBlock(x / m, z / m, summary.tileBlocks);
      if (!tiles.has(tile.tx)) tiles.set(tile.tx, R.region(17, spec, tile, r0, summary));
      const t = tiles.get(tile.tx)!;
      const i = (z / m - t.minZ) * t.tileBlocks + x / m - t.minX;
      row.push(t.waterKind[i] === R.WATER_STREAM ? t.flow[i]! : 0);
    }
    assert.equal(row.shift(), 0);
    assert.equal(row.pop(), 0);
    assert.ok(row.every(Boolean) && Math.max(...row) > prior);
    prior = Math.max(...row);
  }
}

const survey = (xs: string, shape = 'polygon', cuts = '') =>
  readRegionalWorld(
    regionalSource({
      'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 17; block = 1m; eye_above = 32m;
    travel = (128m,128m); projection_scale = 1;
    preview map { at = (0m,20m,10m); target = (0m,8m,0m); }
    terrain sea { preset = k.floor; size = (128m,128m); }
    terrain cape { preset = k.floor; size = (128m,128m); priority = 10; at = (0m,8m,0m); frame = world;
      boundary = ${shape}; boundary_x = [${xs}]; boundary_z = [-32b,-32b,32b,0b,32b]; runoff = dry; profile = spine; ${cuts}
      axis_x = [-24b,24b]; axis_z = [-16b,-16b]; relief = [20b,20b]; width = [16b,16b]; } }`,
      'a/kit.ashfox': `ashfox 1 module kit {import "std/world/surface/terrain" as g;
    export terrain floor {base = 1m; relief = 0m; sea = 4m; top = g.GrassTopSurface;} }`,
    }),
  ).layOut();
for (const xs of ['0b,1b', '32b,-32b,-32b,0b,32b', '-32b,32b,-32b,0b,32b', '0b,0b,32b,0b,-32b'])
  assert.throws(() => survey(xs));
const controls = '-32b,32b,32b,0b,-32b';
for (const pair of ['1m', '0m,4m', '1m,-2m', '2m,1m,3m'])
  assert.throws(() => survey(controls, 'polygon', `gullies = [${pair}];`));
for (const kind of ['polygon', 'spline']) {
  const { terrain, summary } = survey(controls, kind);
  const cut = survey(controls, kind, 'gullies = [10m,6m];');
  const flank = (spec: R.RegionTerrainSpec) => R.region(17, spec, { tx: 0, tz: -1 }, r0);
  const a = flank(terrain),
    b = flank(cut.terrain);
  const crest = 48 * 64;
  assert.deepEqual(a.heights.slice(crest, crest + 24), b.heights.slice(crest, crest + 24));
  assert.ok(b.heights.some((v, i) => v < a.heights[i]!));
  assert.deepEqual(a.waterKind, b.waterKind);
  const tile = R.region(17, terrain, { tx: 0, tz: 0 }, r0, summary);
  assert.equal(tile.waterKind[16 * 64], R.WATER_OCEAN);
  assert.equal(tile.waterKind[8 * 64 + 24], R.WATER_NONE);
}

for (const spline of [false, true]) {
  for (const bad of [NaN, Infinity])
    assert.equal(typeof terrainRing([0, 8, bad], [0, 0, 8], spline), 'string');
  for (const n of [3, 64, 65, 141, 256, 257]) {
    const row = (f: (angle: number) => number) =>
      Array.from({ length: n }, (_, i) => Math.round(100 * f((i * 2 * Math.PI) / n)));
    const ring = terrainRing(row(Math.cos), row(Math.sin), spline);
    assert.equal(typeof ring === 'string', n === 257);
    if (typeof ring === 'string') continue;
    const { points } = ring;
    assert.equal(points.length - 1, n * (spline ? 8 : 1));
    for (const { x, z } of [
      points[0]!,
      points[1]!,
      { x: 0, z: 100 },
      { x: 16, z: 16 },
      { x: 0, z: 0 },
      { x: -112, z: 0 },
      { x: 15.5, z: 64 },
      { x: 16.5, z: 64 },
    ]) {
      let inside = false,
        distance = Infinity,
        index = 0,
        t = 0;
      for (let i = 0; i < points.length - 1; i++) {
        const a = points[i]!,
          b = points[i + 1]!;
        if (a.z > z !== b.z > z && x < a.x + ((b.x - a.x) * (z - a.z)) / (b.z - a.z))
          inside = !inside;
        const hit = projectSegment(a, b, x, z);
        if (hit.distance < distance) ({ distance, t, index } = { ...hit, index: i });
      }
      assert.deepEqual(nearestSection(ring, x, z), {
        index,
        t,
        distance: inside ? distance : -distance,
      });
    }
  }
}

// A sill occupies one row of the notch. Two staggered half-sills leave only a corner.
for (const [width, right, bend, dams] of [
  [128, 12, 4, []],
  [128, 5, 4, []],
  [128, 5, -36, []],
  [
    128,
    6,
    4,
    [
      [4, -20],
      [5, -19],
    ],
  ],
  [128, 5, 4, [[4, -47]]],
  [128, 5, 4, [[4, -20]]],
  [128, 5, 4, [[5, -20]]],
  [4224, 5, -36, []],
] as const) {
  const xs =
    bend === 4
      ? [-48, 4, 4, right, right, 48, 48, -48]
      : [-48, 4, 4, bend, bend, right, right, 48, 48, -48];
  const zs =
    bend === 4 ? [-48, -48, 8, 8, -48, -48, 48, 48] : [-48, -48, 7, 7, 8, 8, -48, -48, 48, 48];
  const world = readRegionalWorld(
    regionalSource({
      'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 7; block = 1m; eye_above = 32m;
    travel = (${width}m,128m); projection_scale = 1;
    preview map { at = (0m,20m,10m); target = (0m,8m,0m); }
    terrain sea { preset = k.floor; size = (${width}m,128m); }
    terrain cape { preset = k.bank; size = (128m,128m); priority = 8; at = (0m,0m,0m); frame = world;
      boundary = polygon; boundary_x = [${xs.join('b,')}b]; boundary_z = [${zs.join('b,')}b]; }
    ${dams.map(([x, z], i) => `terrain dam${i} { preset = k.sill; size = (1m,1m); priority = 8; at = (${x}m,0m,${z}m); frame = world; }`).join('')} }`,
      'a/kit.ashfox': `ashfox 1 module kit {import "std/world/surface/terrain" as g;
    export terrain floor {base = -4m; relief = 0m; sea = 8m; top = g.GrassTopSurface;}
    export terrain bank {base = 28m; relief = 0m; sea = 8m; top = g.GrassTopSurface;}
    export terrain sill {base = 8m; relief = 0m; sea = 8m; top = g.GrassTopSurface;} }`,
    }),
  );
  const plan = world.layOut();
  const terrain = resolveTerrain(world.intent, world.input.packs);
  const { grid } = sampleZone(terrain, terrain.bounds);
  const n = R.normalizeTerrain(plan.terrain);
  assert.equal(plan.summary.stepBlocks, width === 128 ? 16 : 32);
  const wet = new Uint8Array(width * 128);
  const queue = [0];
  wet[0] = 1;
  for (const i of queue) {
    for (const j of [i - 1, i + 1, i - width, i + width]) {
      if (j < 0 || j >= wet.length || wet[j] || Math.abs((j % width) - (i % width)) > 1) continue;
      const x = (j % width) - width / 2,
        z = Math.floor(j / width) - 64;
      if (R.sampleBaseTicks(x, z, 7, n, []) >= 16) continue;
      wet[j] = 1;
      queue.push(j);
    }
  }
  const tiles = Array.from({ length: width / 32 }, (_, i) =>
    R.tileOfBlock(((i * 64) % width) - width / 2, Math.floor((i * 64) / width) * 64 - 64, 64),
  );
  const delivered = tiles.map((tile) => regionalTile(plan, tile).media);
  for (const tile of tiles.reverse()) {
    const t = R.region(7, plan.terrain, tile, r0, plan.summary);
    const media = delivered.pop()!;
    for (let i = 0; i < t.heights.length; i++) {
      const x = t.minX + (i % 64),
        z = t.minZ + Math.floor(i / 64);
      const j = (z + 64) * width + x + width / 2;
      const kind = wet[j] ? R.WATER_OCEAN : R.WATER_NONE;
      assert.equal(t.waterKind[i], kind, `${x},${z}`);
      assert.equal(grid.water[j], kind);
      assert.equal(grid.media[j]?.[0]?.high, wet[j] ? 16 : undefined);
      assert.equal(t.heights[i], R.sampleBaseTicks(x, z, 7, n, []));
      assert.equal(media[i]?.[0]?.kind ?? 0, kind);
      assert.equal(media[i]?.[0]?.high, wet[j] ? 16 : undefined);
      assert.equal(t.waterLevelTicks[i], wet[j] ? 16 : t.heights[i]);
    }
  }
}

{
  const route = `river main { axis_x = [-17b,9b,-13b,22b,11b]; axis_z = [-83b,-37b,5b,51b,97b];
 levels = [8m,6m,4m,2m,0m]; width = 4m; depth = 1m; outlet = sea; }`;
  const coast =
    'terrain coast { preset = k.sea; size = (256m,30m); priority = 16; at = (0m,0m,113m); frame = world; }';
  const declared = 'water_policy = declared;';
  const plan = (r: string, strip = coast, policy = '') =>
    readRegionalWorld(
      regionalSource({
        'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 7; block = 1m; eye_above = 180m;
 travel = (256m,256m); projection_scale = 1200; preview map { at = (0m,156m,100m); target = (0m,4m,0m); }
 terrain domain { preset = k.plain; size = (256m,256m); river_widths = [4m,8m,14m]; ${policy} }
 terrain valley { preset = k.plain; priority = 12; size = (256m,256m); frame = world; at = (0m,0m,0m);
 axis_x = [-17b,9b,-13b,22b,11b]; axis_z = [-83b,-37b,5b,51b,97b]; width = [32b,35b,41b,48b,54b];
 relief = [-3b,-5b,-7b,-9b,-12b]; falloff = [1,1,1,1,1]; ${r} } ${strip} }`,
        'a/kit.ashfox': `ashfox 1 module kit {import "std/world/surface/terrain" as g;
 export terrain gravel {base = 0m; relief = 0m; sea = 0m; top = g.RiverbedPebbleSurface;}
 export terrain plain {base = 10m; relief = 0m; sea = 0m; top = g.GrassTopSurface;}
 export terrain sea {base = -4m; relief = 0m; sea = 0m; top = g.GrassTopSurface;} }`,
      }),
    ).layOut();
  // The same layered surface crosses tile seams, independent of the buried floor.
  const bands = Array.from(
    { length: 14 },
    (_, i) =>
      `terrain band${i} { preset = k.plain; priority = 12; weight = ${1 + (i % 2)};
    size = (256m,256m); frame = world; at = (0m,8m,0m); transition = 4b;
    altitude = (${-50 - i}b,40b); depth = (0b,100b); }`,
  ).join(' ');
  for (const depth of [80, 8000]) {
    const layered = plan(
      '',
      bands,
      `volume anchor { op = union;
      low = (-128b,-${depth}b,-128b); high = (-127b,-60b,-127b); }`,
    );
    for (const tx of [-1, 0]) {
      const t = regionalTile(layered, { tx, tz: -2 });
      const at = 16 * 64 + (tx < 0 ? 0 : 63);
      assert.equal(t.heights[at], 35);
      assert.equal(t.terrain.heights[at], 35);
    }
  }
  assert.throws(() => plan(route, ''), /main.*point 5.*sea/);
  assert.throws(() => plan(route.replace('sea;', 'river; receiver = main;')), /main.*point 5/);
  plan(route.replace('sea;', 'lake;').replace('8m,6m,4m,2m,0m', '10m,10m,10m,10m,10m'), '');
  assert.throws(() => plan(route.replace('2m,0m', '2m,1m')), /main.*point 5/);
  assert.throws(
    () =>
      plan(
        route,
        coast +
          'terrain patch {preset = k.plain; size = (2m,2m); at = (-17m,0m,-83m); frame = world; priority = 1; runoff = dry; }',
      ),
    /main.*dry/,
  );
  assert.throws(() => plan(route + route.replace('main', 'parallel')), /parallel.*crosses/);
  const network =
    route +
    `river west { axis_x = [-60b,-13b]; axis_z = [-12b,5b]; levels = [6m,4m]; width = 1m; depth = 1m; outlet = river; receiver = main; }
 river east { axis_x = [64b,22b]; axis_z = [29b,51b]; levels = [4m,2m]; width = 1m; depth = 1m; outlet = river; receiver = main; }`;
  const p = plan(network);
  // Declared water: the tributary still joins over the tile seam, and the diagnostics stay.
  const own = plan(network, coast, declared);
  // The head and the join of the tributary, on either side of a tile seam.
  for (const [x, z, level] of [
    [-60, -12, 12],
    [-13, 5, 8],
  ] as const) {
    const i = (z - Math.floor(z / 64) * 64) * 64 + x - Math.floor(x / 64) * 64;
    const media = regionalTile(own, R.tileOfBlock(x, z, 64)).media[i];
    assert.equal(media?.[0]?.surface, level);
  }
  assert.throws(() => plan(route, '', declared), /main.*point 5.*sea/);
  assert.throws(() => plan(route.replace('sea;', 'lake;'), '', declared), /main.*point 5.*lake/);
  const drought = `terrain patch {preset = k.plain; size = (2m,2m); at = (-17m,0m,-83m); frame = world; priority = 1; runoff = dry; }`;
  assert.throws(() => plan(route, coast + drought, declared), /main.*dry/);
  assert.throws(
    () => plan(route, coast.replace('priority = 16;', `priority = 16; ${declared}`)),
    /water policy on the domain/,
  );
  const painted = plan(network + 'cover gravel {preset = k.gravel; water_depth = (1m,1.5m);}');
  const wide = R.region(7, { ...p.terrain, widthMeters: 4224 }, { tx: -1, tz: -2 }, r0);
  assert.equal(wide.waterLevelTicks[45 * 64 + 47], 16);
  const dry = new Map<number, number>();
  const cells = new Map<number, number>();
  for (let tx = -2; tx < 2; tx++)
    for (let tz = -2; tz < 2; tz++) {
      const t = regionalTile(p, { tx, tz });
      const color = regionalTile(painted, { tx, tz });
      assert.deepEqual(color.terrain, t.terrain);
      assert.deepEqual(color.media, t.media);
      assert.deepEqual(color.solids, t.solids);
      t.media.forEach((runs, i) => {
        const w = runs?.[0];
        const k = t.terrain.minX + (i % 64) + 512 * (t.terrain.minZ + (i >> 6));
        const depth = w ? w.surface - t.heights[i]! : 0;
        assert.equal(color.columns.surface[i] !== t.columns.surface[i], depth === 2);
        if (!w) dry.set(k, t.heights[i]!);
        else if (depth >= 2) cells.set(k, w.surface);
      });
    }
  for (const [k, l] of cells)
    for (const j of [k - 1, k + 1, k - 512, k + 512]) assert.ok((dry.get(j) ?? l) >= l);
  const controls = [
    [-17, -83, 16],
    [9, -37, 12],
    [-13, 5, 8],
    [22, 51, 4],
    [11, 97, 0],
  ] as const;
  for (const path of [
    controls,
    [[-60, -12, 12], controls[2]],
    [[64, 29, 8], controls[3]],
  ] as const) {
    let seen = new Set<number>();
    for (const [x, z, level] of path) {
      const k = x + 512 * z;
      assert.equal(cells.get(k), level);
      assert.ok(!seen.size || seen.has(k));
      seen = new Set([k]);
      for (const i of seen)
        for (const j of [i - 1, i + 1, i - 512, i + 512])
          if (cells.get(j)! <= cells.get(i)!) seen.add(j);
    }
  }
}

// Two equal hollows, a basin of the domain and one of a source, all on flat ground by a coast.
{
  const spring = `river spring { axis_x = [-56b,-56b]; axis_z = [-8b,-56b]; levels = [4m,4m];
    width = 3m; depth = 1m; outlet = lake; }`;
  const patch = (name: string, preset: string, x: number, z: number) =>
    `terrain ${name} { preset = k.${preset}; size = (40m,88m); at = (${x}m,0m,${z}m); frame = world; priority = 12; }`;
  const pools = (policy: string, river: string) =>
    readRegionalWorld(
      regionalSource({
        'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 7; block = 1m; eye_above = 180m;
 travel = (256m,256m); projection_scale = 1200; preview map { at = (0m,156m,100m); target = (0m,4m,0m); }
 terrain domain { preset = k.plain; size = (256m,256m); ${policy} ${river} }
 ${patch('a', 'hollow', -56, -60)} ${patch('b', 'hollow', 24, -60)} ${patch('c', 'tarn', 60, 40)}
 terrain sea { preset = k.sea; size = (256m,30m); at = (0m,0m,113m); frame = world; priority = 16; } }`,
        'a/kit.ashfox': `ashfox 1 module kit {import "std/world/surface/terrain" as g;
 export terrain plain {base = 4m; relief = 0m; sea = 0m; top = g.GrassTopSurface;
  landform pond { kind = basin; at = (88m,-64m); radius = 28m; delta = 3m; } }
 export terrain tarn {base = 4m; relief = 0m; sea = 0m; top = g.GrassTopSurface;
  landform cup { kind = basin; at = (0m,0m); radius = 18m; delta = 3m; } }
 export terrain hollow {base = 1m; relief = 0m; sea = 0m; top = g.GrassTopSurface;}
 export terrain sea {base = -4m; relief = 0m; sea = 0m; top = g.GrassTopSurface;} }`,
      }),
    ).layOut();
  for (const [policy, river, lakes, streams] of [
    ['', '', [1, 1, 1, 1], true],
    ['water_policy = declared;', '', [1, 1, 0, 0], false],
    ['water_policy = declared;', spring, [1, 1, 1, 0], true],
  ] as const) {
    const world = pools(policy, river);
    const at = (x: number, z: number) => {
      const t = R.region(7, world.terrain, R.tileOfBlock(x, z, 64), r0, world.summary);
      return t.waterKind[(z - t.minZ) * 64 + x - t.minX];
    };
    // The pond, the source basin, the far end of the hollow that the spring ends in, and the other.
    const found = [at(88, -64), at(60, 40), at(-56, -92), at(24, -60)];
    assert.deepEqual(
      found.map((kind) => +(kind === R.WATER_LAKE)),
      lakes,
    );
    assert.equal(at(0, 113), R.WATER_OCEAN);
    assert.equal(world.waterKinds.includes(R.WATER_STREAM), streams);
    const carved = Array.from({ length: 16 }, (_, i) =>
      R.region(7, world.terrain, { tx: (i % 4) - 2, tz: (i >> 2) - 2 }, r0, world.summary),
    ).some((t) => t.waterKind.includes(R.WATER_STREAM));
    assert.equal(carved, streams);
  }
}

// The step budget grows with the domain to its ceiling; every counter stops at its limit.
for (const [cells, steps] of [
  [0, 2 ** 26],
  [2 ** 20, 2 ** 26 + 8 * 2 ** 20],
  [2 ** 40, 2 ** 28],
] as const) {
  const work = new FieldWork(bs, cells, ({ budget }) => assert.fail(budget));
  work.charge(steps - 2);
  assert.throws(() => work.charge(1), /sample step/);
  work.charge(0, 2 ** 26, 256 * 2 ** 20);
  assert.throws(() => work.charge(0, 1), /occupied span/);
  assert.throws(() => work.charge(0, 0, 0, 1), /storage/);
}
assert.throws(() => new FieldWork(bs, 2 ** 60, ({ budget }) => assert.fail(budget)), /sample/);

// A row is kept only where a missing one would say something else: none over a solid buried
// 16 km down, every one once clipped, also when emptied, and those a basin pours onto.
const held = (op: string, low: string, high: string, body = '') => {
  const world = readRegionalWorld(
    regionalSource({
      'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 7; block = 1m; eye_above = 32m;
    travel = (128m,128m); projection_scale = 1; preview map { at = (0m,20m,10m); target = (0m,4m,0m); }
    terrain ground { preset = k.flat; size = (128m,128m); volume floor { op = union;
    low = (-64b,-16000b,-64b); high = (64b,-15999b,64b); } volume v { op = ${op}; ${body}
    low = (${low}); high = (${high}); } } }`,
      'a/kit.ashfox': `ashfox 1 module kit {import "std/world/surface/terrain" as g;
    export terrain flat {base = 4m; relief = 0m; sea = 0m; top = g.GrassTopSurface;} }`,
    }),
  );
  const { field } = resolveTerrain(world.intent, world.input.packs);
  const rows = [...field.tiles.values()].flatMap((tile) => [...tile.values()]);
  return [rows.length, rows.flat().length];
};
assert.deepEqual(held('union', '-8b,-8b,-8b', '8b,-4b,8b'), [0, 0]);
assert.deepEqual(held('intersection', '-8b,-16000b,-8b', '8b,40b,8b'), [16384, 256]);
assert.deepEqual(held('intersection', '-8b,20b,-8b', '8b,40b,8b'), [16384, 0]);
assert.deepEqual(held('fill', '-8b,4b,-8b', '8b,6b,8b', 'body = lake;'), [256, 256]);
// A fill that no column holds, above the ground or buried, is still judged and refused.
for (const [low, high] of [
  [20, 22],
  [-8, -6],
]) {
  assert.throws(
    () => held('fill', `-8b,${low}b,-8b`, `8b,${high}b,8b`, 'body = lake;'),
    ({ detail }: { detail: { code: string; message: string } }) =>
      detail.code === 'world.invalid-volume' &&
      detail.message === 'Fill "v" has no single connected extent.',
  );
}
assert.throws(
  () => held('subtract', '-64b,0b,-64b', '64b,16b,64b'),
  /exceeds its occupied span budget: \d+ asked, \d+ left/,
);

// The patch period sets only the scale of the mottling between two equal ground families. The
// second source covers the negative half, so the other half has one source.
{
  const mixed = (period = '', priority = 0) =>
    readRegionalWorld(
      regionalSource({
        'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 7; block = 1m; eye_above = 32m;
    travel = (128m,128m); projection_scale = 1; preview map { at = (0m,20m,10m); target = (0m,4m,0m); }
    terrain ground { preset = k.grass; size = (256m,256m); ${period} }
    terrain other { preset = k.sand; size = (128m,256m); at = (-64m,0m,0m); frame = world; priority = ${priority}; } }`,
        'a/kit.ashfox': `ashfox 1 module kit {import "std/world/surface/terrain" as g;
    export terrain grass {base = 4m; relief = 0m; sea = 0m; top = g.GrassTopSurface;}
    export terrain sand {base = 4m; relief = 0m; sea = 0m; top = g.BeachSandSurface;} }`,
      }),
    ).layOut();
  const tiles = Array.from({ length: 16 }, (_, i) => ({ tx: (i % 4) - 2, tz: (i >> 2) - 2 }));
  const omitted = mixed();
  const [fine, coarse] = [mixed('cover_patch_period = 9b;'), mixed('cover_patch_period = 36b;')];
  for (const tile of tiles) assert.deepEqual(regionalTile(fine, tile), regionalTile(omitted, tile));
  const [grass, sand] = [...fine.ground.families.values()].map((f) => f.surfaceOf.top);
  const measure = [fine, coarse].map((plan) => {
    let [sandy, turns, cells] = [0, 0, 0];
    for (let seed = 1; seed <= 32; seed++)
      for (const tile of tiles.filter(({ tx }) => tx < 0)) {
        const { columns, terrain, heights } = regionalTile({ ...plan, seed }, tile);
        columns.surface.forEach((surface, i) => {
          const [x, z] = [terrain.minX + (i % 64), terrain.minZ + (i >> 6)];
          const noise = (top: number) =>
            volumeNoise(x, heights[i]! - 1, z, {
              period: plan.ground.patchBlocks,
              salt: seed ^ top,
            });
          assert.equal(surface, noise(sand!) > noise(grass!) ? sand : grass, `${x},${z}`);
          cells++;
          sandy += Number(surface === sand);
          if (i % 64) turns += Number(surface !== columns.surface[i - 1]);
        });
      }
    return [sandy / cells, turns / cells];
  });
  const [[share9, turns9], [share36, turns36]] = measure as [number[], number[]];
  assert.ok(Math.abs(share9! - share36!) <= 0.02, `${share9} ${share36}`);
  assert.ok(turns36! < turns9! / 2, `${turns9} ${turns36}`);
  const reversed = [...tiles].reverse().map((tile) => regionalTile(structuredClone(coarse), tile));
  assert.deepEqual(
    reversed.reverse(),
    tiles.map((tile) => regionalTile(coarse, tile)),
  );
  // One source and a source four times as heavy look the same at both periods.
  for (const [a, b, want] of [
    [fine, coarse, grass],
    [mixed('', 2), mixed('cover_patch_period = 36b;', 2), sand],
  ] as const) {
    const tx = want === grass ? 0 : -1;
    const [left, right] = [a, b].map((plan) => regionalTile(plan, { tx, tz: 0 }).columns.surface);
    assert.deepEqual(left, right);
    assert.ok(left!.every((surface) => surface === want));
  }
}

// Ground that a declared fill may hold, or that roofs a declared cut, takes no ledge.
{
  const ledges =
    'outcrop_slope = 0.75; outcrop_span = 8m; outcrop_mass = 26m; outcrop_relief = 10m;';
  const pond = (outcrop: string, right = -2) =>
    readRegionalWorld(
      regionalSource({
        'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 71; block = 1m; eye_above = 64m;
    travel = (64m,64m); projection_scale = 1; preview map { at = (0m,50m,21m); target = (0m,20m,0m); }
    terrain ground { preset = k.bowls; size = (64m,64m); water_policy = declared; ${outcrop}
    volume pool { op = fill; body = lake; low = (-30b,8b,-22b); high = (${right}b,21b,22b); }
    volume adit { op = subtract; low = (18b,12b,-3b); high = (30b,16b,3b); } } }`,
        'a/kit.ashfox': `ashfox 1 module kit {import "std/world/surface/terrain" as g;
    export terrain bowls {base = 36m; relief = 0m; sea = 0m; top = g.AlpineRockSurface;
    landform west { kind = basin; at = (-16m,0m); radius = 12m; delta = 28m; retain_water = false; }
    landform east { kind = basin; at = (16m,0m); radius = 12m; delta = 28m; retain_water = false; } } }`,
      }),
    ).layOut();
  const [plain, ledged] = [pond(''), pond(ledges)];
  const wet = (p: typeof plain) => [...p.field.water].filter(([, rows]) => rows.length).sort();
  assert.deepEqual(wet(ledged), wet(plain));
  let [dry, beside] = [0, 0];
  for (const tx of [-1, 0])
    for (const tz of [-1, 0]) {
      const [was, t] = [plain, ledged].map((plan) => regionalTile(plan, { tx, tz }));
      assert.deepEqual(t!.media, was!.media);
      t!.terrain.outcrop!.forEach((mark, i) => {
        const [x, z] = [t!.terrain.minX + (i % 64), t!.terrain.minZ + (i >> 6)];
        if (x >= -2) dry += mark;
        const runs = ({ solids }: typeof was) =>
          solids[i]?.map((r) => [Math.max(r.low, 0), r.high]); // not the field floor
        const along = x >= 18 && x < 30;
        if (along && ((z >= -7 && z < -3) || (z >= 3 && z < 7))) beside += mark;
        // The cut spans ticks 24 to 32: its roof stays closed, and up to tick 52 nothing moves.
        if (along && z >= -3 && z < 3) {
          const [h, before] = [t!.heights[i]!, was!.heights[i]!];
          assert.ok(before <= 32 || h > 32, `a hole in the roof at ${x},${z}`);
          if (before <= 52)
            assert.deepEqual([mark, h, runs(t!)], [0, before, runs(was!)], `${x},${z}`);
        }
        // The fill ends at tick 42 and the relief is 20 ticks, so ground up to tick 62 stays.
        if (x >= -30 && x < -2 && z >= -22 && z < 22 && was!.heights[i]! <= 62)
          assert.deepEqual([mark, t!.heights[i]], [0, was!.heights[i]], `${x},${z}`);
      });
    }
  assert.ok(dry > 0 && beside > 0, `${dry} ${beside}`);
  assert.throws(() => pond(ledges, 30), /no single connected extent/);
}

// Canonical tile readback before changing the sweep, including polygon-clipped gaps at seams.
for (const [block, base, relief, sea, expected] of [
  [1, -50, 0, -100, undefined],
  [1, 40, 6, 0, '9594ed9f34e36532c3735d0791efd3f23e6428577bb1110f553ee8c437e67891'],
  [2, 40, 6, 0, '85e33609dd1beb6ea33a3fd96de2e3370a97420b7c29a9c8f4a608eea5351c08'],
] as const) {
  const b = (list: number[]) => `[${list.map((n) => n / block + 'b').join(',')}]`;
  const cut = (name: string, x: number, axisZ: number[], erosion: number) =>
    `terrain ${name} { preset = k.floor; priority = 10; frame = world; at = (${x}m,0m,0m);
    size = (128m,128m); boundary = polygon; boundary_x = ${b([-64, 64, 64, 0, -64])};
    boundary_z = ${b([-64, -64, 64, -8, 64])}; profile = canyon; erosion = ${erosion};
    axis_x = ${b([-60, -12, 16, 64])}; axis_z = ${b(axisZ)}; width = ${b([12, 18, 10, 14])};
    relief = ${b([-30, -34, -28, -32])}; }`;
  const world = readRegionalWorld(
    regionalSource({
      'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 17; block = ${block}m;
    eye_above = 32m; travel = (128m,128m); projection_scale = 1;
    preview map { at = (0m,50m,10m); target = (0m,40m,0m); }
    terrain ground { preset = k.floor; size = (256m,256m); }
    ${cut('one', -64, [-40, 24, -20, 36], 0)} ${cut('two', 64, [30, -28, 16, -44], 1)} }`,
      'a/kit.ashfox': `ashfox 1 module kit {import "std/world/surface/terrain" as g;
    export terrain floor {base = ${base}m; relief = ${relief}m; sea = ${sea}m;
    top = g.GrassTopSurface;} }`,
    }),
  );
  const plan = world.layOut();
  if (!expected) {
    // Interpolated relief used to shift both faces together, or just the upper face.
    const tile = regionalTile(plan, { tx: -1, tz: 0 });
    for (const [x, z, bottom, cap, top] of [
      [-27, 23, -127, -120, -100],
      [-25, 28, -129, -122, -105],
    ] as const) {
      const runs = tile.solids[z * 64 + x + 64]!;
      for (const { low, high } of runs) assert.ok(Number.isInteger(low) && Number.isInteger(high));
      for (let t = -200; t <= top; t++)
        assert.equal(
          runs.some(({ low, high }) => low <= t && t < high),
          t < bottom || (t >= cap && t < top),
        );
    }
    continue;
  }
  const hash = createHash('sha256');
  for (let tz = -2; tz < 2; tz++)
    for (let tx = -2; tx < 2; tx++) {
      const t = regionalTile(plan, { tx, tz });
      const solids = Array.from(
        t.heights,
        (high, i) => t.solids[i] ?? [{ low: plan.field.floor, high }],
      );
      assert.ok('flow' in t.terrain);
      hash.update(
        JSON.stringify([t.heights, t.terrain.flow, t.terrain.waterDistance, t.media, solids]),
      );
    }
  assert.equal(hash.digest('hex'), expected);
}
