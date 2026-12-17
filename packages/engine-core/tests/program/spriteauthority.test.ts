import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { mock } from 'node:test';
import ts from 'typescript';
import * as THREE from 'three';
import {
  compileSpriteDocument,
  generateRuntimeSdk,
  parseSpriteSource,
  spritePreviewPng,
} from '../../src/index';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { bleedTransparentRgb, createCanonicalRaster } from '../../src/compiler/sprite/pixel';
import { encodeCanonicalPng } from '../../src/textures/textureRecipe/png';
import type { CanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';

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
  export resource bezel : material { ramp { mode = auto; base = #4a6378; preset = metal; } }
  profile = ui_9slice;
  canvas = (128px, 128px);
  ${slice}
  rect outer { at = (4px, 4px); size = (120px, 120px); radius = 6px; material = bezel; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; axis = [(4px, 4px), (124px, 124px)]; } }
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
const verifyBleedZeroAllocations = (): void => {
  const width = 256;
  const height = 256;
  const opaqueBytes = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    opaqueBytes[i * 4] = 120;
    opaqueBytes[i * 4 + 1] = 160;
    opaqueBytes[i * 4 + 2] = 200;
    opaqueBytes[i * 4 + 3] = 255;
  }
  const opaque = createCanonicalRaster(width, height, opaqueBytes);
  const transparent = createCanonicalRaster(width, height, new Uint8Array(width * height * 4));
  const customOpaque: CanonicalTextureRaster = Object.freeze({
    width: 4,
    height: 4,
    rgba: Object.freeze({
      length: 64,
      at: (index: number) => (index % 4 === 3 ? 255 : 42),
      copy: () => {
        assert.fail('bleedTransparentRgb must not copy a fully opaque raster');
      },
      *[Symbol.iterator]() {
        for (let i = 0; i < 64; i += 1) yield i % 4 === 3 ? 255 : 42;
      },
    }),
  });
  const OrigUint8Array = globalThis.Uint8Array;
  const OrigInt32Array = globalThis.Int32Array;
  let uint8Allocations = 0;
  let int32Allocations = 0;
  globalThis.Uint8Array = new Proxy(OrigUint8Array, {
    construct(target, args, newTarget) {
      uint8Allocations += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });
  globalThis.Int32Array = new Proxy(OrigInt32Array, {
    construct(target, args, newTarget) {
      int32Allocations += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    assert.equal(bleedTransparentRgb(opaque), opaque, 'fully opaque raster preserves identity');
    assert.equal(
      bleedTransparentRgb(transparent),
      transparent,
      'fully transparent raster preserves identity',
    );
    assert.equal(
      bleedTransparentRgb(customOpaque),
      customOpaque,
      'unbacked fully opaque raster preserves identity without copying',
    );
    assert.equal(uint8Allocations, 0, 'opaque and transparent rasters allocate zero Uint8Arrays');
    assert.equal(int32Allocations, 0, 'opaque and transparent rasters allocate zero Int32Arrays');
  } finally {
    globalThis.Uint8Array = OrigUint8Array;
    globalThis.Int32Array = OrigInt32Array;
  }
};
verifyBleedZeroAllocations();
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

// Preview scaling preserves all channels, including translucent alpha and RGB under alpha zero.
const softTexels = [
  [10, 20, 30, 255],
  [40, 50, 60, 96],
  [70, 80, 90, 0],
  [91, 81, 71, 1],
  [61, 51, 41, 254],
  [31, 21, 11, 128],
];
const soft = createCanonicalRaster(3, 2, new Uint8Array(softTexels.flat()));
for (const scale of [1, 2, 3, 32]) {
  const width = soft.width * scale;
  const height = soft.height * scale;
  const expected = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const source = Math.floor(y / scale) * soft.width + Math.floor(x / scale);
      expected.set(softTexels[source]!, (y * width + x) * 4);
    }
  }
  const png = spritePreviewPng(soft, scale);
  const preview = decodePngBytesRgba(png);
  assert.ok(preview);
  assert.equal(preview.width, width);
  assert.equal(preview.height, height);
  assert.equal(Buffer.compare(preview.rgba, expected), 0, `RGBA at scale ${scale}`);
  const expectedPng = encodeCanonicalPng(createCanonicalRaster(width, height, expected));
  assert.equal(Buffer.compare(png, expectedPng), 0, `PNG at scale ${scale}`);
}
for (const scale of [0, 1.5, 32.5, 33, NaN, Infinity]) {
  assert.throws(() => spritePreviewPng(soft, scale), new RangeError('Scale must be 1..32.'));
}

for (const [width, height] of [
  [128, 1],
  [1, 128],
] as const) {
  const raster = createCanonicalRaster(width, height, new Uint8Array(width * height * 4));
  const png = Buffer.from(spritePreviewPng(raster, 32));
  assert.equal(png.readUInt32BE(16), width * 32);
  assert.equal(png.readUInt32BE(20), height * 32);
}
for (const [width, height] of [
  [129, 1],
  [1, 129],
] as const) {
  const raster = createCanonicalRaster(width, height, new Uint8Array(width * height * 4));
  assert.throws(
    () => spritePreviewPng(raster, 32),
    new RangeError('Canonical texture dimensions must be safe integers from 1 to 4096.'),
  );
}

const verifyPreviewRowCopies = (): void => {
  const sourceSize = 32;
  const scale = 32;
  const raster = createCanonicalRaster(
    sourceSize,
    sourceSize,
    new Uint8Array(sourceSize * sourceSize * 4),
  );
  const subarray = Uint8Array.prototype.subarray;
  const viewSpy = mock.method(
    Uint8Array.prototype,
    'subarray',
    function (this: Uint8Array, start?: number, end?: number) {
      if (this.byteLength === raster.rgba.length && start !== undefined && end === start + 4) {
        assert.fail('Preview scaling requested a per-pixel RGBA view');
      }
      return subarray.call(this, start, end);
    },
  );
  const rowCopy = mock.method(Uint8Array.prototype, 'copyWithin');
  try {
    spritePreviewPng(raster, scale);
    const rowBytes = sourceSize * scale * 4;
    const copies = rowCopy.mock.calls;
    assert.equal(copies.length, sourceSize * (scale - 1));
    for (const {
      arguments: [target, start, end],
    } of copies) {
      assert.equal(end! - start, rowBytes);
      assert.equal(start % (rowBytes * scale), 0);
      assert.equal(target % rowBytes, 0);
      assert.ok(target >= end! && target < start + rowBytes * scale);
    }
  } finally {
    rowCopy.mock.restore();
    viewSpy.mock.restore();
  }
};
verifyPreviewRowCopies();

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
  loadSpriteAtlas(): Promise<{
    frameUv(id: string): readonly number[] | undefined;
  }>;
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
        files: [
          {
            path: 'sprites/ui/panel.png',
            sha256: '0'.repeat(64),
            byteLength: 0,
          },
        ],
      },
    ],
    spriteAtlas: {
      image: {
        path: 'sprites/atlas.png',
        sha256: '0'.repeat(64),
        byteLength: 0,
      },
      manifest: {
        path: 'sprites/atlas.json',
        sha256: '0'.repeat(64),
        byteLength: 0,
      },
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
          files: [
            {
              path: 'sprites/ui/panel.png',
              sha256: '0'.repeat(64),
              byteLength: 0,
            },
          ],
        },
      ],
      spriteAtlas: {
        image: {
          path: 'sprites/atlas.png',
          sha256: '0'.repeat(64),
          byteLength: 0,
        },
        manifest: {
          path: 'sprites/atlas.json',
          sha256: '0'.repeat(64),
          byteLength: 0,
        },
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
