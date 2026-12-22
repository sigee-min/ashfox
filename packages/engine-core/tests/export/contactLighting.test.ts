import assert from 'node:assert/strict';
import { ART_DIRECTION_CONTACT as C } from '../../../library/sdk/spec/artDirection';
import * as L from '../../src/compiler/structure/mesh/lighting';
import { bakeRoomSurfaceLighting } from '../../src/compiler/structure/interior/contactAo';
import { createTerrainMeshBuffers as buf } from '../../src/export/targets/gltf/world/worldBuffer';
import { packFaceMergeKey } from '../../src/export/targets/gltf/world/worldGreedyFace';
import { emitChunkArchTrims } from '../../src/export/targets/gltf/world/worldArchTrims';
import { emitChunkSubVoxels } from '../../src/export/targets/gltf/world/worldSubVoxel';
import { decodeDraftSurface } from '../../src/export/targets/gltf/world/worldTerrainAo';
import { bakeSkyExposureField } from '../../src/export/targets/gltf/world/worldSkyExposure';
import * as vm from '../../src/export/targets/gltf/world/worldChunkVolume';
import * as cm from '../../src/export/targets/gltf/world/worldColumns';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import { parseWorldSource } from '../../src';
import { compileTestWorld, shelter, VILLAGE_TREE_IMPORTS } from '../support/world';
import { registerTest } from '../support/pending';

type P3 = [number, number, number];
const o = (from: P3, to: P3): L.OrientedOccluderBox => ({ from, to });
const vis = (bs: L.OrientedOccluderBox[], p: P3) =>
  L.finalizeContactVisibility(bs.reduce((s, x) => s + L.boxContactOcclusion(x, ...p, 0, 1, 0), 0));
const forms: [string, L.OrientedOccluderBox[], (d: number) => P3][] = [
  ['floor_wall', [o([0, 0, -1], [2, 2, 0])], (d) => [1, 0, d]],
  ['stair_riser', [o([0, 0, -0.5], [2, 0.5, 0])], (d) => [1, 0, d]],
  ['soffit', [o([0, 1, 0], [2, 1.5, 2])], (d) => [1, 1 - d, 1]],
  ['lamp_base', [o([0.8125, 0, 0.8125], [1.1875, 0.5, 1.1875])], (d) => [1, 0, 1.1875 + d]],
  ['narrow_gap', [o([-1, 0, -1], [0, 2, 0]), o([-1, 0, 0.25], [0, 2, 1.25])], (d) => [d, 0, 0.125]],
];
const run = () => {
  for (const [n, bs, pt] of forms) {
    const vs = [0, 0.1, 0.5, 1].map((d) => vis(bs, pt(d)));
    assert.ok(vs[0]! < 0.65 && vs[3] === 1 && vs.every((v) => v >= C.minVisibility), `${n}: ${vs}`);
    assert.ok(vs.slice(1).every((v, i) => v >= vs[i]!) && vis([], pt(0)) === 1, n);
  }
  assert.equal(vis([o([0, -1, 0], [2, 0, 2])], [1, 0, 1]), 1);
  const bx = (id: string, from_16: P3, to_16: P3, ls = false) => ({
    id,
    from_16,
    to_16,
    tile_id: 'oak',
    layer: (ls ? 'emissive' : 'opaque') as 'opaque',
    collides: !ls,
    contactShade: !ls,
    lightSource: ls,
  });
  const f = bx('f', [0, 0, 0], [32, 4, 32]);
  const wBox = bx('w', [0, 4, 0], [32, 36, 4]);
  const boxes = [f, wBox, bx('e', [8, 4, 16], [12, 12, 20], true)];
  const r = bakeRoomSurfaceLighting(
    { room_id: 'r', units_per_block: 16, clear_path_cells: [], corbel_blocked_cells: [], boxes },
    1,
  );
  assert.ok(r.contactAo.size === 3 && r.skyVisibility.size === 3 && r.warmLight.size === 3);
  const fAo = r.contactAo.get('f')!;
  assert.ok(r.contactAo.get('e')!.every((v) => v === 1));
  assert.ok(Math.min(...fAo) <= 0.501 && fAo.every((v) => v >= C.minVisibility));
  const files = { 'structures/s.ashfox': shelter('s', 4, 4, 4) };
  const u = parseWorldSource(
    `ashfox 1\nworld ao_w {\n${VILLAGE_TREE_IMPORTS}\nimport "../structures/s.ashfox" as s;\nterrain { size = 64u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }\nregion r { landform = continent; at = (0, 0); radius = 60; elevation = 4; climate = temperate; blend = 4; }\nsettlement t { at = (0, 0); radius = 24; safe_zone = 26; tier = hamlet; flatten { falloff_radius = 2; elevation = 4; } buildings { s as p; } }\n}`,
    'ao_w.ashfox',
  );
  const w = { ...compileTestWorld(u, files), caves: [] };
  const sc = cm.ensureChunkColumnScratch(null, 36);
  cm.fillChunkColumnScratch(w, 0, 0, 1, 4, sc);
  const mk = () => {
    const v = buildChunkVoxelVolume(w, sc, 0, 0, 4, 1, 1, { minY: 0, maxY: 4 });
    [v.layers, v.opaqueBits, v.skyLight].forEach((a) => a.fill(0));
    return v;
  };
  const [v, sv, sb, tb] = [mk(), mk(), buf(), buf()];
  const l = v.surface.records.findIndex((_, i) => v.surface.traits[i]?.paneLod === undefined);
  vm.setVoxelLocal(v, 1, 0, 1, l);
  vm.setVoxelLocal(v, 0, 1, 1, l);
  const fld = bakeSkyExposureField(v, w);
  const key = () => (packFaceMergeKey(v, 1, 0, 1, 0, l, 8, fld) >>> 8) & 0xfff;
  const aoDry = key();
  v.wetCol.fill(1);
  assert.ok(key() === aoDry && (aoDry & 7) >= Math.ceil(C.minVisibility * 7));
  v.lightEmitters.add(vm.voxelIndex(v, 1, 1, 2));
  assert.ok((key() & 7) > (aoDry & 7));
  for (const y of [0, 1]) vm.setVoxelLocal(sv, 0, y, 1, l);
  vm.addSubVoxelWorld(sv, 1, 0, 1, 'slab', l, 0);
  emitChunkSubVoxels(sv, w, sb, bakeSkyExposureField(sv, w));
  const us = sb.uv1!.filter((_, i) => i % 2 === 0);
  assert.ok(sb.uv1!.every((u, i) => i % 2 === 0 || decodeDraftSurface(u) === l));
  assert.ok(Math.min(...us) < 0.7 && Math.max(...us) > Math.min(...us) + 0.1);
  const tile = w.surfaces[l]!.id;
  const facadeTrim = [
    { kind: 'box' as const, low: [0, 0, 0] as P3, high: [2, 1, 1] as P3, tile, skip: 0 },
    { kind: 'box' as const, low: [0, 1, 0] as P3, high: [1, 2, 1] as P3, tile, skip: 0 },
  ];
  const [{ structure: sid, position: p }] = w.settlements[0]!.placements;
  const bnd = { minX: p[0] - 16, maxX: p[0] + 16, minZ: p[2] - 16, maxZ: p[2] + 16 };
  const s = { ...w.structures![sid]!, facadeTrim };
  emitChunkArchTrims({ ...w, structures: { ...w.structures, [sid]: s } }, tb, buf(), bnd);
  assert.ok(tb.uv1!.some((u, i) => i % 2 === 0 && u < 0.8));
};
registerTest(Promise.resolve().then(() => (run(), console.log('contact ok'))));
