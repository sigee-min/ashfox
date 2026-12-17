import assert from 'node:assert/strict';

import { compiledModelToProjectDocument, type PlaneNode } from '../../src';
import { packCharts } from '../../src/compiler/program/asset/texture/pack';
import {
  DEFAULT_CHART_PBR,
  synthesizeAtlasPbr,
  type ChartPbrGridEntry,
  type ChartPbrSettings,
} from '../../src/compiler/program/asset/texture/pbr';
import { createPaintGridFactory } from '../../src/compiler/program/asset/texture/raster';
import { insetChartUvs, remapUvsByRect } from '../../src/export/targets/gltf/material/atlasPack';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { compileGltfCubePrimitiveData } from '../../src/export/targets/gltf/mesh/cube';
import { compileGltfPlanePrimitiveData } from '../../src/export/targets/gltf/mesh/plane';
import { AUTO_ATLAS_GUTTER_PX } from '../../src/textures/atlas/contract';
import { rasterizeTextureSpec } from '../../src/textures/textureRecipe/raster';
import { compileDemoModel as compileModel, MINIMAL_RIG_SKELETON } from './asset/fixture';

const alphaAt = (rgba: { at(i: number): number | undefined }, w: number, x: number, y: number) =>
  rgba.at((y * w + x) * 4 + 3)!;
const rgbAt = (rgba: { at(i: number): number | undefined }, w: number, x: number, y: number) => [
  rgba.at((y * w + x) * 4)!,
  rgba.at((y * w + x) * 4 + 1)!,
  rgba.at((y * w + x) * 4 + 2)!,
];

// 1. Auto-packed charts maintain >= 2px gutter and >= 1px border margin; explicit atlas expands or fails closed.
{
  const specs = [
    { id: 'box_a', width: 16, height: 12 },
    { id: 'cutout_b', width: 14, height: 12 },
    { id: 'box_c', width: 20, height: 8 },
  ];
  const packed = packCharts(specs, null);
  assert.ok(packed);
  const rects = specs.map((s) => ({ ...s, o: packed.origins.get(s.id)! }));
  for (const r of rects) {
    assert.ok(
      r.o[0] >= 1 &&
        r.o[1] >= 1 &&
        r.o[0] + r.width + 1 <= packed.atlas[0] &&
        r.o[1] + r.height + 1 <= packed.atlas[1],
    );
  }
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const [a, b] = [rects[i]!, rects[j]!];
      const sepX = Math.max(b.o[0] - (a.o[0] + a.width), a.o[0] - (b.o[0] + b.width));
      const sepY = Math.max(b.o[1] - (a.o[1] + a.height), a.o[1] - (b.o[1] + b.height));
      assert.ok(Math.max(sepX, sepY) >= AUTO_ATLAS_GUTTER_PX);
    }
  }
  const expanded = packCharts([{ id: 'full_block', width: 64, height: 32 }], [64, 64]);
  assert.ok(expanded);
  assert.deepEqual(expanded.atlas, [128, 64]);
  assert.deepEqual(expanded.origins.get('full_block'), [1, 1]);
  assert.equal(packCharts([{ id: 'too_big', width: 16, height: 10 }], [8, 8]), null);
}

// 2. Cutout flat charts get alpha=0 1px perimeter, box charts get 1px edge-clamp extrusion, glTF UVs inset inward.
{
  const source = `ashfox 1
model main {
  ${MINIMAL_RIG_SKELETON}
  resource Skin : surface_contract { chart hull { layout = box; coverage = opaque; } chart leaf { layout = flat; coverage = binary; } material = cutout; }
  surface coat: Skin {
    material = cutout;
    texture main_tex {
      background = bg; background_alpha = 255;
      palette { bg = #101010; bark = (#5a3a22, #8a5a36, #b57c50); leafc = (#205020, #388038, #58b058); }
      chart hull { layout = box; fill = bark; }
      chart leaf { layout = flat; mask { rect full { at = (0px, 0px); size = (4px, 4px); } } fill = leafc; }
      grain none;
    }
  }
  component Body {
    requires rig skeleton: R; requires surface skin: Skin; bind bone root to skeleton.root;
    geometry { bone root {
      cube block { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.hull; }
      plane card { at = (0u, 4u, 0u); size = (4u, 4u); u_axis = (1u, 0u, 0u); v_axis = (0u, 1u, 0u); surface = skin.leaf; }
    } }
  }
  settings { density = 16; forward = north; } skeleton = S; use body : Body { skeleton = R; skin = coat; }
}`;
  for (const explicit of [false, true]) {
    const placed = explicit
      ? source
          .replace('fill = bark;', 'at = (0px, 0px); fill = bark;')
          .replace('fill = leafc;', 'at = (0px, 16px); fill = leafc;')
      : source;
    assert.ok(compileModel(placed).ok);
    for (const [fill, code] of [
      ['', 'asset.texture.missing-property'],
      ['fill = bg;', 'asset.texture.ramp-required'],
    ] as const) {
      const invalid = compileModel(placed.replace('fill = bark;', fill));
      assert.equal(invalid.ok, false, `Expected ${code}`);
      assert.ok(invalid.diagnostics.some((d) => d.code === code));
    }
  }
  const res = compileModel(source);
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (res.ok && res.products[0]?.kind === 'model') {
    const doc = res.products[0].model;
    const tex = Object.values(doc.textures)[0]!;
    const raster = rasterizeTextureSpec(tex.width, tex.height, tex.raster!);
    const cube = Object.values(doc.scene.nodes).find((n) => n.kind === 'cube')!;
    const plane = Object.values(doc.scene.nodes).find((n) => n.kind === 'plane')! as PlaneNode;
    assert.ok(cube.kind === 'cube' && plane.kind === 'plane');
    const [lx0, ly0, lx1, ly1] = plane.faces.front.uv!;
    for (let x = lx0 - 1; x <= lx1; x += 1) {
      assert.equal(alphaAt(raster.rgba, tex.width, x, ly0 - 1), 0);
      assert.equal(alphaAt(raster.rgba, tex.width, x, ly1), 0);
    }
    for (let y = ly0; y < ly1; y += 1) {
      assert.equal(alphaAt(raster.rgba, tex.width, lx0 - 1, y), 0);
      assert.equal(alphaAt(raster.rgba, tex.width, lx1, y), 0);
    }
    assert.equal(alphaAt(raster.rgba, tex.width, lx0, ly0), 255);
    const northUv = cube.faces.north.uv!;
    const [boxOx, boxOy, boxW, boxH] = [northUv[0] - 4, northUv[1] - 4, 16, 8];
    assert.deepEqual(
      rgbAt(raster.rgba, tex.width, boxOx - 1, boxOy),
      rgbAt(raster.rgba, tex.width, boxOx, boxOy),
    );
    assert.deepEqual(
      rgbAt(raster.rgba, tex.width, boxOx + boxW, boxOy + boxH - 1),
      rgbAt(raster.rgba, tex.width, boxOx + boxW - 1, boxOy + boxH - 1),
    );
    assert.deepEqual(
      rgbAt(raster.rgba, tex.width, boxOx, boxOy - 1),
      rgbAt(raster.rgba, tex.width, boxOx, boxOy),
    );
    const projectDoc = compiledModelToProjectDocument(doc);
    const opts = {
      writer: new GltfBinaryWriter(),
      unitScale: 1,
      materialByTextureId: new Map([[tex.id, 0]]),
      singleSidedMaterialByTextureId: new Map([[tex.id, 0]]),
    };
    const planePrims = compileGltfPlanePrimitiveData(projectDoc, plane, opts);
    assert.ok(planePrims.length > 0);
    const pUvs = Array.from(planePrims[0]!.uvs!);
    const pUs = pUvs.filter((_, idx) => idx % 2 === 0);
    const pVs = pUvs.filter((_, idx) => idx % 2 === 1);
    assert.ok(
      Math.min(...pUs) > lx0 / tex.width &&
        Math.max(...pUs) < lx1 / tex.width &&
        Math.min(...pVs) > ly0 / tex.height &&
        Math.max(...pVs) < ly1 / tex.height,
    );
    const cubePrims = compileGltfCubePrimitiveData(projectDoc, cube, opts);
    assert.ok(cubePrims.length > 0 && cubePrims.every((cp) => cp.uvs));
  }
}

// 3. insetChartUvs preserves tiled out-of-range UVs, handles 1x1 rects, and composes with remapUvsByRect.
{
  const inset = insetChartUvs([0, 0, 1, 0, 1, 1, 0, 1], 16, 16)!;
  const eps = 1 / 256;
  assert.ok(Math.abs(inset[0]! - eps) < 1e-9 && Math.abs(inset[2]! - (1 - eps)) < 1e-9);
  const tiny = insetChartUvs([0, 0, 1 / 64, 1 / 64], 64, 64)!;
  assert.ok(tiny[0]! > 0 && tiny[2]! < 1 / 64 && tiny[0]! < tiny[2]!);
  assert.deepEqual(insetChartUvs([-0.5, 0, 1.5, 1], 64, 64)!, [-0.5, 0, 1.5, 1]);
  const remapped = remapUvsByRect(inset, { u0: 0.25, v0: 0.5, uSpan: 0.5, vSpan: 0.25 })!;
  assert.ok(
    remapped[0]! > 0.25 && remapped[2]! < 0.75 && remapped[1]! > 0.5 && remapped[5]! < 0.75,
  );
}

// 4. Multi-surface models with matching declared atlas harmonize smoothly if gutter triggers expansion.
{
  const source = `ashfox 1
model main {
  ${MINIMAL_RIG_SKELETON}
  resource BigSkin : surface_contract { chart hull { layout = box; coverage = opaque; } material = opaque; }
  resource SmallSkin : surface_contract { chart cap { layout = box; coverage = opaque; } material = opaque; }
  surface big_tex: BigSkin { material = opaque; texture atlas { atlas = (64px, 64px); background = bg; background_alpha = 255; palette { bg = #101010; tone = (#304050, #506070, #708090); } chart hull { layout = box; fill = tone; } grain none; } }
  surface small_tex: SmallSkin { material = opaque; texture atlas { atlas = (64px, 64px); background = bg; background_alpha = 255; palette { bg = #101010; tone = (#503030, #705050, #907070); } chart cap { layout = box; fill = tone; } grain none; } }
  component Body {
    requires rig skeleton: R; requires surface big_s: BigSkin; requires surface small_s: SmallSkin; bind bone root to skeleton.root;
    geometry { bone root {
      cube big_box { at = (-8u, 0u, -8u); size = (16u, 16u, 16u); surface = big_s.hull; }
      cube small_box { at = (-2u, 16u, -2u); size = (4u, 4u, 4u); surface = small_s.cap; }
    } }
  }
  settings { density = 16; forward = north; } skeleton = S; use body : Body { skeleton = R; big_s = big_tex; small_s = small_tex; }
}`;
  const res = compileModel(source);
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (res.ok && res.products[0]?.kind === 'model') {
    const textures = Object.values(res.products[0].model.textures);
    assert.deepEqual(
      textures.map((t) => [t.width, t.height]),
      [
        [128, 64],
        [128, 64],
      ],
    );
  }
}

// 5. Normal-map synthesis: adjacent flat chart stays neutral and zero-strength skips height buffer allocation.
{
  const makeGrid = createPaintGridFactory(
    new Map([['white', { kind: 'color', color: '#ffffff' }]]),
  );
  const chart = (
    x: number,
    w: number,
    h: number,
    pbr: ChartPbrSettings,
    grain: 'none' | 'wood' | 'brushed' = 'none',
  ): ChartPbrGridEntry => {
    const grid = makeGrid(w, h);
    grid.values.fill(1);
    return {
      origin: [x, 0],
      width: w,
      height: h,
      pbr,
      grid,
      regions: [{ x: 0, y: 0, width: w, height: h, pointAt: (lx, ly) => [lx, ly, 0] }],
      regionGrainModes: [grain],
    };
  };
  const flat = chart(0, 4, 4, DEFAULT_CHART_PBR);
  const active = chart(4, 8, 4, { ...DEFAULT_CHART_PBR, normalStrength: 1 }, 'brushed');
  const readMixedNormal = () =>
    synthesizeAtlasPbr(12, 4, [flat, active], DEFAULT_CHART_PBR)?.normal;
  const normal = readMixedNormal();
  assert.ok(normal);
  assert.deepEqual(readMixedNormal(), normal);
  for (let y = 0; y < 4; y += 1)
    for (let x = 0; x < 4; x += 1) {
      const o = (y * 12 + x) * 4;
      assert.deepEqual(Array.from(normal.rgba.subarray(o, o + 4)), [128, 128, 255, 255]);
    }
  const atlasSize = 4096;
  const zeroStrength = chart(
    atlasSize - 2,
    2,
    1,
    { ...DEFAULT_CHART_PBR, normalStrength: 0 },
    'wood',
  );
  const OriginalFloat32Array = globalThis.Float32Array;
  globalThis.Float32Array = new Proxy(OriginalFloat32Array, {
    construct(target, args, newTarget) {
      assert.notEqual(
        args[0],
        atlasSize * atlasSize,
        'inactive normal synthesis allocated heights',
      );
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    assert.equal(
      synthesizeAtlasPbr(atlasSize, atlasSize, [flat, zeroStrength], DEFAULT_CHART_PBR)?.normal,
      undefined,
    );
  } finally {
    globalThis.Float32Array = OriginalFloat32Array;
  }
}
