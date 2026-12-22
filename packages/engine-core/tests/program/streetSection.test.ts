import assert from 'node:assert/strict';
import { packWorldBuffer, unpackWorldFromBuffer } from '../../../asset-build/src/node/worldShared';
import type { StreetSectionRecord as SR } from '../../src/compiler/world/contract';
import * as ss from '../../src/compiler/world/pcg/streetSection';
import { columnGridIndex as gi } from '../../src/export/targets/gltf/world/worldColumns';
import { buildVoxelRegionMesh as mesh } from '../../src/export/targets/gltf/world/worldMesh';
import { decodeDraftSurface as dec } from '../../src/export/targets/gltf/world/worldTerrainAo';
import { virtualLibraryLogicalPath as vlp } from '../../src/project/stdlib/resolve';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { loadStdLibsCached } from '../support/stdlibs';
const ds = ss.resolveDrainStationsFromPoints([0, 24, 48].map((z) => [0, z - 24 ? 12 : 10, z]));
const s = (t: number, d?: readonly number[]) =>
  ss.sampleStreetEdge({ kind: 'curb', height: 0.22 }, t, 48, d ? { drainStations: d } : undefined);
const sn = ss.sampleStreetEdge({ kind: 'none', height: 0 }, 12, 48);
assert.deepEqual(
  [s(24, ds)?.verge, s(6, ds)?.verge, s(24)?.verge, sn],
  ['drain', 'curb', 'curb', null],
);
assert.equal(ss.worldToCell(-0.5), -1);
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
const run = (o: M<SR>, ow: M<readonly string[]>, minX: number, minZ: number, n = 16) =>
  ss.resolveWorldStreetBorders(...bArgs, o, {
    window: { minX, minZ, maxX: minX + n, maxZ: minZ + n },
    owners: ow,
  });
run(lg, lo, -32, -32, 64);
for (const z of [16, -32, 0, -16]) for (const x of [0, -16, 16, -32]) run(sm, so, x, z);
assert.deepEqual([sm, so], [lg, lo]);
const ep = packWorldBuffer({ ...w, streetSections: {} }, false);
const { buffer: mb, layout: ml } = packWorldBuffer(w, false);
const uw = unpackWorldFromBuffer('m', mb, ml);
const es = unpackWorldFromBuffer('e', ep.buffer, ep.layout).streetSections;
assert.deepEqual([es, uw.streetSections], [{}, w.streetSections]);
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
const [m0, m1, mw] = [-64, 0, -64].map((x, i) => mesh(i < 2 ? w : uw, x, -64, 64, 1, {}).terrain);
const { positions: p, normals: n, indices: ix, uv1 = [] } = m0!;
const [ls, rv, seen] = [new Map<string, Set<number>>(), new Set<number>(), new Set<string>()];
let dup = 0;
for (let i = 0; i < ix.length; i += 3) {
  const [a, b, d] = [ix[i]!, ix[i + 1]!, ix[i + 2]!];
  if (a === b || b === d || a === d || n[a * 3 + 1]! < 0.5) continue;
  const cx = (p[a * 3]! + p[b * 3]! + p[d * 3]!) / 3;
  const [y, cz] = [p[a * 3 + 1]!, (p[a * 3 + 2]! + p[b * 3 + 2]! + p[d * 3 + 2]!) / 3];
  const tk = `${cx.toFixed(3)}:${y.toFixed(3)}:${cz.toFixed(3)}`;
  dup += +seen.has(tk);
  seen.add(tk);
  const ck = `${Math.floor(cx)},${Math.floor(cz)}`;
  ls.set(ck, (ls.get(ck) ?? new Set()).add(dec(uv1[a * 2 + 1]!)));
  if (y % 1 > 0.01) rv.add(+(y % 1).toFixed(3));
}
const smOf = (q: readonly number[]) =>
  new Set(q.flatMap((_, i) => (i % 3 || q[i] ? [] : [`${q[i + 2]!.toFixed(3)}:${q[i + 1]!}`])));
const ok =
  [...smOf(p)].some((k) => smOf(m1!.positions).has(k)) && [...ls.values()].some((v) => v.size >= 2);
assert.ok(p.length === mw!.positions.length && rv.has(0.22) && !dup && ok);
const hf = w.heightfield;
const [rm, rs] = [new Float32Array(hf.roadMask), new Uint8Array(hf.roadSurface)];
rm[gi(hf, -19.5, 0.5)] = rm[gi(hf, -19.5, -0.5)] = 1;
rs[gi(hf, -19.5, 0.5)] = 5;
rs[gi(hf, -19.5, -0.5)] = 9;
const h2 = { ...hf, roadMask: rm, roadSurface: rs };
const eOf = (t: string) => {
  const pc = [{ pts: [0, 0, 16, 0, 16, 16, 0, 16], tile: t, curbH: 0, edge: 'none' as const }];
  const w2 = { ...w, heightfield: h2, streetSections: { [ss.cellKey(-20, -1)]: { pieces: pc } } };
  const tm = mesh(w2, -24, -4, 8, 1, {}).terrain;
  const f = (v: number, j: number) =>
    !(j % 6) &&
    tm.normals[v * 3 + 1]! > 0.5 &&
    tm.positions[v * 3] === -20 &&
    tm.positions[v * 3 + 2] === 1;
  const i = tm.indices.find(f)!;
  return ((tm.faceEdge![i * 2]! | (tm.faceEdge![i * 2 + 1]! << 8)) >> 9) & 7;
};
assert.deepEqual([eOf('asphalt_road'), eOf('sidewalk_paver')], [0, 3]);
