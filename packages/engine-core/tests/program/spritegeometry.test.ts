import assert from 'node:assert/strict';
import { compileSpriteDocument, parseSpriteSource, readSpriteDocument } from '../../src/index';
import type { SpriteDocument, SpriteLayer } from '../../src/project/sprite/contract';
import { SILHOUETTE_RGB } from '../../src/compiler/sprite/canvas';
import { paintSpriteStages } from '../../src/compiler/sprite/paint';
import { buildMaterialRamps } from '../../src/compiler/sprite/ramp';
import { evalShapeSdf } from '../../src/compiler/sprite/sdf';
import {
  rasterizePartMaskSdf,
  rasterizeSdfLayer,
  shapeBounds,
} from '../../src/compiler/sprite/shapes';

const compileFromSource = (source: string, file: string) => {
  const parsed = parseSpriteSource(source, file);
  assert.equal(parsed.kind, 'sprite');
  const raw = { masks: parsed.masks, materials: parsed.materials, item: parsed.item! };
  return { raw, doc: readSpriteDocument(raw, file) };
};

const allOpsRaw = {
  masks: [
    {
      id: 'crest',
      width: 16,
      height: 16,
      shapes: [{ shape: { kind: 'ellipse', cx: 8, cy: 8, rx: 6, ry: 6 }, mode: 'add' }],
    },
  ],
  materials: [
    { id: 'steel', ramp: { mode: 'auto', base: '#7b93a8', preset: 'metal' } },
    { id: 'gold', ramp: { mode: 'auto', base: '#d8a642', preset: 'warm' } },
    { id: 'dark', ramp: { mode: 'explicit', colors: ['#121016', '#2b2433', '#4a3f57'] } },
  ],
  item: {
    id: 'emblem',
    profile: 'item',
    canvas: [64, 64],
    layers: [
      {
        id: 'body',
        op: 'shape',
        shape: { kind: 'ellipse', cx: 32, cy: 32, rx: 20, ry: 20 },
        material: 'steel',
        shade: { form: 'round', model: 'metal', light: 'top_left', contrast: 3, specular: 2 },
        grain: { mode: 'directional', axis: 'diagonal', amount: 2, seed: 7 },
        mirror: 'none',
      },
      {
        id: 'slash',
        op: 'shape',
        shape: {
          kind: 'blade',
          x1: 18,
          y1: 44,
          x2: 46,
          y2: 18,
          base_width: 8,
          tip_width: 2,
          belly: 2,
          curve: 0,
        },
        material: 'gold',
        shade: {
          form: 'bevel',
          model: 'blade',
          axis: [
            [18, 44],
            [46, 18],
          ],
          light: 'top_left',
          contrast: 2,
          specular: 2,
        },
        grain: { mode: 'directional', axis: 'diagonal', amount: 1, seed: 11 },
        mirror: 'none',
        clip_to: 'body',
        inset: 2,
      },
      {
        id: 'badge_part',
        op: 'part',
        mask: 'crest',
        at: [24, 24],
        scale: 1,
        material: 'dark',
        shade: { form: 'flat', light: 'top_left', contrast: 0 },
        grain: { mode: 'none', amount: 0, seed: 0 },
        mirror: 'none',
      },
      {
        id: 'sheen',
        op: 'pattern',
        material: 'steel',
        pattern: { kind: 'blotch', scale: 6, density: 0.4, seed: 5, to_material: 'gold' },
        clip: 'canvas',
        clip_to: 'body',
        inset: 3,
        alpha: 0.6,
      },
      {
        id: 'occupied_speck',
        op: 'pattern',
        material: 'steel',
        pattern: { kind: 'blotch', scale: 4, density: 0.35, seed: 9, to_material: 'gold' },
        clip: 'occupied',
        alpha: 0.5,
      },
      {
        id: 'notch',
        op: 'erase',
        shape: { kind: 'rect', x: 44, y: 44, width: 8, height: 8 },
        mirror: 'none',
      },
      {
        id: 'edge',
        op: 'outline',
        mode: 'sel_out',
        strength: 2,
        inner_rim: true,
      },
    ],
  },
};

const instrumentDocForSdfCounts = (doc: SpriteDocument) => {
  const counts = { ellipse: 0, blade: 0, part: 0, erase: 0 };
  const layers: SpriteLayer[] = doc.item.layers.map((layer) => {
    if (layer.op === 'shape' && layer.shape.kind === 'ellipse') {
      const baseRx = layer.shape.rx;
      const shape = { ...layer.shape };
      Object.defineProperty(shape, 'rx', {
        enumerable: true,
        get: () => {
          counts.ellipse += 1;
          return baseRx;
        },
      });
      return { ...layer, shape };
    }
    if (layer.op === 'shape' && layer.shape.kind === 'blade') {
      const baseBelly = layer.shape.belly;
      const shape = { ...layer.shape };
      Object.defineProperty(shape, 'belly', {
        enumerable: true,
        get: () => {
          counts.blade += 1;
          return baseBelly;
        },
      });
      return { ...layer, shape };
    }
    if (layer.op === 'erase' && layer.shape.kind === 'rect') {
      const baseW = layer.shape.width;
      const shape = { ...layer.shape };
      Object.defineProperty(shape, 'width', {
        enumerable: true,
        get: () => {
          counts.erase += 1;
          return baseW;
        },
      });
      return { ...layer, shape };
    }
    return layer;
  });
  const masks = doc.masks.map((mask) => {
    const baseShapes = mask.shapes;
    const wrapped = { ...mask };
    Object.defineProperty(wrapped, 'shapes', {
      enumerable: true,
      get: () => {
        counts.part += 1;
        return baseShapes;
      },
    });
    return wrapped;
  });
  return {
    counts,
    doc: { ...doc, masks, item: { ...doc.item, layers } },
  };
};

const measureSinglePassExpectedCounts = (doc: SpriteDocument) => {
  const { counts, doc: wrapped } = instrumentDocForSdfCounts(doc);
  const [w, h] = wrapped.item.canvas;
  const ellipseLayer = wrapped.item.layers[0] as Extract<SpriteLayer, { readonly op: 'shape' }>;
  const bladeLayer = wrapped.item.layers[1] as Extract<SpriteLayer, { readonly op: 'shape' }>;
  const partLayer = wrapped.item.layers[2] as Extract<SpriteLayer, { readonly op: 'part' }>;
  const eraseLayer = wrapped.item.layers[5] as Extract<SpriteLayer, { readonly op: 'erase' }>;
  const ellipseSdf = rasterizeSdfLayer(
    (px, py) => evalShapeSdf(ellipseLayer.shape, px, py, w, h, ellipseLayer.mirror),
    w,
    h,
    shapeBounds(ellipseLayer.shape, w, h, ellipseLayer.mirror, ellipseLayer.feather ?? 0),
  ).sdf;
  rasterizeSdfLayer(
    (px, py) => evalShapeSdf(bladeLayer.shape, px, py, w, h, bladeLayer.mirror),
    w,
    h,
    shapeBounds(bladeLayer.shape, w, h, bladeLayer.mirror, bladeLayer.feather ?? 0),
    ellipseSdf,
    bladeLayer.inset ?? 0,
    bladeLayer.feather ?? 0,
    true,
  );
  rasterizePartMaskSdf(
    wrapped.masks[0]!,
    w,
    h,
    partLayer.at[0],
    partLayer.at[1],
    partLayer.scale ?? 1,
    partLayer.mirror,
  );
  rasterizeSdfLayer(
    (px, py) => evalShapeSdf(eraseLayer.shape, px, py, w, h, eraseLayer.mirror),
    w,
    h,
    shapeBounds(eraseLayer.shape, w, h, eraseLayer.mirror),
  );
  return counts;
};

// 1. Verify each layer's SDF geometry is evaluated exactly once across final + 3 stage outputs,
//    and stage-only outputs do not allocate/freeze evidence or telemetry.
const allOpsDoc = readSpriteDocument(allOpsRaw, 'emblem.ashfox');
const expectedCounts = measureSinglePassExpectedCounts(allOpsDoc);
const { counts: actualCounts, doc: instrumentedDoc } = instrumentDocForSdfCounts(allOpsDoc);
const ramps = buildMaterialRamps(instrumentedDoc.materials);

const originalFreeze = Object.freeze;
let evidenceFreezes = 0;
let telemetryFreezes = 0;
Object.freeze = ((value: unknown) => {
  if (value && typeof value === 'object') {
    if ('layer' in value && 'op' in value && 'pointer' in value) evidenceFreezes += 1;
    if ('opaquePixels' in value && 'layerCount' in value) telemetryFreezes += 1;
  }
  return originalFreeze(value);
}) as typeof Object.freeze;
const staged = (() => {
  try {
    return paintSpriteStages(instrumentedDoc, ramps);
  } finally {
    Object.freeze = originalFreeze;
  }
})();

assert.deepEqual(actualCounts, expectedCounts);
assert.ok(actualCounts.ellipse > 0 && actualCounts.blade > 0 && actualCounts.part > 0);
assert.ok(actualCounts.erase > 0);

const nonNullEvidence = staged.final.evidence.filter((entry) => entry !== null).length;
// Only final's evidence entries and final's single telemetry record are frozen; stage-only renders build neither.
assert.equal(evidenceFreezes, nonNullEvidence);
assert.equal(telemetryFreezes, 1);
assert.ok(Object.isFrozen(staged.final.telemetry));
assert.ok(Object.isFrozen(staged.final.evidence));
assert.ok(Object.isFrozen(staged.stages));
assert.equal(staged.final.telemetry.clipLayerCount, 2);
assert.equal(staged.final.telemetry.clipOverflowCount, 0);
assert.ok(staged.final.telemetry.outlinePixels > 0);
assert.ok(staged.final.telemetry.authoredPatternPixels > 0);
assert.equal(staged.final.telemetry.hasRimHighlight, true);

// Verify stage outputs are distinct and well-formed.
const silBytes = staged.stages.silhouette.rgba.copy();
const shadeBytes = staged.stages.shade.rgba.copy();
const grainBytes = staged.stages.grain.rgba.copy();
const finalBytes = staged.final.raster.rgba.copy();
for (let i = 0; i < silBytes.length; i += 4) {
  if (silBytes[i + 3]! > 0) {
    assert.equal(silBytes[i], SILHOUETTE_RGB[0]);
    assert.equal(silBytes[i + 1], SILHOUETTE_RGB[1]);
    assert.equal(silBytes[i + 2], SILHOUETTE_RGB[2]);
  }
}
assert.notDeepEqual(shadeBytes, grainBytes);
assert.notDeepEqual(grainBytes, finalBytes);

// Verify full compileSpriteDocument determinism across all outputs.
const compiledA = compileSpriteDocument(allOpsRaw, 'emblem.ashfox');
const compiledB = compileSpriteDocument(allOpsRaw, 'emblem.ashfox');
assert.equal(compiledA.ok, true);
assert.equal(compiledB.ok, true);
if (!compiledA.ok || !compiledB.ok) throw new Error('expected emblem compile');
assert.deepEqual(compiledA.products[0]!.png, compiledB.products[0]!.png);
assert.deepEqual(
  compiledA.products[0]!.stages.silhouette.rgba.copy(),
  compiledB.products[0]!.stages.silhouette.rgba.copy(),
);
assert.deepEqual(
  compiledA.products[0]!.stages.shade.rgba.copy(),
  compiledB.products[0]!.stages.shade.rgba.copy(),
);
assert.deepEqual(
  compiledA.products[0]!.stages.grain.rgba.copy(),
  compiledB.products[0]!.stages.grain.rgba.copy(),
);

// 2. Deterministic 256x256, 96-layer allocation budget (unclipped and clipped partitions).
const buildScaleSpriteSource = (withClipChains: boolean): string => {
  const lines = [
    'ashfox 1',
    'sprite scale96 {',
    '  export material steel { ramp { mode = auto; base = #7b93a8; preset = metal; } }',
    '  export material gold { ramp { mode = auto; base = #d8a642; preset = warm; } }',
    '  profile = item;',
    '  canvas = (256px, 256px);',
  ];
  for (let i = 0; i < 96; i += 1) {
    const col = i % 12;
    const row = Math.floor(i / 12);
    const cx = 16 + col * 20;
    const cy = 20 + row * 28;
    const mat = i % 2 === 0 ? 'steel' : 'gold';
    const isClipped = withClipChains && i % 4 !== 0;
    const clipParent = `layer_${Math.floor(i / 4) * 4}`;
    lines.push(`  ellipse layer_${i} {`);
    lines.push(
      `    cx = ${cx}px; cy = ${cy}px; rx = ${isClipped ? 6 : 9}px; ry = ${isClipped ? 6 : 9}px;`,
    );
    lines.push(`    material = ${mat};`);
    lines.push('    shade { form = round; model = metal; light = top_left; contrast = 2; }');
    if (isClipped) lines.push(`    clip_to = ${clipParent};`);
    lines.push('  }');
  }
  lines.push('}');
  return lines.join('\n');
};

const compileWithFloat32Allocations = (raw: unknown, file: string) => {
  const NativeFloat32 = globalThis.Float32Array;
  const allocations: number[] = [];
  globalThis.Float32Array = new Proxy(NativeFloat32, {
    construct(target, args) {
      const arr = Reflect.construct(target, args) as Float32Array;
      if (arr.byteLength >= 256 * 256 * 4) allocations.push(arr.byteLength);
      return arr;
    },
  });
  try {
    const result = compileSpriteDocument(raw, file);
    const cumulativeBytes = allocations.reduce((sum, b) => sum + b, 0);
    const maxSingleBytes = allocations.reduce((max, b) => Math.max(max, b), 0);
    return { result, allocations, cumulativeBytes, maxSingleBytes };
  } finally {
    globalThis.Float32Array = NativeFloat32;
  }
};

const unclipped = compileFromSource(buildScaleSpriteSource(false), 'scale-unclipped.ashfox');
const unclippedRun = compileWithFloat32Allocations(unclipped.raw, 'scale-unclipped.ashfox');
assert.equal(unclippedRun.result.ok, true);
// 4 scratch SDF fields (4 * 256 KiB = 1 MiB) + 4 stage RGBA buffers (4 * 1 MiB = 4 MiB) = 5 MiB.
// Before #334 this allocated >= 388 MiB cumulatively.
assert.equal(unclippedRun.allocations.length, 8);
assert.equal(unclippedRun.cumulativeBytes, 5 * 1024 * 1024);
assert.equal(unclippedRun.maxSingleBytes, 1024 * 1024);

const clipped = compileFromSource(buildScaleSpriteSource(true), 'scale-clipped.ashfox');
const clippedRun = compileWithFloat32Allocations(clipped.raw, 'scale-clipped.ashfox');
assert.equal(clippedRun.result.ok, true);
// 4 scratch SDF fields (1 MiB) + 24 retained clip-parent SDFs (6 MiB) + 4 stage RGBA buffers (4 MiB) = 11 MiB.
assert.equal(clippedRun.allocations.length, 32);
assert.equal(clippedRun.cumulativeBytes, 11 * 1024 * 1024);
assert.equal(clippedRun.maxSingleBytes, 1024 * 1024);

console.log(
  `sprite geometry reuse ok | 256x256x96 unclipped=${unclippedRun.cumulativeBytes / (1024 * 1024)}MiB clipped=${clippedRun.cumulativeBytes / (1024 * 1024)}MiB`,
);
