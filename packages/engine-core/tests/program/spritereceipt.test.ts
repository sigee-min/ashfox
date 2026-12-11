import assert from 'node:assert/strict';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { compileSpriteDocument } from '../../src/index';
import type { SpriteProduct } from '../../src/compiler/sprite/contract';
import { sha256ByteDigest } from '../../src/provenance/digest';
import { canonicalRgbaBackingBuffer } from '../../src/textures/textureRecipe/raster';

const assertReceiptMatchesReference = (product: SpriteProduct): void => {
  const { width, height } = product.raster;
  const backing = canonicalRgbaBackingBuffer(product.raster.rgba);
  assert.ok(backing instanceof Uint8Array, 'final sprite raster must expose canonical backing');

  const bytes = product.raster.rgba.copy();
  assert.equal(Buffer.compare(backing, bytes), 0);

  const expectedColors = new Set<string>();
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let visible = 0;

  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    if (bytes[o + 3] === 0) continue;
    visible += 1;
    expectedColors.add(`${bytes[o]},${bytes[o + 1]},${bytes[o + 2]}`);
    const x = i % width;
    const y = Math.floor(i / width);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }

  assert.ok(visible > 0);
  assert.ok(Object.isFrozen(product.receipt));
  assert.ok(Object.isFrozen(product.receipt.bounds));
  assert.equal(product.receipt.width, width);
  assert.equal(product.receipt.height, height);
  assert.equal(product.receipt.colors, expectedColors.size);
  assert.deepEqual(product.receipt.bounds, [minX, minY, maxX + 1, maxY + 1]);

  const expectedProductHash = sha256ByteDigest(
    encodeUtf8(`{"height":${height},"kind":"sprite","rgba":[${bytes.join(',')}],"width":${width}}`),
  );
  assert.equal(product.receipt.productHash, expectedProductHash);
  assert.equal(product.receipt.pngHash, sha256ByteDigest(product.png));
};

// 1. Opaque full-coverage tile fixture.
const opaqueInput = {
  masks: [],
  materials: [
    { id: 'stone', ramp: { mode: 'explicit' as const, colors: ['#4a5058', '#68707a', '#8c96a4'] } },
    { id: 'moss', ramp: { mode: 'explicit' as const, colors: ['#3a5e32', '#557e46', '#7aa466'] } },
  ],
  item: {
    id: 'opaque_tile',
    profile: 'tile' as const,
    canvas: [64, 64] as const,
    layers: [
      {
        id: 'base',
        op: 'fill' as const,
        material: 'stone',
        pattern: {
          kind: 'brick' as const,
          width: 16,
          height: 8,
          mortar: 1,
          stagger: 8,
          seed: 5,
          mortar_material: 'moss',
        },
        grain: { mode: 'none' as const, amount: 0, seed: 1 },
      },
    ],
  },
};
const opaqueBuild = compileSpriteDocument(opaqueInput, 'opaque.ashfox');
assert.equal(opaqueBuild.ok, true, opaqueBuild.ok ? '' : JSON.stringify(opaqueBuild.diagnostics));
if (!opaqueBuild.ok) throw new Error('expected opaque sprite build');
const opaqueProduct = opaqueBuild.products[0]!;
assertReceiptMatchesReference(opaqueProduct);
assert.deepEqual(opaqueProduct.receipt.bounds, [0, 0, 64, 64]);

// 2. Edge-touching sparse corners + interior fixture (verifies inclusive/exclusive bounds & bleed exclusion).
const edgeInput = {
  masks: [],
  materials: [
    { id: 'red', ramp: { mode: 'explicit' as const, colors: ['#801010', '#c02020', '#ff4040'] } },
    { id: 'blue', ramp: { mode: 'explicit' as const, colors: ['#102080', '#2040c0', '#4080ff'] } },
  ],
  item: {
    id: 'edge_corners',
    profile: 'item' as const,
    canvas: [64, 64] as const,
    layers: [
      {
        id: 'top_left',
        op: 'shape' as const,
        shape: { kind: 'rect' as const, x: 0, y: 0, width: 4, height: 4 },
        material: 'red',
        shade: { form: 'flat' as const },
        grain: { mode: 'none' as const, amount: 0, seed: 1 },
        mirror: 'none' as const,
        clip: 'canvas' as const,
      },
      {
        id: 'bottom_right',
        op: 'shape' as const,
        shape: { kind: 'rect' as const, x: 60, y: 60, width: 4, height: 4 },
        material: 'blue',
        shade: { form: 'flat' as const },
        grain: { mode: 'none' as const, amount: 0, seed: 1 },
        mirror: 'none' as const,
        clip: 'canvas' as const,
      },
    ],
  },
};
const edgeBuild = compileSpriteDocument(edgeInput, 'edge.ashfox');
assert.equal(edgeBuild.ok, true, edgeBuild.ok ? '' : JSON.stringify(edgeBuild.diagnostics));
if (!edgeBuild.ok) throw new Error('expected edge sprite build');
const edgeProduct = edgeBuild.products[0]!;
assertReceiptMatchesReference(edgeProduct);
assert.deepEqual(edgeProduct.receipt.bounds, [0, 0, 64, 64]);
assert.equal(edgeProduct.receipt.colors, 2);

// Inset rectangle touching no canvas borders.
const insetInput = {
  masks: [],
  materials: [
    { id: 'gold', ramp: { mode: 'explicit' as const, colors: ['#886018', '#c89428', '#f4c848'] } },
  ],
  item: {
    id: 'inset_rect',
    profile: 'item' as const,
    canvas: [64, 64] as const,
    layers: [
      {
        id: 'box',
        op: 'shape' as const,
        shape: { kind: 'rect' as const, x: 10, y: 14, width: 16, height: 12 },
        material: 'gold',
        shade: { form: 'flat' as const },
        grain: { mode: 'none' as const, amount: 0, seed: 1 },
        mirror: 'none' as const,
        clip: 'canvas' as const,
      },
    ],
  },
};
const insetBuild = compileSpriteDocument(insetInput, 'inset.ashfox');
assert.equal(insetBuild.ok, true, insetBuild.ok ? '' : JSON.stringify(insetBuild.diagnostics));
if (!insetBuild.ok) throw new Error('expected inset sprite build');
const insetProduct = insetBuild.products[0]!;
assertReceiptMatchesReference(insetProduct);
assert.deepEqual(insetProduct.receipt.bounds, [10, 14, 26, 26]);
assert.equal(insetProduct.receipt.colors, 1);

// 3. Translucent fixture: soft-alpha pixels (0 < alpha < 255) must contribute to bounds and colors.
const translucentInput = {
  masks: [],
  materials: [
    { id: 'gem', ramp: { mode: 'auto' as const, base: '#4cc9f0', preset: 'gem' as const } },
  ],
  item: {
    id: 'translucent_orb',
    profile: 'item' as const,
    canvas: [64, 64] as const,
    layers: [
      {
        id: 'halo',
        op: 'shape' as const,
        shape: { kind: 'ellipse' as const, cx: 32, cy: 32, rx: 16, ry: 12 },
        material: 'gem',
        alpha: 0.35,
        shade: {
          form: 'round' as const,
          model: 'glass' as const,
          light: 'top_left' as const,
          contrast: 2,
          specular: 2,
        },
        grain: { mode: 'none' as const, amount: 0, seed: 1 },
        mirror: 'none' as const,
        clip: 'canvas' as const,
      },
    ],
  },
};
const translucentBuild = compileSpriteDocument(translucentInput, 'translucent.ashfox');
assert.equal(
  translucentBuild.ok,
  true,
  translucentBuild.ok ? '' : JSON.stringify(translucentBuild.diagnostics),
);
if (!translucentBuild.ok) throw new Error('expected translucent sprite build');
const translucentProduct = translucentBuild.products[0]!;
assertReceiptMatchesReference(translucentProduct);

const translucentBytes = translucentProduct.raster.rgba.copy();
let softAlphaCount = 0;
for (let i = 3; i < translucentBytes.length; i += 4) {
  const a = translucentBytes[i]!;
  if (a > 0 && a < 255) softAlphaCount += 1;
}
assert.ok(softAlphaCount > 0, 'translucent fixture must produce soft-alpha pixels');

// Determinism across repeated compiles.
const translucentRepeat = compileSpriteDocument(translucentInput, 'translucent.ashfox');
assert.equal(translucentRepeat.ok, true);
if (translucentRepeat.ok) {
  assert.deepEqual(translucentRepeat.products[0]!.receipt, translucentProduct.receipt);
}

// 4. Fully transparent output must fail closed with sprite.empty.
const emptyBuild = compileSpriteDocument(
  {
    masks: [
      {
        id: 'cancelled',
        width: 32,
        height: 32,
        shapes: [
          { mode: 'add', shape: { kind: 'rect', x: 4, y: 4, width: 16, height: 16 } },
          { mode: 'subtract', shape: { kind: 'rect', x: 4, y: 4, width: 16, height: 16 } },
        ],
      },
    ],
    materials: [
      { id: 'steel', ramp: { mode: 'explicit', colors: ['#404850', '#707880', '#a0a8b0'] } },
    ],
    item: {
      id: 'empty_sprite',
      profile: 'item',
      canvas: [64, 64],
      layers: [
        {
          id: 'blank',
          op: 'part',
          mask: 'cancelled',
          material: 'steel',
          at: [16, 16],
          shade: { form: 'flat' },
          grain: { mode: 'none', amount: 0, seed: 1 },
          mirror: 'none',
        },
      ],
    },
  },
  'empty.ashfox',
);
assert.equal(emptyBuild.ok, false);
if (!emptyBuild.ok) {
  assert.equal(emptyBuild.diagnostics[0]?.code, 'sprite.empty');
}

console.log('sprite receipt coverage: opaque, edge, inset, translucent, empty ok');
