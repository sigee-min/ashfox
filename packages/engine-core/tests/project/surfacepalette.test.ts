import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ART_DIRECTION_BOUNDS as B,
  ART_DIRECTION_LUMINANCE_BANDS as BANDS,
  type ArtDirectionBandId,
} from '../../../library/sdk/spec/artDirection';
import { SURFACE_CLASSES, SURFACE_CLASS_IDS } from '../../../library/sdk/spec/surface';
import { readRecordModule } from '../../src/project/stdlib/records';
import { srgbChannelToLinear } from '../../src/textures/colorSpace';
import { tileSurfaceNormals } from '../../src/textures/surface/normals';
import { bakePbrSurfaceTile } from '../../src/textures/surface/pbrPack';

for (const id of SURFACE_CLASS_IDS)
  assert.equal(SURFACE_CLASSES[id].clearcoat === B.dryCoatMax, id !== 'glass' && id !== 'metal');
const load = (d: string) => {
  const p = `packages/library/std/${d}.ashfox`;
  return [...readRecordModule(p, fs.readFileSync(p, 'utf8')).typedDesigns];
};
const recipes = new Map(
  [
    ...load('world/surface/textures'),
    ...load('structure/surface/textures'),
    ...load('structure/surface/blocks'),
    ...load('world/leaf/canopy'),
  ].filter(([, e]) => e.schema === 'surface_texture' || e.schema === 'leaf_cluster'),
);
for (const [id, e] of recipes)
  if (e.schema === 'surface_texture') assert.equal(e.value.contrast, 1, `${id}.contrast`);
const bands = {
  roofs: ['arch_roof_slate_texture', 'arch_roof_clay_texture'],
  terrain: [
    'grass_top_texture',
    'arch_oak_log_texture',
    'arch_birch_log_texture',
    'arch_deadwood_bark_texture',
  ],
  roads: ['cobble_road_texture', 'asphalt_road_texture'],
  walls: ['arch_brick_urban_texture', 'arch_stone_brick_texture', 'arch_plaster_clean_texture'],
};
const tol = B.defaultLuminanceTolerance;
const check = (id: string, band: ArtDirectionBandId | null): number => {
  const e = recipes.get(id)!;
  assert.ok(e && (e.schema === 'surface_texture' || e.schema === 'leaf_cluster'), id);
  const b = bakePbrSurfaceTile(e.value, 128);
  assert.deepEqual(b.rgba, bakePbrSurfaceTile(e.value, 128).rgba, id);
  const lumas: number[] = [];
  let cut = false;
  for (let i = 0; i < 128 * 128; i++) {
    if (b.rgba[i * 4 + 3] === 0) {
      cut = true;
      continue;
    }
    const rgb = [0, 1, 2].map((c) => srgbChannelToLinear(b.rgba[i * 4 + c]! / 255));
    assert.ok(
      rgb.every((c) => c >= B.nonmetalAlbedoMin - 0.002 && c <= B.nonmetalAlbedoMax + 0.002) &&
        b.roughness[i]! >= B.dryRoughnessMin - 1e-4 &&
        b.roughness[i]! <= B.dryRoughnessMax + 1e-4 &&
        b.ao[i]! >= 0.34,
      id,
    );
    lumas.push(0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!);
  }
  assert.ok(lumas.length > 0 && (band !== null || cut), id);
  const y = lumas.reduce((s, v) => s + v, 0) / lumas.length;
  if (band !== null) {
    const dev = lumas.map((v) => Math.abs(v - y) / y);
    assert.ok(
      dev.filter((d) => d <= tol).length / dev.length >= 0.7 &&
        dev.filter((d) => d > 0.22).length / dev.length <= 0.1 &&
        y >= BANDS[band].min * (1 - tol) &&
        y <= BANDS[band].max * (1 + tol),
      id,
    );
  }
  return y;
};
check('crown_oak', null);
const [r, t, rd, w] = (['roofs', 'terrain', 'roads', 'walls'] as const).map(
  (k) => bands[k].reduce((s, id) => s + check(id, k), 0) / bands[k].length,
);
assert.ok(r! < t! && t! < rd! && rd! < w!);
const grass = recipes.get('grass_top_texture')!;
assert.ok(grass && grass.schema === 'surface_texture');
for (const px of [256, 512] as const) {
  const b = bakePbrSurfaceTile(grass.value, px);
  const n = tileSurfaceNormals('grass_top_texture', new Map([['grass_top_texture', b]]));
  let [tilt, rLo, rHi] = [0, 1, 0];
  for (let i = 0; i < px * px; i++) {
    tilt += Math.hypot(n[i * 3]!, n[i * 3 + 1]!);
    [rLo, rHi] = [Math.min(rLo, b.roughness[i]!), Math.max(rHi, b.roughness[i]!)];
  }
  const ok = (t: number) =>
    t > 0.08 &&
    rLo >= B.dryRoughnessMin - 1e-4 &&
    rHi <= B.dryRoughnessMax + 1e-4 &&
    rHi - rLo >= 0.04;
  assert.ok(ok(tilt / (px * px)) && !ok(0), `grass@${px}`);
}
