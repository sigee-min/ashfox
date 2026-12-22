import assert from 'node:assert/strict';
import { packWorldBuffer, unpackWorldFromBuffer } from '../../../asset-build/src/node/worldShared';
import type { StreetSectionRecord as SR } from '../../src/compiler/world/contract';
import * as ss from '../../src/compiler/world/pcg/streetSection';
import { buildVoxelRegionMesh as mesh } from '../../src/export/targets/gltf/world/worldMesh';
import { decodeDraftSurface as dec } from '../../src/export/targets/gltf/world/worldTerrainAo';
import { virtualLibraryLogicalPath as vlp } from '../../src/project/stdlib/resolve';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { loadStdLibsCached } from '../support/stdlibs';

const ds = ss.resolveDrainStationsFromPoints([0, 24, 48].map((z) => [0, z - 24 ? 12 : 10, z]));
const s = (t: number, d?: readonly number[]) =>
  ss.sampleStreetEdge({ kind: 'curb', height: 0.22 }, t, 48, d ? { drainStations: d } : undefined)
    ?.verge;
assert.deepEqual([s(24, ds), s(6, ds), s(24), ss.worldToCell(-0.5)], ['drain', 'curb', 'curb', -1]);
assert.equal(ss.sampleStreetEdge({ kind: 'none', height: 0 }, 12, 48), null);
const fs = new Map([...loadStdLibsCached()].map(([k, v]) => [vlp(k), { path: vlp(k), source: v }]));
fs.set('assets/worlds/m.ashfox', {
  path: 'assets/worlds/m.ashfox',
  source:
    'ashfox 1\nmodule m { import "std/world/surface/terrain" as g; export design Curb22 : road_profile { lanes = [{ use = walk; width = 1m; surface = g.SidewalkPaverSurface; }, { use = drive; width = 4m; surface = g.AsphaltRoadSurface; }, { use = walk; width = 1m; surface = g.SidewalkPaverSurface; }]; edge = { kind = curb; height = 0.22m; surface = g.CurbStoneSurface; }; wear = 0; } }',
});
fs.set('assets/worlds/s.ashfox', {
  path: 'assets/worlds/s.ashfox',
  source:
    'ashfox 1\nworld s { import "./m.ashfox" as m; terrain { size = 128u; chunk_size = 64u; streaming = true; seed = 5; hydrology { rivers = 0; lakes = false; } } region flat { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; } road main { from = (-32, 0); to = (32, 0); surface = m.Curb22; } road diag { from = (-28, -28); to = (28, 28); width = 4; surface = cobble; } }',
});
const w = prepareDirectoryWorld(fs, 'assets/worlds/s.ashfox', []).world;
const [lg, sm, lo, so] = [{}, {}, {}, {}];
const bArgs = [w.heightfield, w.roads, w.settlements, w.heightfield.roadBindings] as const;
type M<T> = Record<number, T>;
const run = (o: M<SR>, ow: M<readonly string[]>, x: number, z: number, n = 16) =>
  ss.resolveWorldStreetBorders(...bArgs, o, {
    window: { minX: x, minZ: z, maxX: x + n, maxZ: z + n },
    owners: ow,
  });
run(lg, lo, -32, -32, 64);
for (const z of [16, -32, 0, -16]) for (const x of [0, -16, 16, -32]) run(sm, so, x, z);
assert.deepEqual([sm, so], [lg, lo]);
const ep = packWorldBuffer({ ...w, streetSections: {} }, false);
assert.deepEqual(unpackWorldFromBuffer('e', ep.buffer, ep.layout).streetSections, {});
const { buffer: mb, layout: ml } = packWorldBuffer(w, false);
const uw = unpackWorldFromBuffer('m', mb, ml);
assert.deepEqual(uw.streetSections, w.streetSections);
for (const k of ['drop', 'extra', 'piece']) {
  const o = JSON.parse(new TextDecoder().decode(new Uint8Array(mb, ml.metaOffset, ml.metaLength)));
  if (k === 'drop') delete o.streetSections;
  else o.streetSections = { 0: k === 'extra' ? { pieces: [], x: 1 } : { pieces: [{ bad: 1 }] } };
  const enc = new TextEncoder().encode(JSON.stringify(o));
  const buf = new Uint8Array(ml.metaOffset + enc.byteLength);
  buf.set(new Uint8Array(mb, 0, ml.metaOffset));
  buf.set(enc, ml.metaOffset);
  assert.throws(() => unpackWorldFromBuffer(k, buf.buffer, { ...ml, metaLength: enc.byteLength }));
}
const [m0, m1, mw] = [
  mesh(w, -64, -64, 64, 1, {}),
  mesh(w, 0, -64, 64, 1, {}),
  mesh(uw, -64, -64, 64, 1, {}),
];
assert.equal(m0.terrain.positions.length, mw.terrain.positions.length);
const { positions: p, normals: n, indices: ix, uv1 = [] } = m0.terrain;
const [ls, rv, seen] = [new Map<string, Set<number>>(), new Set<number>(), new Set<string>()];
let dup = 0;
for (let i = 0; i < ix.length; i += 3) {
  const [a, b, d] = [ix[i]!, ix[i + 1]!, ix[i + 2]!];
  if (a === b || b === d || a === d || n[a * 3 + 1]! < 0.5) continue;
  const [cx, y, cz] = [
    (p[a * 3]! + p[b * 3]! + p[d * 3]!) / 3,
    p[a * 3 + 1]!,
    (p[a * 3 + 2]! + p[b * 3 + 2]! + p[d * 3 + 2]!) / 3,
  ];
  const tk = cx.toFixed(3) + ':' + y.toFixed(3) + ':' + cz.toFixed(3);
  dup += +seen.has(tk);
  seen.add(tk);
  const ck = Math.floor(cx) + ',' + Math.floor(cz);
  ls.set(ck, (ls.get(ck) ?? new Set()).add(dec(uv1[a * 2 + 1]!)));
  if (y % 1 > 0.01) rv.add(+(y % 1).toFixed(3));
}
const smOf = (ps: readonly number[]) =>
  new Set(
    ps.flatMap((_, i) =>
      i % 3 || ps[i] ? [] : [`${ps[i + 2]!.toFixed(3)}:${ps[i + 1]!.toFixed(3)}`],
    ),
  );
assert.ok(
  [...ls.values()].some((v) => v.size >= 2) &&
    rv.has(0.22) &&
    !dup &&
    [...smOf(m0.terrain.positions)].some((k) => smOf(m1.terrain.positions).has(k)),
);
