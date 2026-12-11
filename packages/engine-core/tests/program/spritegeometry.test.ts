import assert from 'node:assert/strict';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../src/canonicalJson';
import { compileSpriteDocument, readSpriteDocument } from '../../src/index';
import { sha256ByteDigest } from '../../src/provenance/digest';
import type { SpriteDocument, SpriteLayer } from '../../src/project/sprite/contract';
import { SILHOUETTE_RGB, type Canvas } from '../../src/compiler/sprite/canvas';
import { applySmoothOutline } from '../../src/compiler/sprite/outline';
import { paintSpriteStages } from '../../src/compiler/sprite/paint';
import { buildMaterialRamps } from '../../src/compiler/sprite/ramp';
import { evalShapeSdf } from '../../src/compiler/sprite/sdf';
import {
  rasterizePartMaskSdf,
  rasterizeSdfLayer,
  shapeBounds,
} from '../../src/compiler/sprite/shapes';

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
//    and the raster-only stages do no evidence or telemetry work.
const allOpsDoc = readSpriteDocument(allOpsRaw, 'emblem.ashfox');
const expectedCounts = measureSinglePassExpectedCounts(allOpsDoc);
const { counts: actualCounts, doc: instrumentedDoc } = instrumentDocForSdfCounts(allOpsDoc);
const ramps = buildMaterialRamps(instrumentedDoc.materials);

const requireTrack = (): Record<string, unknown> => require('../../src/compiler/sprite/track');
const requireCanvas = (): Record<string, unknown> => require('../../src/compiler/sprite/canvas');
const requireOutline = (): Record<string, unknown> => require('../../src/compiler/sprite/outline');

type AnyFn = (...args: unknown[]) => unknown;

/**
 * track.ts is the only module that constructs evidence, telemetry drafts, and telemetry records.
 * Wraps its exports where the compiler calls them, so objects that are built and then discarded
 * still count, and attributes each call to the stage whose canvas is being painted.
 */
const paintWithTrackingCounts = (
  paint: () => ReturnType<typeof paintSpriteStages>,
): {
  readonly staged: ReturnType<typeof paintSpriteStages>;
  readonly calls: ReadonlyMap<string, number>;
  readonly canvases: ReadonlySet<Canvas>;
} => {
  const calls = new Map<string, number>();
  const canvases = new Set<Canvas>();
  let stage = 'shared';
  const restores: (() => void)[] = [];
  const replace = (
    target: Record<string, unknown>,
    name: string,
    wrap: (original: AnyFn) => AnyFn,
  ): void => {
    const original = target[name] as AnyFn;
    target[name] = wrap(original);
    restores.push(() => {
      target[name] = original;
    });
  };
  const enterStage =
    (original: AnyFn): AnyFn =>
    (...args) => {
      const canvas = args[0] as Canvas;
      canvases.add(canvas);
      stage = canvas.stage;
      const result = original(...args);
      stage = 'shared';
      return result;
    };
  try {
    replace(requireCanvas(), 'paintSdfRegion', enterStage);
    replace(requireOutline(), 'applySmoothOutline', enterStage);
    const track = requireTrack();
    for (const name of Object.keys(track)) {
      replace(track, name, (original) => (...args) => {
        const key = `${stage}:${name}`;
        calls.set(key, (calls.get(key) ?? 0) + 1);
        return original(...args);
      });
    }
    return { staged: paint(), calls, canvases };
  } finally {
    for (const restore of restores) restore();
  }
};

const { staged, calls, canvases } = paintWithTrackingCounts(() =>
  paintSpriteStages(instrumentedDoc, ramps),
);

assert.deepEqual(actualCounts, expectedCounts);
assert.ok(actualCounts.ellipse > 0 && actualCounts.blade > 0 && actualCounts.part > 0);
assert.ok(actualCounts.erase > 0);

// Evidence and telemetry work happens for the final stage only: zero calls on the raster-only stages.
for (const stage of ['silhouette', 'shade', 'grain']) {
  const stageCalls = [...calls].filter(([key]) => key.startsWith(`${stage}:`));
  assert.deepEqual(stageCalls, [], `${stage} must not construct evidence or collect telemetry`);
}
assert.ok(calls.get('final:createPixelEvidence')! > 0);
assert.equal(calls.get('final:recordShadedPixel'), calls.get('final:createPixelEvidence'));
// One draft, one published record, one owner record per layer, and one containment scan for the
// single clipped shape; a draft or scan for any raster-only stage would raise these counts.
assert.equal(calls.get('shared:createTelemetryDraft'), 1);
assert.equal(calls.get('shared:finishTelemetry'), 1);
assert.equal(calls.get('shared:createLayerEvidence'), allOpsDoc.item.layers.length);
assert.equal(calls.get('shared:recordClipOverflow'), 1);
assert.deepEqual(
  [...canvases].map((c) => [c.stage, c.evidence !== null, c.telemetry !== null]),
  [
    ['final', true, true],
    ['silhouette', false, false],
    ['shade', false, false],
    ['grain', false, false],
  ],
);
assert.ok(Object.isFrozen(staged.final.telemetry));
assert.ok(Object.isFrozen(staged.final.evidence));
assert.ok(Object.isFrozen(staged.stages));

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

// 2. Pin compatibility with the pre-refactor compiler. These values were captured by compiling
//    allOpsRaw at dd5ab5ff, the parent of the #334 refactor; never regenerate them from this tree.
//    `sheen` and `occupied_speck` are overlay patterns that shade from the preceding layer's tone,
//    so all four rasters depend on each stage tracking base tones correctly.
const PRE_REFACTOR = {
  final: 'sha256:cff24975fccb721cd89554a235c19048aa500eb662d5d593bf52fe9fcaca6406',
  silhouette: 'sha256:ef0e5effcba8f3984f33e5674eec9d9c0ebee5c59aa347dad02c920f95b20b5e',
  shade: 'sha256:e874859aa04f3bc190a8163b17ea1d0a30c095adee892295017f8354fd9b177b',
  grain: 'sha256:060e42a4429212bb092b0bc8ca305c73672728b5f00f4836d50d6dfe512f794a',
  evidence: 'sha256:aca86beb1a1225c130972aa6aa65d1ee425a5fc4c9b42cd77005e076717453f0',
  telemetry: {
    width: 64,
    height: 64,
    profile: 'item',
    opaquePixels: 1419,
    layerCount: 7,
    authoredPatternPixels: 822,
    outlinePixels: 164,
    materialCount: 3,
    hasRimHighlight: true,
    clipLayerCount: 2,
    clipOverflowCount: 0,
  },
};

const compiled = compileSpriteDocument(allOpsRaw, 'emblem.ashfox');
if (!compiled.ok) throw new Error('expected emblem compile');
const product = compiled.products[0]!;
assert.deepEqual(
  {
    final: sha256ByteDigest(product.raster.rgba.copy()),
    silhouette: sha256ByteDigest(product.stages.silhouette.rgba.copy()),
    shade: sha256ByteDigest(product.stages.shade.rgba.copy()),
    grain: sha256ByteDigest(product.stages.grain.rgba.copy()),
    evidence: sha256ByteDigest(encodeUtf8(canonicalJsonString(product.evidence))),
    telemetry: product.telemetry,
  },
  PRE_REFACTOR,
);

// 3. Preserve the eight-neighbor chamfer outline, not a Euclidean disk. Sample the
// actual blended alpha of isolated solid pixels without exposing the private field.
const isolatedOutlineAlpha = (size: number, x: number, y: number) => {
  const rgba = new Float32Array(size * size * 4);
  rgba.set([120, 80, 40, 255], (y * size + x) * 4);
  const canvas: Canvas = {
    width: size,
    height: size,
    stage: 'shade',
    pixelCtx: {
      width: size,
      height: size,
      wrap: false,
      shadeOnly: true,
      silhouetteRgb: null,
      ramps: new Map(),
    },
    rgba,
    evidence: null,
    baseTones: null,
    telemetry: null,
  };
  applySmoothOutline(
    canvas,
    { id: 'edge', op: 'outline', mode: 'dark', strength: 3, inner_rim: false },
    null,
  );
  return (dx: number, dy: number): number => Math.round(rgba[((y + dy) * size + x + dx) * 4 + 3]!);
};

// Alpha values pin the axial, diagonal, and off-axis coverage on both sides of the
// 128px scale bias. In particular, (2, 1) has distance 1 + sqrt(2), not sqrt(5),
// and (3, 1) stays transparent even on the wider outline (sqrt(10) would be covered).
for (const size of [64, 128]) {
  const atInterior = isolatedOutlineAlpha(size, 8, 8);
  const atCorner = isolatedOutlineAlpha(size, 0, 0);
  for (const [dx, dy, narrow, wide] of [
    [0, 0, 255, 255],
    [1, 0, 255, 255],
    [1, 1, 255, 255],
    [2, 0, 179, 255],
    [2, 1, 73, 226],
    [2, 2, 0, 120],
    [3, 0, 0, 77],
    [3, 1, 0, 0],
  ] as const) {
    const expected = size === 64 ? narrow : wide;
    for (const [sx, sy] of [
      [dx, dy],
      [-dx, dy],
      [dx, -dy],
      [-dx, -dy],
    ] as const) {
      assert.equal(atInterior(sx, sy), expected, `${size}px outline at (${sx}, ${sy})`);
      assert.equal(atInterior(sy, sx), expected, `${size}px outline at (${sy}, ${sx})`);
    }
    assert.equal(atCorner(dx, dy), expected);
    assert.equal(atCorner(dy, dx), expected);
  }
  assert.equal(atCorner(size - 1, 0), 0);
  assert.equal(atCorner(0, size - 1), 0);
}

console.log('sprite geometry reuse ok');
