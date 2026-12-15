import assert from 'node:assert/strict';

import { paintBorders } from '../../../src/compiler/program/asset/texture/borders';
import {
  createPaintGridFactory,
  type TextureRegion,
} from '../../../src/compiler/program/asset/texture/raster';
import { MAX_TEXTURE_WORK } from '../../../src/textures/limits';
import { rasterizeCanonicalTexture } from '../../../src';
import { compileDirectoryWorkspace } from '../../support/camera';

const wsConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'border_cap_demo',
  packages: [
    {
      name: 'demo',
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

const buildSource = (contractDecls: string, chartDecls: string, cubes: string): string => `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  resource Skin : surface_contract {
    ${contractDecls}
    material = opaque;
  }
  surface coat: Skin {
    material = opaque;
    texture tex {
      density = 2;
      atlas = (128px, 128px);
      background = bg; background_alpha = 255;
      palette {
        bg = #101010;
        fill_c = (#203040, #304050, #405060);
        trim_c = (#c09010, #f0c020, #ffe060);
      }
      ${chartDecls}
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        ${cubes}
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use body : Body { skeleton = R; skin = coat; }
}`;

const compileTex = (contractDecls: string, chartDecls: string, cubes: string) => {
  const res = compileDirectoryWorkspace(wsConfig, [
    { path: 'assets/models/main.ashfox', source: buildSource(contractDecls, chartDecls, cubes) },
  ]);
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (!res.ok) throw new Error('compile failed');
  const prod = res.products[0]!;
  assert.equal(prod.kind, 'model');
  if (prod.kind !== 'model') throw new Error('not a model');
  const tex = Object.values(prod.model.textures)[0]!;
  const rgba = rasterizeCanonicalTexture(tex.width, tex.height, {
    ...tex.raster!,
    alphaMasks: tex.raster!.alphaMasks ?? [],
  }).rgba.copy();
  return { prod, tex, rgba };
};

const hexAt = (rgba: Uint8Array, width: number, x: number, y: number): string => {
  const i = (y * width + x) * 4;
  return (
    '#' +
    [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!].map((c) => c.toString(16).padStart(2, '0')).join('')
  );
};

const countColorInRect = (
  rgba: Uint8Array,
  texW: number,
  uv: readonly [number, number, number, number],
  hex: string,
): number => {
  let hits = 0;
  for (let y = uv[1]; y < uv[3]; y += 1) {
    for (let x = uv[0]; x < uv[2]; x += 1) {
      if (hexAt(rgba, texW, x, y) === hex) hits += 1;
    }
  }
  return hits;
};

// 1. Box charts with edges=top, bottom, sides must skip horizontal caps (up/down) unless face-scoped.
{
  const { prod, tex, rgba } = compileTex(
    `chart c_top { layout = box; coverage = opaque; }
     chart c_bot { layout = box; coverage = opaque; }
     chart c_sid { layout = box; coverage = opaque; }
     chart c_explicit { layout = box; coverage = opaque; }`,
    `chart c_top { layout = box; fill = fill_c; pattern border { paint = trim_c; width = 1px; edges = top; } }
     chart c_bot { layout = box; fill = fill_c; pattern border { paint = trim_c; width = 1px; edges = bottom; } }
     chart c_sid { layout = box; fill = fill_c; pattern border { paint = trim_c; width = 1px; edges = sides; } }
     chart c_explicit { layout = box; fill = fill_c; face up { pattern border { paint = trim_c; width = 1px; edges = top; } } }`,
    `cube b1 { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c_top; }
     cube b2 { at = (3u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c_bot; }
     cube b3 { at = (8u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c_sid; }
     cube b4 { at = (13u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c_explicit; }`,
  );

  for (const id of ['body/root/b1', 'body/root/b2', 'body/root/b3']) {
    const node = prod.model.scene.nodes[id]!;
    assert.equal(node.kind, 'cube');
    if (node.kind === 'cube') {
      assert.equal(countColorInRect(rgba, tex.width, node.faces.up.uv!, '#f0c020'), 0, `${id} up`);
      assert.equal(
        countColorInRect(rgba, tex.width, node.faces.down.uv!, '#f0c020'),
        0,
        `${id} down`,
      );
      assert.ok(countColorInRect(rgba, tex.width, node.faces.north.uv!, '#f0c020') > 0);
    }
  }

  const explicit = prod.model.scene.nodes['body/root/b4']!;
  assert.equal(explicit.kind, 'cube');
  if (explicit.kind === 'cube') {
    assert.ok(countColorInRect(rgba, tex.width, explicit.faces.up.uv!, '#f0c020') > 0);
    assert.equal(countColorInRect(rgba, tex.width, explicit.faces.north.uv!, '#f0c020'), 0);
  }
}

// 2. Narrow 1u (2px at density=2) faces with edges=all must not flood 100% solid border paint.
{
  const { prod, tex, rgba } = compileTex(
    `chart plate { layout = box; coverage = opaque; }`,
    `chart plate { layout = box; fill = fill_c; pattern border { paint = trim_c; width = 1px; edges = all; } }`,
    `cube quartz_lamella { at = (-2u, 0u, 0u); size = (4u, 8u, 1u); surface = skin.plate; }`,
  );
  const node = prod.model.scene.nodes['body/root/quartz_lamella']!;
  assert.equal(node.kind, 'cube');
  if (node.kind === 'cube') {
    // East/West are 2x16px, Up/Down are 8x2px: interior fill texels must remain untouched.
    assert.ok(countColorInRect(rgba, tex.width, node.faces.east.uv!, '#304050') > 0);
    assert.ok(countColorInRect(rgba, tex.width, node.faces.up.uv!, '#304050') > 0);
    // North (8x16px) still receives full 4-sided border with interior fill.
    assert.ok(countColorInRect(rgba, tex.width, node.faces.north.uv!, '#f0c020') > 0);
    assert.ok(countColorInRect(rgba, tex.width, node.faces.north.uv!, '#304050') > 0);
  }
}

const regionAt = (width: number, height: number): TextureRegion => ({
  x: 2,
  y: 1,
  width,
  height,
  pointAt: (x, y) => [x, y, 0],
});

const countedGrid = (width: number, height: number) => {
  const grid = createPaintGridFactory(
    new Map([['lichen_glow', { kind: 'color', color: '#abcd12' }]]),
  )(width, height);
  let writes = 0;
  return {
    grid: {
      ...grid,
      get values() {
        writes += 1;
        return grid.values;
      },
    },
    writes: () => writes,
    pixels: grid.values,
  };
};

const checkBorder = (
  w: number,
  h: number,
  trim: number,
  edges: Parameters<typeof paintBorders>[4],
) => {
  const { grid, writes, pixels } = countedGrid(w + 4, h + 2);
  const region = regionAt(w, h);
  assert.ok(paintBorders(grid, [region], 1, trim, edges));
  const expected = new Uint16Array(pixels.length);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const side = w > 2 * trim && Math.min(x, w - 1 - x) < trim;
      const cap = h > 2 * trim && Math.min(y, h - 1 - y) < trim;
      const selected = {
        all: side || cap,
        sides: side,
        top: h > trim && y < trim,
        bottom: h > trim && h - 1 - y < trim,
      };
      if (selected[edges]) expected[(region.y + y) * grid.width + region.x + x] = 1;
    }
  }
  assert.deepEqual(pixels, expected);
  assert.equal(
    writes(),
    expected.reduce((sum, value) => sum + value, 0),
  );
};

for (const edges of ['all', 'top', 'bottom', 'sides'] as const) {
  for (const trim of [1, 2, 16]) {
    const sizes = [1, trim, trim + 1, 2 * trim, 2 * trim + 1];
    for (const w of sizes) for (const h of sizes) checkBorder(w, h, trim, edges);
  }
}

// Count dimension reads too, since the old area scan only wrote selected pixels.
{
  const { grid, writes } = countedGrid(4096, 4096);
  let reads = 0;
  const region = {
    ...regionAt(4096, 4096),
    x: 0,
    y: 0,
    get width() {
      reads += 1;
      return 4096;
    },
    get height() {
      reads += 1;
      return 4096;
    },
  };
  for (let i = 0; i < 100; i += 1) {
    assert.ok(paintBorders(grid, [region], 1, 1, 'top'));
  }
  assert.equal(writes(), 409600);
  assert.ok(reads < 1000);
}

// Reject the entire operation before touching even the first region.
{
  const { grid, writes } = countedGrid(1004, 20);
  const regions = Array.from({ length: MAX_TEXTURE_WORK / 16000 }, () => regionAt(1000, 17));
  assert.equal(paintBorders(grid, [...regions, regionAt(1, 17)], 1, 16, 'top'), false);
  assert.equal(writes(), 0);
  assert.ok(paintBorders(grid, regions, 1, 16, 'top'));
  assert.equal(writes(), MAX_TEXTURE_WORK);
}

console.log('texture border cap and narrow face regression tests ok');
