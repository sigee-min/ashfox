import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ART_DIRECTION_BOUNDS as B,
  ART_DIRECTION_LUMINANCE_BANDS as BANDS,
  type ArtDirectionBandId,
} from '../../../library/sdk/spec/artDirection';
import { SURFACE_CLASSES, SURFACE_CLASS_IDS } from '../../../library/sdk/spec/surface';
import { readRecordModule } from '../../src/project/stdlib/records';
import { DEFAULT_ASHFOX_SETTINGS } from '../../src/settings';
import { srgbChannelToLinear } from '../../src/textures/colorSpace';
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
  if (id === 'cobble_road_texture') {
    // Measure grain on stone faces, excluding the jumps across mortar.
    let total = 0;
    let pairs = 0;
    for (let i = 1; i < b.height.length; i++) {
      if (i % b.size === 0 || Math.min(b.height[i - 1]!, b.height[i]!) < b.reliefDepthM * 0.6)
        continue;
      total += Math.abs(b.roughness[i]! - b.roughness[i - 1]!);
      pairs++;
    }
    assert.ok(total / pairs > 0.009, 'cobble face roughness');
  }
  const lumas: number[] = [];
  let cut = false;
  for (let i = 0; i < 128 * 128; i++) {
    if (b.rgba[i * 4 + 3] === 0) {
      cut = true;
      continue;
    }
    const rgb = [0, 1, 2].map((c) => srgbChannelToLinear(b.rgba[i * 4 + c]! / 255));
    const luma = 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
    if (id === 'crown_oak' && luma < 0.06) assert.ok(rgb[1]! > 2 * rgb[2]!, id);
    assert.ok(
      (band === null ? luma : Math.min(...rgb)) >= B.nonmetalAlbedoMin - 0.002 &&
        Math.max(...rgb) <= B.nonmetalAlbedoMax + 0.002 &&
        b.roughness[i]! >= B.dryRoughnessMin - 1e-4 &&
        b.roughness[i]! <= B.dryRoughnessMax + 1e-4 &&
        b.ao[i]! >= 0.34,
      id,
    );
    lumas.push(luma);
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
const baseOv = recipes.get('grass_side_texture')!;
assert.equal(baseOv.schema, 'surface_texture');
const ovRepro = {
  ...baseOv.value,
  layers: [
    {
      ...baseOv.value.layers[0]!,
      lip: 0.24,
      amplitude: 0,
      width: 0,
      phase: 0,
      under_ramp: ['#121212', '#222222', '#292929'],
      amount: 1,
    },
  ],
};
const ovDark = { ...ovRepro, ramp: ['#101812', '#18241a', '#202e22', '#263628'] };
const ovBright = {
  ...ovRepro,
  ramp: ['#f2d8c0', '#f6e4d0', '#faf0dc'],
  layers: [{ ...ovRepro.layers[0]!, under_ramp: ['#f0d0b0', '#f5dec0', '#faecc8'] }],
};
const defB = DEFAULT_ASHFOX_SETTINGS.blocks;
const hiB = { ...defB, groundContrastMax: defB.groundContrastMax * 2, maxColors: 6 };
const hiQ = { ...hiB, maxColors: 5 };
const neut = ['#d8d8d8', '#e8e8e8', '#f5f5f5'];
const allNeut = { ...ovRepro, ramp: neut, layers: [{ ...ovRepro.layers[0]!, under_ramp: neut }] };
const ovChecks = [
  [128, defB, [0, 30, 32], ovRepro, true],
  [512, defB, [0, 122, 128], ovRepro, true],
  [128, hiB, [0, 30, 32], ovRepro, true],
  [512, hiB, [0, 122, 128], ovRepro, true],
  [128, hiQ, [0, 30, 32], ovRepro, true],
  [512, hiQ, [0, 122, 128], ovRepro, true],
  [128, defB, [0, 30, 32], ovDark, true],
  [512, defB, [0, 122, 128], ovDark, true],
  [128, hiB, [0, 30, 32], ovDark, true],
  [512, hiB, [0, 122, 128], ovDark, true],
  [128, defB, [0, 30, 32], ovBright, true],
  [512, defB, [0, 122, 128], ovBright, true],
  [128, hiB, [0, 30, 32], ovBright, true],
  [512, hiB, [0, 122, 128], ovBright, true],
  [128, defB, [0, 30, 64], baseOv.value, true],
  [512, defB, [0, 122, 256], baseOv.value, true],
  [128, hiB, [0, 30, 64], baseOv.value, true],
  [512, hiB, [0, 122, 256], baseOv.value, true],
  [128, defB, [32], { ...ovRepro, metallic: 0.9 }, false],
  [128, defB, [0], { ...ovRepro, ramp: neut }, false],
  [128, defB, [0, 32], allNeut, false],
  [512, defB, [0, 128], allNeut, false],
] as const;
const decLin = (v: number) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
for (const [px, blocks, rows, rec, clamped] of ovChecks) {
  const b = bakePbrSurfaceTile(rec, px, blocks);
  assert.deepEqual(b.rgba, bakePbrSurfaceTile(rec, px, blocks).rgba, `${px}:${clamped}`);
  if (!clamped) {
    for (const row of rows) {
      const l = decLin(b.rgba[row * px * 4]!);
      assert.ok(
        rec.metallic > 0 ? l < B.nonmetalAlbedoMin - 0.002 : l > B.nonmetalAlbedoMax + 0.002,
      );
    }
    continue;
  }
  if (rec !== baseOv.value) {
    assert.ok(
      b.height[rows[0]! * px]! > b.height[rows[1]! * px]! &&
        b.height[rows[1]! * px]! > b.height[rows[2]! * px]!,
    );
  }
  for (let i = 0; i < px * px; i++) {
    for (let c = 0; c < 3; c++) {
      const l = decLin(b.rgba[i * 4 + c]!);
      assert.ok(l >= B.nonmetalAlbedoMin - 0.002 && l <= B.nonmetalAlbedoMax + 0.002);
    }
    assert.ok(
      b.roughness[i]! >= B.dryRoughnessMin - 1e-4 && b.roughness[i]! <= B.dryRoughnessMax + 1e-4,
    );
    assert.ok(b.ao[i]! >= 0.34);
  }
  for (const row of rows) assert.equal(b.rgba[row * px * 4 + 3], 255);
}
for (const [px, blocks, lip, turf, soil, nearR, midR, neutR, ceil] of [
  [128, defB, 0.2365, neut, ovRepro.layers[0]!.under_ramp, 31, 30, 0, true],
  [128, hiQ, 0.2365, neut, ovRepro.layers[0]!.under_ramp, 31, 30, 0, true],
  [512, defB, 0.23685, neut, ovRepro.layers[0]!.under_ramp, 122, 121, 0, true],
  [512, hiQ, 0.23685, neut, ovRepro.layers[0]!.under_ramp, 122, 121, 0, true],
  [128, defB, 0.24, ovDark.ramp, neut, 29, 30, 32, true],
  [128, hiQ, 0.24, ovDark.ramp, neut, 29, 30, 32, false],
  [512, defB, 0.23775, ovDark.ramp, neut, 120, 121, 128, true],
  [512, hiQ, 0.23775, ovDark.ramp, neut, 120, 121, 128, false],
] as const) {
  const rec = {
    ...ovRepro,
    ramp: turf,
    layers: [{ ...ovRepro.layers[0]!, lip, under_ramp: soil }],
  };
  const b = bakePbrSurfaceTile(rec, px, blocks);
  assert.deepEqual(b.rgba, bakePbrSurfaceTile(rec, px, blocks).rgba, `mix:${px}:${lip}`);
  for (let c = 0; c < 3; c++) {
    const lNear = decLin(b.rgba[nearR * px * 4 + c]!);
    const lMid = decLin(b.rgba[midR * px * 4 + c]!);
    const lNeut = decLin(b.rgba[neutR * px * 4 + c]!);
    assert.ok(lNear >= B.nonmetalAlbedoMin - 0.002 && lNear <= B.nonmetalAlbedoMax + 0.002);
    assert.ok(lMid > lNear && lMid < lNeut);
    if (ceil) assert.ok(lNeut > B.nonmetalAlbedoMax + 0.002);
  }
  for (const r of [nearR, midR, neutR]) {
    assert.equal(b.rgba[r * px * 4 + 3], 255);
    assert.ok(
      b.roughness[r * px]! >= B.dryRoughnessMin - 1e-4 &&
        b.roughness[r * px]! <= B.dryRoughnessMax + 1e-4,
    );
    assert.ok(b.ao[r * px]! >= 0.34);
  }
}
