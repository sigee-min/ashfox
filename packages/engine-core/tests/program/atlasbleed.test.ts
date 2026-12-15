import assert from 'node:assert/strict';

import { compiledModelToProjectDocument, type PlaneNode } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { packCharts } from '../../src/compiler/program/asset/texture/pack';
import { AUTO_ATLAS_GUTTER_PX } from '../../src/textures/atlas/contract';
import { insetChartUvs, remapUvsByRect } from '../../src/export/targets/gltf/material/atlasPack';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { compileGltfCubePrimitiveData } from '../../src/export/targets/gltf/mesh/cube';
import { compileGltfPlanePrimitiveData } from '../../src/export/targets/gltf/mesh/plane';
import { rasterizeTextureSpec } from '../../src/textures/textureRecipe/raster';

const workspaceConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'bleed_test',
  packages: [
    {
      name: 'bleed_test',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'main', path: 'main.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});

const compileModel = (source: string) =>
  compileDirectoryWorkspace(workspaceConfig, [{ path: 'assets/models/main.ashfox', source }]);

const alphaAt = (rgba: { at(i: number): number | undefined }, w: number, x: number, y: number) =>
  rgba.at((y * w + x) * 4 + 3)!;

const rgbAt = (rgba: { at(i: number): number | undefined }, w: number, x: number, y: number) => [
  rgba.at((y * w + x) * 4)!,
  rgba.at((y * w + x) * 4 + 1)!,
  rgba.at((y * w + x) * 4 + 2)!,
];

// 1. Auto-packed charts maintain >= 2px gutter between any two charts and >= 1px border margin.
{
  const packed = packCharts(
    [
      { id: 'box_a', width: 16, height: 12 },
      { id: 'cutout_b', width: 14, height: 12 },
      { id: 'box_c', width: 20, height: 8 },
    ],
    null,
  );
  assert.ok(packed);
  const rects = [
    { id: 'box_a', w: 16, h: 12, o: packed.origins.get('box_a')! },
    { id: 'cutout_b', w: 14, h: 12, o: packed.origins.get('cutout_b')! },
    { id: 'box_c', w: 20, h: 8, o: packed.origins.get('box_c')! },
  ];
  for (const r of rects) {
    assert.ok(r.o[0] >= 1 && r.o[1] >= 1);
    assert.ok(r.o[0] + r.w + 1 <= packed.atlas[0]);
    assert.ok(r.o[1] + r.h + 1 <= packed.atlas[1]);
  }
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i]!;
      const b = rects[j]!;
      const sepX = Math.max(b.o[0] - (a.o[0] + a.w), a.o[0] - (b.o[0] + b.w));
      const sepY = Math.max(b.o[1] - (a.o[1] + a.h), a.o[1] - (b.o[1] + b.h));
      assert.ok(
        Math.max(sepX, sepY) >= AUTO_ATLAS_GUTTER_PX,
        `Expected >= ${AUTO_ATLAS_GUTTER_PX}px gutter between ${a.id} and ${b.id}`,
      );
    }
  }
}

// 2. Explicit atlas expands smoothly to next power-of-2 when mandatory gutter overflows,
// while failing closed when even unpadded charts exceed the explicit atlas.
{
  const expanded = packCharts([{ id: 'full_block', width: 64, height: 32 }], [64, 64]);
  assert.ok(expanded);
  assert.deepEqual(expanded.atlas, [128, 64]);
  assert.deepEqual(expanded.origins.get('full_block'), [1, 1]);

  const tooSmall = packCharts([{ id: 'too_big', width: 16, height: 10 }], [8, 8]);
  assert.equal(tooSmall, null);
}

// 3. Cutout flat charts get guaranteed alpha=0 1px transparent perimeter even with bgAlpha=255,
// while opaque box charts receive 1px edge-clamp extrusion without spilling into cutout gutters.
{
  const source = `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root {
      parent = none; role = root;
      frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
      channels = rotation; mirror = none;
    }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  resource Skin : surface_contract {
    chart hull { layout = box; coverage = opaque; }
    chart leaf { layout = flat; coverage = binary; }
    material = cutout;
  }
  surface coat: Skin {
    material = cutout;
    texture main_tex {
      background = bg; background_alpha = 255;
      palette {
        bg = #101010;
        bark = (#5a3a22, #8a5a36, #b57c50);
        leafc = (#205020, #388038, #58b058);
      }
      chart hull { layout = box; fill = bark; }
      chart leaf { layout = flat;
        mask { rect full { at = (0px, 0px); size = (4px, 4px); } }
        fill = leafc;
      }
      grain none;
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube block { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.hull; }
        plane card { at = (0u, 4u, 0u); size = (4u, 4u); u_axis = (1u, 0u, 0u); v_axis = (0u, 1u, 0u); surface = skin.leaf; }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use body : Body { skeleton = R; skin = coat; }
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
      assert.ok(
        invalid.diagnostics.some((d) => d.code === code),
        JSON.stringify(invalid.diagnostics),
      );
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

    // Locate box chart outer bounds from cube faces (north face starts at ox + depth, oy + depth).
    const leafUv = plane.faces.front.uv!;
    const [lx0, ly0, lx1, ly1] = leafUv;
    for (let x = lx0 - 1; x <= lx1; x += 1) {
      assert.equal(alphaAt(raster.rgba, tex.width, x, ly0 - 1), 0);
      assert.equal(alphaAt(raster.rgba, tex.width, x, ly1), 0);
    }
    for (let y = ly0; y < ly1; y += 1) {
      assert.equal(alphaAt(raster.rgba, tex.width, lx0 - 1, y), 0);
      assert.equal(alphaAt(raster.rgba, tex.width, lx1, y), 0);
    }
    assert.equal(alphaAt(raster.rgba, tex.width, lx0, ly0), 255);

    // Box chart has 1px edge-clamp extrusion matching its edge texels (not #101010 background).
    const northUv = cube.faces.north.uv!;
    const boxOx = northUv[0] - 4;
    const boxOy = northUv[1] - 4;
    const boxW = 16;
    const boxH = 8;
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

    // 4. Compiled glTF plane & cube UVs are inset strictly inward inside their chart rects.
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
    assert.ok(Math.min(...pUs) > lx0 / tex.width);
    assert.ok(Math.max(...pUs) < lx1 / tex.width);
    assert.ok(Math.min(...pVs) > ly0 / tex.height);
    assert.ok(Math.max(...pVs) < ly1 / tex.height);

    const cubePrims = compileGltfCubePrimitiveData(projectDoc, cube, opts);
    assert.ok(cubePrims.length > 0);
    for (const cp of cubePrims) {
      assert.ok(cp.uvs);
    }
  }
}

// 5. insetChartUvs preserves tiled out-of-range UVs, handles 1x1 rects, and composes with remapUvsByRect.
{
  const inset = insetChartUvs([0, 0, 1, 0, 1, 1, 0, 1], 16, 16)!;
  const eps = 1 / 256; // A sixteenth of one texel on this 16px chart.
  assert.ok(Math.abs(inset[0]! - eps) < 1e-9);
  assert.ok(Math.abs(inset[2]! - (1 - eps)) < 1e-9);

  const tiny = insetChartUvs([0, 0, 1 / 64, 1 / 64], 64, 64)!;
  assert.ok(tiny[0]! > 0 && tiny[2]! < 1 / 64 && tiny[0]! < tiny[2]!);

  const tiled = insetChartUvs([-0.5, 0, 1.5, 1], 64, 64)!;
  assert.deepEqual(tiled, [-0.5, 0, 1.5, 1]);

  const remapped = remapUvsByRect(inset, { u0: 0.25, v0: 0.5, uSpan: 0.5, vSpan: 0.25 })!;
  assert.ok(remapped[0]! > 0.25 && remapped[2]! < 0.75);
  assert.ok(remapped[1]! > 0.5 && remapped[5]! < 0.75);
}

// 6. Multi-surface models with matching declared atlas harmonize smoothly if gutter triggers expansion.
{
  const source = `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root {
      parent = none; role = root;
      frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
      channels = rotation; mirror = none;
    }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  resource BigSkin : surface_contract { chart hull { layout = box; coverage = opaque; } material = opaque; }
  resource SmallSkin : surface_contract { chart cap { layout = box; coverage = opaque; } material = opaque; }
  surface big_tex: BigSkin {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px);
      background = bg; background_alpha = 255;
      palette { bg = #101010; tone = (#304050, #506070, #708090); }
      chart hull { layout = box; fill = tone; }
      grain none;
    }
  }
  surface small_tex: SmallSkin {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px);
      background = bg; background_alpha = 255;
      palette { bg = #101010; tone = (#503030, #705050, #907070); }
      chart cap { layout = box; fill = tone; }
      grain none;
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface big_s: BigSkin;
    requires surface small_s: SmallSkin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube big_box { at = (-8u, 0u, -8u); size = (16u, 16u, 16u); surface = big_s.hull; }
        cube small_box { at = (-2u, 16u, -2u); size = (4u, 4u, 4u); surface = small_s.cap; }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use body : Body { skeleton = R; big_s = big_tex; small_s = small_tex; }
}`;
  const res = compileModel(source);
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (res.ok && res.products[0]?.kind === 'model') {
    const textures = Object.values(res.products[0].model.textures);
    assert.equal(textures.length, 2);
    assert.deepEqual(
      textures.map((t) => [t.width, t.height]),
      [
        [128, 64],
        [128, 64],
      ],
    );
  }
}
