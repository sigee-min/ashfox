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
const [sn, a0] = [ss.sampleStreetEdge({ kind: 'none', height: 0 }, 12, 48), ss.worldToCell(-0.5)];
assert.deepEqual(
  [s(24, ds)?.verge, s(6, ds)?.verge, s(24)?.verge, sn, a0],
  ['drain', 'curb', 'curb', null, -1],
);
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
const bA = [w.heightfield, w.roads, w.settlements, w.heightfield.roadBindings] as const;
const [lg, sm, lo, so] = [{}, {}, {}, {}];
const run = (o: Record<number, SR>, ow: Record<number, readonly string[]>, x: number, z: number) =>
  ss.resolveWorldStreetBorders(...bA, o, {
    window: { minX: x, minZ: z, maxX: x + (ow === lo ? 64 : 16), maxZ: z + (ow === lo ? 64 : 16) },
    owners: ow,
  });
run(lg, lo, -32, -32);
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
const [ls, rv, e] = [new Map<string, Set<number>>(), new Set<number>(), new Map<string, number>()];
for (let i = 0; i < ix.length; i += 3) {
  const [a, b, d] = [ix[i]!, ix[i + 1]!, ix[i + 2]!];
  if (a === b || b === d || a === d || n[a * 3 + 1]! < 0.5) continue;
  const k = `${Math.floor((p[a * 3]! + p[b * 3]! + p[d * 3]!) / 3)},${Math.floor((p[a * 3 + 2]! + p[b * 3 + 2]! + p[d * 3 + 2]!) / 3)}`;
  ls.set(k, (ls.get(k) ?? new Set()).add(dec(uv1[a * 2 + 1]!)));
  if (p[a * 3 + 1]! % 1 > 0.01) rv.add(+(p[a * 3 + 1]! % 1).toFixed(3));
}
for (const { pieces } of Object.values(w.streetSections)) {
  let a2 = e.clear() ?? 0;
  const add = (x: number, z: number, X: number, Z: number) => {
    a2 += X * z - x * Z;
    if (ss.sideOfCellEdge(x, z, X, Z) < 0)
      e.set(`${x},${z}>${X},${Z}`, (e.get(`${x},${z}>${X},${Z}`) ?? 0) + 1);
  };
  for (const pc of pieces) ss.forEachPieceEdge(pc, add);
  const ok = [...e].every(([k, c]) => c === 1 && e.get(k.split('>').reverse().join('>')) === 1);
  assert.ok(a2 === 512 && ok);
}
const sOf = (q: readonly number[]) =>
  new Set(q.flatMap((_, i) => (i % 3 || q[i] ? [] : [`${q[i + 2]!.toFixed(3)}:${q[i + 1]!}`])));
const seam = [...sOf(p)].some((k) => sOf(m1!.positions).has(k));
const mixed = [...ls.values()].some((v) => v.size >= 2);
assert.ok(p.length === mw!.positions.length && rv.has(0.22) && seam && mixed);
const { heightfield: hf } = w;
const [rm, rs] = [new Float32Array(hf.roadMask), new Uint8Array(hf.roadSurface)];
[rm[gi(hf, -19.5, 0.5)], rm[gi(hf, -19.5, -0.5)]] = [1, 1];
[rs[gi(hf, -19.5, 0.5)], rs[gi(hf, -19.5, -0.5)]] = [5, 9];
const [h2, bx] = [{ ...hf, roadMask: rm, roadSurface: rs }, [0, 0, 16, 0, 16, 16, 0, 16]];
const eOf = (tile: string) => {
  const streetSections = {
    [ss.cellKey(-20, -1)]: { pieces: [{ pts: bx, tile, curbH: 0, edge: 'none' as const }] },
  };
  const tm = mesh({ ...w, heightfield: h2, streetSections }, -24, -4, 8, 1, {}).terrain;
  const f = (v: number, j: number) =>
    !(j % 6) && tm.normals[v * 3 + 1]! > 0.5 && tm.positions[v * 3] === -20;
  const i = tm.indices.find((v, j) => f(v, j) && tm.positions[v * 3 + 2] === 1)!;
  return ((tm.faceEdge![i * 2]! | (tm.faceEdge![i * 2 + 1]! << 8)) >> 9) & 7;
};
assert.deepEqual([eOf('asphalt_road'), eOf('sidewalk_paver')], [0, 3]);
