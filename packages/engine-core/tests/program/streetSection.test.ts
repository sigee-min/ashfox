import assert from 'node:assert/strict';
import { packWorldBuffer, unpackWorldFromBuffer } from '../../../asset-build/src/node/worldShared';
import * as ss from '../../src/compiler/world/pcg/streetSection';
import { buildVoxelRegionMesh as mesh } from '../../src/export/targets/gltf/world/worldMesh';
import { decodeDraftSurface as dec } from '../../src/export/targets/gltf/world/worldTerrainAo';
import { virtualLibraryLogicalPath as vlp } from '../../src/project/stdlib/resolve';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { loadStdLibsCached } from '../support/stdlibs';

const e = { kind: 'curb' as const, height: 0.22 };
const dr = {
  drainStations: ss.resolveDrainStationsFromPoints([
    [0, 12, 0],
    [0, 10, 24],
    [0, 12, 48],
  ]),
};
const got = [ss.sampleStreetEdge(e, 24, 48, dr)?.verge, ss.sampleStreetEdge(e, 6, 48, dr)?.verge];
assert.deepEqual(
  [...got, ss.sampleStreetEdge(e, 24, 48)?.verge, ss.worldToCell(-0.5)],
  ['drain', 'curb', 'curb', -1],
);
assert.equal(ss.sampleStreetEdge({ kind: 'none', height: 0 }, 12, 48), null);
const fs = new Map(
  [...loadStdLibsCached()].map(([s, src]) => [vlp(s), { path: vlp(s), source: src }]),
);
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
type OW = Record<number, readonly string[]>;
const [lg, sm, lo, so]: [ss.StreetSectionMap, ss.StreetSectionMap, OW, OW] = [{}, {}, {}, {}];
const r = (o: ss.StreetSectionMap, ow: OW, x: number, z: number, s: number) =>
  ss.resolveWorldStreetBorders(
    w.heightfield,
    w.roads,
    w.settlements,
    w.heightfield.roadBindings,
    5,
    o,
    { window: { minX: x, minZ: z, maxX: x + s, maxZ: z + s }, owners: ow },
  );
r(lg, lo, -32, -32, 64);
for (const z of [16, -32, 0, -16]) for (const x of [0, -16, 16, -32]) r(sm, so, x, z, 16);
assert.deepEqual([sm, so], [lg, lo]);
const ep = packWorldBuffer({ ...w, curbProfile: { ...w.curbProfile, sections: {} } }, false);
assert.deepEqual(unpackWorldFromBuffer('e', ep.buffer, ep.layout).curbProfile.sections, {});
const { buffer: mb, layout: ml } = packWorldBuffer(w, false);
const uw = unpackWorldFromBuffer('m', mb, ml);
assert.deepEqual(uw.curbProfile.sections, w.curbProfile.sections);
for (const k of ['drop', 'extra', 'piece']) {
  const o = JSON.parse(new TextDecoder().decode(new Uint8Array(mb, ml.metaOffset, ml.metaLength)));
  if (k === 'drop') delete o.curbProfile.sections;
  else if (k === 'extra') o.curbProfile.x = 1;
  else o.curbProfile.sections = { [ss.cellKey(0, 0)]: { pieces: [{ bad: 1 }] } };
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
  const g = (o: number) => (p[a * 3 + o]! + p[b * 3 + o]! + p[d * 3 + o]!) / 3;
  const [cx, cy, cz] = [g(0), p[a * 3 + 1]!, g(2)];
  const tk = `${cx.toFixed(3)}:${cy.toFixed(3)}:${cz.toFixed(3)}`;
  dup += seen.has(tk) ? 1 : 0;
  seen.add(tk);
  const ck = `${Math.floor(cx)},${Math.floor(cz)}`;
  ls.set(ck, (ls.get(ck) ?? new Set()).add(dec(uv1[a * 2 + 1]!)));
  if (cy % 1 > 0.01) rv.add(+(cy % 1).toFixed(3));
}
const smOf = (ps: readonly number[]) => {
  const s = new Set<string>();
  for (let i = 0; i < ps.length; i += 3)
    if (Math.abs(ps[i]!) < 1e-4) s.add(`${ps[i + 2]!.toFixed(3)}:${ps[i + 1]!.toFixed(3)}`);
  return s;
};
assert.ok([...ls.values()].some((s) => s.size >= 2) && rv.has(0.22) && !dup);
assert.ok([...smOf(m0.terrain.positions)].some((k) => smOf(m1.terrain.positions).has(k)));
