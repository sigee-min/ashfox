import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import {
  compileSpriteDocument,
  generateRuntimeSdk,
  parseSpriteSource,
  spritePreviewPng,
} from '../../src/index';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { bleedTransparentRgb, createCanonicalRaster } from '../../src/compiler/sprite/raster';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const compile = (source: string, file: string) => {
  const parsed = parseSpriteSource(source, file);
  return compileSpriteDocument(
    {
      masks: parsed.masks,
      materials: parsed.materials,
      item: parsed.item!,
    },
    file,
  );
};

const panel = (slice: string): string => `ashfox 1
sprite panel {
  export material bezel { ramp { mode = auto; base = #4a6378; preset = metal; } }
  profile = ui_9slice;
  canvas = (128px, 128px);
  ${slice}
  rect outer { x = 4px; y = 4px; width = 120px; height = 120px; radius = 6px; material = bezel; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; axis = [(4px, 4px), (124px, 124px)]; } }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`;

// #R5-1: ui_9slice without `slice` is a diagnostic, never invented margins.
const unsliced = compile(panel(''), 'panel.ashfox');
assert.equal(unsliced.ok, false, 'ui_9slice without slice must not compile');
if (!unsliced.ok) {
  assert.ok(
    unsliced.diagnostics.some((d) => JSON.stringify(d).includes('/item/slice')),
    JSON.stringify(unsliced.diagnostics),
  );
}
const sliced = compile(panel('slice = (24px, 24px, 24px, 24px);'), 'panel.ashfox');
assert.equal(sliced.ok, true, sliced.ok ? '' : JSON.stringify(sliced.diagnostics));
const oneTexel = compile(panel('slice = (64px, 63px, 64px, 63px);'), 'panel.ashfox');
assert.equal(oneTexel.ok, true, oneTexel.ok ? '' : JSON.stringify(oneTexel.diagnostics));
for (const [label, sliceExpr] of [
  ['zero-width center', 'slice = (64px, 64px, 24px, 24px);'],
  ['zero-height center', 'slice = (24px, 24px, 64px, 64px);'],
  ['negative margin', 'slice = (-1px, 24px, 24px, 24px);'],
  ['fractional margin', 'slice = (1.5px, 24px, 24px, 24px);'],
] as const) {
  const bad = compile(panel(sliceExpr), 'panel.ashfox');
  assert.equal(bad.ok, false, `${label} must not compile`);
  if (!bad.ok) {
    assert.ok(
      bad.diagnostics.some((d) => JSON.stringify(d).includes('/item/slice')),
      `${label}: ${JSON.stringify(bad.diagnostics)}`,
    );
  }
}

// #R5-3: alpha-0 texels carry the nearest visible RGB, never black.
const bled = bleedTransparentRgb(
  createCanonicalRaster(3, 1, new Uint8Array([200, 100, 50, 255, 0, 0, 0, 0, 0, 0, 0, 0])),
);
assert.deepEqual([...bled.rgba.copy()], [200, 100, 50, 255, 200, 100, 50, 0, 200, 100, 50, 0]);
if (sliced.ok) {
  const { raster } = sliced.products[0]!;
  const rgba = raster.rgba.copy();
  const at = (x: number, y: number): number => (y * raster.width + x) * 4;
  let edges = 0;
  for (let y = 0; y < raster.height; y += 1) {
    for (let x = 0; x < raster.width; x += 1) {
      const i = at(x, y);
      if (rgba[i + 3] !== 0) continue;
      const visible = [
        [x - 1, y],
        [x + 1, y],
        [x, y - 1],
        [x, y + 1],
      ]
        .filter(([nx, ny]) => nx! >= 0 && ny! >= 0 && nx! < raster.width && ny! < raster.height)
        .map(([nx, ny]) => at(nx!, ny!))
        .filter((n) => rgba[n + 3] !== 0);
      if (visible.length === 0) continue;
      edges += 1;
      const rgb = [rgba[i], rgba[i + 1], rgba[i + 2]].join();
      assert.ok(
        visible.some((n) => [rgba[n], rgba[n + 1], rgba[n + 2]].join() === rgb),
        `transparent texel (${x},${y}) must carry a visible neighbour's RGB, got ${rgb}`,
      );
    }
  }
  assert.ok(edges > 0, 'panel has transparent edge texels');
}

// #R5-8: the preview keeps every channel, including translucent alpha.
const soft = createCanonicalRaster(2, 1, new Uint8Array([10, 20, 30, 255, 40, 50, 60, 96]));
const preview = decodePngBytesRgba(spritePreviewPng(soft, 2));
assert.ok(preview);
assert.equal(preview.width, 4);
assert.equal(preview.height, 2);
assert.deepEqual([...preview.rgba.subarray(8, 16)], [40, 50, 60, 96, 40, 50, 60, 96]);
assert.deepEqual([...preview.rgba.subarray(16, 20)], [10, 20, 30, 255]);

// #R5-5 / #R5-6: generated SDKs apply filter, pixelsPerUnit, 9-slice and the atlas UV origin.
const sources = Object.fromEntries(
  (['three', 'unity', 'godot'] as const).map((t) => [t, generateRuntimeSdk(t)[0]!.content]),
);
assert.match(sources.unity!, /FilterMode\.Point/u);
assert.match(sources.unity!, /entry\.pixelsPerUnit/u);
assert.match(sources.unity!, /atlasHeight - y - h/u);
assert.match(sources.godot!, /TEXTURE_FILTER_NEAREST/u);
assert.match(sources.godot!, /patch_margin_left/u);
assert.match(sources.godot!, /"uvOrigin"/u);

interface SpriteRuntime {
  loadSprite(id: string): Promise<{
    texture: THREE.Texture;
    worldSize: readonly [number, number];
    nineSlice?: unknown;
  }>;
  loadSpriteAtlas(): Promise<{ frameUv(id: string): readonly number[] | undefined }>;
}
const js = ts.transpileModule(sources.three!, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    esModuleInterop: true,
  },
}).outputText;
const mod = { exports: {} as Record<string, unknown> };
new Function('exports', 'require', 'module', js)(
  mod.exports,
  createRequire(path.join(REPO_ROOT, 'package.json')),
  mod,
);
const createRuntime = mod.exports.createAshfoxRuntime as (o: object) => SpriteRuntime;
const nineSlice = { left: 24, right: 24, top: 24, bottom: 24 };
const atlasDoc = {
  format: 'ashfox-sprite-atlas',
  version: 1,
  uvOrigin: 'top-left',
  image: 'sprites/atlas.png',
  width: 256,
  height: 256,
  padding: 2,
  sprites: {
    'ui.panel': {
      frame: { x: 2, y: 2, w: 128, h: 128 },
      uv: [2 / 256, 2 / 256, 130 / 256, 130 / 256],
    },
  },
};
const runtime = createRuntime({
  scene: new THREE.Scene(),
  manifest: {
    format: 'ashfox-game-assets',
    version: 1,
    assets: [
      {
        id: 'ui.panel',
        kind: 'sprite',
        image: 'sprites/ui/panel.png',
        width: 128,
        height: 128,
        pixelsPerUnit: 64,
        filter: 'nearest',
        nineSlice,
        files: [{ path: 'sprites/ui/panel.png', sha256: '0'.repeat(64), byteLength: 0 }],
      },
    ],
    spriteAtlas: {
      image: { path: 'sprites/atlas.png', sha256: '0'.repeat(64), byteLength: 0 },
      manifest: { path: 'sprites/atlas.json', sha256: '0'.repeat(64), byteLength: 0 },
    },
  },
  textureLoader: { loadAsync: async () => new THREE.Texture() },
  fetchFn: async () => ({ ok: true, status: 200, json: async () => atlasDoc }),
});

const run = async (): Promise<void> => {
  const sprite = await runtime.loadSprite('ui.panel');
  assert.equal(sprite.texture.magFilter, THREE.NearestFilter);
  assert.equal(sprite.texture.minFilter, THREE.NearestFilter);
  assert.equal(sprite.texture.generateMipmaps, false);
  assert.deepEqual(sprite.worldSize, [2, 2]);
  assert.deepEqual(sprite.nineSlice, nineSlice);
  const atlas = await runtime.loadSpriteAtlas();
  assert.deepEqual(atlas.frameUv('ui.panel'), [2 / 256, 1 - 130 / 256, 130 / 256, 1 - 2 / 256]);
  let badLoads = 0;
  const badAtlasRuntime = createRuntime({
    scene: new THREE.Scene(),
    manifest: {
      format: 'ashfox-game-assets',
      version: 1,
      assets: [
        {
          id: 'ui.panel',
          kind: 'sprite',
          image: 'sprites/ui/panel.png',
          width: 128,
          height: 128,
          pixelsPerUnit: 64,
          filter: 'nearest',
          nineSlice,
          files: [{ path: 'sprites/ui/panel.png', sha256: '0'.repeat(64), byteLength: 0 }],
        },
      ],
      spriteAtlas: {
        image: { path: 'sprites/atlas.png', sha256: '0'.repeat(64), byteLength: 0 },
        manifest: { path: 'sprites/atlas.json', sha256: '0'.repeat(64), byteLength: 0 },
      },
    },
    textureLoader: {
      loadAsync: async () => {
        badLoads += 1;
        return new THREE.Texture();
      },
    },
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ...atlasDoc,
        sprites: {
          'ui.panel': {
            ...atlasDoc.sprites['ui.panel'],
            nineSlice: { left: 64, right: 64, top: 24, bottom: 24 },
          },
        },
      }),
    }),
  });
  await assert.rejects(badAtlasRuntime.loadSpriteAtlas(), /nineSlice margins exceed/);
  assert.equal(badLoads, 0, 'degenerate atlas nineSlice rejects before texture load');
  console.log('sprite authority ok: 9-slice gate, RGB bleed, RGBA preview, SDK sprite hints');
};

const pending = run().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
