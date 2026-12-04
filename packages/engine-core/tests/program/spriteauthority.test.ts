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
      stamps: parsed.stamps,
      item: parsed.item!,
    },
    file,
  );
};

const panel = (slice: string): string => `ashfox 1
sprite panel {
  export material bezel { ramp { mode = auto; base = #4a6378; preset = metal; } }
  profile = ui_9slice;
  canvas = (32px, 32px);
  ${slice}
  palette {}
  rect outer { x = 1px; y = 1px; width = 30px; height = 30px; material = bezel; shade { form = flat; light = top_left; contrast = 0; } }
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
const sliced = compile(panel('slice = (6px, 6px, 6px, 6px);'), 'panel.ashfox');
assert.equal(sliced.ok, true, sliced.ok ? '' : JSON.stringify(sliced.diagnostics));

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
const nineSlice = { left: 6, right: 6, top: 6, bottom: 6 };
const atlasDoc = {
  format: 'ashfox-sprite-atlas',
  version: 1,
  uvOrigin: 'top-left',
  image: 'sprites/atlas.png',
  width: 64,
  height: 64,
  padding: 2,
  sprites: {
    'ui.panel': { frame: { x: 2, y: 2, w: 32, h: 16 }, uv: [0.03125, 0.03125, 0.53125, 0.28125] },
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
        width: 32,
        height: 16,
        pixelsPerUnit: 16,
        filter: 'nearest',
        nineSlice,
      },
    ],
    spriteAtlas: {
      image: { path: 'sprites/atlas.png' },
      manifest: { path: 'sprites/atlas.json' },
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
  assert.deepEqual(sprite.worldSize, [2, 1]);
  assert.deepEqual(sprite.nineSlice, nineSlice);
  const atlas = await runtime.loadSpriteAtlas();
  // Top-left atlas V [0.03125, 0.28125] becomes three.js flipY V [0.71875, 0.96875].
  assert.deepEqual(atlas.frameUv('ui.panel'), [0.03125, 0.71875, 0.53125, 0.96875]);
  console.log('sprite authority ok: 9-slice gate, RGB bleed, RGBA preview, SDK sprite hints');
};

const pending = run().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
