import assert from 'node:assert/strict';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../src/canonicalJson';
import { compileSpriteDocument, readSpriteDocument } from '../../src/index';
import { sha256ByteDigest } from '../../src/provenance/digest';
import type { SpriteDocument, SpriteLayer } from '../../src/project/sprite/contract';
import { DISABLED_GRAIN } from '../../src/project/sprite/contract';
import { finishTelemetry } from '../../src/compiler/sprite/track';
import { paintSdfRegion, SILHOUETTE_RGB, type Canvas } from '../../src/compiler/sprite/canvas';
import { applySmoothOutline } from '../../src/compiler/sprite/outline';
import { rasterizePartMaskSdf } from '../../src/compiler/sprite/partMask';
import { paintSpriteStages } from '../../src/compiler/sprite/paint';
import { buildMaterialRamps } from '../../src/compiler/sprite/ramp';
import { evalShapeSdf } from '../../src/textures/shape/sdf';
import { shapeBounds } from '../../src/compiler/sprite/shapeBounds';
import { createSdfScratchBuffers, rasterizeSdfLayer } from '../../src/compiler/sprite/shapes';

const allOpsRaw = {
  masks: [
    {
      id: 'crest',
      size: [16, 16],
      shapes: [{ shape: { kind: 'ellipse', at: [8, 8], rx: 6, ry: 6 }, mode: 'add' }],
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
        shape: { kind: 'ellipse', at: [32, 32], rx: 20, ry: 20 },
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
          from: [18, 44],
          to: [46, 18],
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
        shade: { form: 'flat' },
        grain: DISABLED_GRAIN,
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
        shape: { kind: 'rect', at: [44, 44], size: [8, 8] },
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
  const countReads = <T extends object, K extends keyof T>(
    value: T,
    key: K,
    counter: keyof typeof counts,
  ): T => {
    const original = value[key];
    return Object.defineProperty({ ...value }, key, {
      enumerable: true,
      get: () => {
        counts[counter] += 1;
        return original;
      },
    });
  };
  const layers: SpriteLayer[] = doc.item.layers.map((layer) => {
    if (layer.op === 'shape' && layer.shape.kind === 'ellipse') {
      return { ...layer, shape: countReads(layer.shape, 'rx', 'ellipse') };
    }
    if (layer.op === 'shape' && layer.shape.kind === 'blade') {
      return { ...layer, shape: countReads(layer.shape, 'belly', 'blade') };
    }
    if (layer.op === 'erase' && layer.shape.kind === 'rect') {
      return { ...layer, shape: countReads(layer.shape, 'width', 'erase') };
    }
    return layer;
  });
  const masks = doc.masks.map((mask) => countReads(mask, 'shapes', 'part'));
  return { counts, doc: { ...doc, masks, item: { ...doc.item, layers } } };
};

const measureSinglePassExpectedCounts = (doc: SpriteDocument) => {
  const { counts, doc: wrapped } = instrumentDocForSdfCounts(doc);
  const [w, h] = wrapped.item.canvas;
  const ellipseLayer = wrapped.item.layers[0] as Extract<SpriteLayer, { readonly op: 'shape' }>;
  const bladeLayer = wrapped.item.layers[1] as Extract<SpriteLayer, { readonly op: 'shape' }>;
  const partLayer = wrapped.item.layers[2] as Extract<SpriteLayer, { readonly op: 'part' }>;
  const eraseLayer = wrapped.item.layers[5] as Extract<SpriteLayer, { readonly op: 'erase' }>;
  // The blade and sheen clip to the ellipse, so its single pass also retains the probe margin.
  const ellipseSdf = rasterizeSdfLayer(
    (px, py) => evalShapeSdf(ellipseLayer.shape, px, py, w, h, ellipseLayer.mirror),
    w,
    h,
    shapeBounds(ellipseLayer.shape, w, h, ellipseLayer.mirror, ellipseLayer.feather ?? 0),
    null,
    0,
    ellipseLayer.feather ?? 0,
    false,
    undefined,
    true,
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
  // Erasing uses coverage alone, so the reference pass skips gradient probes.
  rasterizeSdfLayer(
    (px, py) => evalShapeSdf(eraseLayer.shape, px, py, w, h, eraseLayer.mirror),
    w,
    h,
    shapeBounds(eraseLayer.shape, w, h, eraseLayer.mirror),
    null,
    0,
    0,
    false,
    { ...createSdfScratchBuffers(w, h), needsGradient: false },
  );
  return counts;
};

// 1. Verify each layer's SDF geometry is evaluated exactly once across final + 3 stage outputs,
//    and the raster-only stages do no evidence or telemetry work.
const allOpsDoc = readSpriteDocument(allOpsRaw, 'emblem.ashfox');
const expectedCounts = measureSinglePassExpectedCounts(allOpsDoc);
const { counts: actualCounts, doc: instrumentedDoc } = instrumentDocForSdfCounts(allOpsDoc);
const ramps = buildMaterialRamps(instrumentedDoc.materials);

type AnyFn = (...args: unknown[]) => unknown;

/**
 * Wraps track.ts, canvas/outline entrypoints, and shading/pattern/grain/RGB evaluators to verify
 * single-pass per-cell evaluation across all four stage canvases and final-only tracking.
 */
const paintWithTrackingCounts = <T>(paint: () => T) => {
  const calls = new Map<string, number>();
  const evals = new Map<string, number>();
  const canvases = new Set<Canvas>();
  let stage = 'shared';
  const restores: (() => void)[] = [];
  const replace = (target: Record<string, unknown>, name: string, wrap: (fn: AnyFn) => AnyFn) => {
    const original = target[name] as AnyFn;
    target[name] = wrap(original);
    restores.push(() => {
      target[name] = original;
    });
  };
  try {
    const canvasModule: Record<string, unknown> = require('../../src/compiler/sprite/canvas');
    replace(canvasModule, 'paintSdfRegion', (original) => (...args) => {
      for (const canvas of args[0] as readonly Canvas[]) canvases.add(canvas);
      evals.set('paintSdfRegion', (evals.get('paintSdfRegion') ?? 0) + 1);
      return original(...args);
    });
    const outlineModule: Record<string, unknown> = require('../../src/compiler/sprite/outline');
    replace(outlineModule, 'applySmoothOutline', (original) => (...args) => {
      const canvas = args[0] as Canvas;
      canvases.add(canvas);
      stage = canvas.stage;
      const result = original(...args);
      stage = 'shared';
      return result;
    });
    const shade: Record<string, unknown> = require('../../src/compiler/sprite/shade');
    for (const [target, fn] of [
      [require('../../src/compiler/sprite/materialField'), 'evaluatePattern'],
      [require('../../src/compiler/sprite/pixel'), 'evaluateCellSample'],
      [shade, 'prepareShadeLight'],
      [shade, 'evaluateMaterialShade'],
      [shade, 'grainDelta'],
      [require('../../src/compiler/sprite/pixel'), 'resolvePixelRgb'],
    ] as const) {
      replace(target, fn, (original) => (...args) => {
        evals.set(fn, (evals.get(fn) ?? 0) + 1);
        return original(...args);
      });
    }
    const track: Record<string, unknown> = require('../../src/compiler/sprite/track');
    for (const name of Object.keys(track)) {
      if (typeof track[name] !== 'function') continue;
      replace(track, name, (original) => (...args) => {
        const key = `${stage}:${name}`;
        calls.set(key, (calls.get(key) ?? 0) + 1);
        return original(...args);
      });
    }
    return { staged: paint(), calls, evals, canvases };
  } finally {
    for (const restore of restores) restore();
  }
};

const { staged, calls, evals, canvases } = paintWithTrackingCounts(() =>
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
const finalShadedPixels = calls.get('shared:createPixelEvidence')!;
assert.ok(finalShadedPixels > 0);
assert.equal(calls.get('shared:recordShadedPixel'), finalShadedPixels);
// One draft, one published record and one owner record per layer across all stages.
assert.equal(calls.get('shared:createTelemetryDraft'), 1);
assert.equal(calls.get('shared:finishTelemetry'), 1);
assert.equal(calls.get('shared:createLayerEvidence'), allOpsDoc.item.layers.length);
// Both shapes, the part, the erase and the clipped pattern enter beginClipLayer once.
// Only the blade and sheen resolve a clip field.
assert.equal(calls.get('shared:beginClipLayer'), 5);
assert.equal(staged.final.telemetry.clipLayerCount, 2);
// Multi-stage sharing: light prep once per non-overlay SDF layer; pattern/shade/grain at most once
// per covered cell across all 4 stages; RGB never resolved for silhouette and shared by grain/final.
assert.equal(evals.get('paintSdfRegion'), 5);
assert.equal(evals.get('prepareShadeLight'), 3);
assert.ok(
  evals.get('evaluatePattern')! > 0 &&
    evals.get('evaluatePattern')! <= evals.get('evaluateCellSample')!,
);
assert.ok(
  evals.get('evaluateMaterialShade')! > 0 &&
    evals.get('evaluateMaterialShade')! <= finalShadedPixels,
);
assert.ok(evals.get('grainDelta')! > 0 && evals.get('grainDelta')! <= finalShadedPixels);
assert.ok(evals.get('resolvePixelRgb')! <= finalShadedPixels * 2);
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
const draft = [...canvases].find((canvas) => canvas.stage === 'final')!.telemetry!;
assert.deepEqual(finishTelemetry(draft, allOpsDoc, finalBytes, null), staged.final.telemetry);
assert.notDeepEqual(shadeBytes, grainBytes);
assert.notDeepEqual(grainBytes, finalBytes);

// Pattern telemetry follows visible owners, including inactive stripes and alpha ties.
const pattern = { kind: 'stripe', axis: 'x', period: 2, width: 1, offset: 0 } as const;
const fill = { id: 'a', op: 'fill', material: 'steel', pattern, grain: DISABLED_GRAIN } as const;
const solid = { ...fill, id: 'b', material: 'gold', pattern: { kind: 'solid' } } as const;
const erase = (width: number): SpriteLayer => ({
  id: 'cut',
  op: 'erase',
  mirror: 'none',
  shape: { kind: 'rect', x: -2, y: -2, width, height: 68 },
});
const coverage = (...layers: SpriteLayer[]) => {
  const doc = { ...allOpsDoc, item: { ...allOpsDoc.item, layers } };
  const t = paintSpriteStages(doc, ramps).final.telemetry;
  return [t.authoredPatternPixels, t.materialCount, t.opaquePixels];
};
assert.deepEqual(coverage(fill, { ...fill, id: 'again' }), [2048, 1, 4096]);
assert.deepEqual(coverage(fill, { ...solid, alpha: 0.24 }), [2048, 1, 4096]);
assert.deepEqual(coverage(fill, { ...solid, alpha: 0.25 }), [0, 1, 4096]);
assert.deepEqual(coverage(fill, solid), [0, 1, 4096]);
const twoMaterials = { ...fill, pattern: { ...pattern, to_material: 'gold' } };
assert.deepEqual(coverage(twoMaterials), [2048, 2, 4096]);
assert.deepEqual(coverage(fill, erase(34)), [1024, 1, 2048]);
assert.deepEqual(coverage(fill, erase(68)), [0, 0, 0]);
assert.deepEqual(coverage({ ...fill, alpha: 0.0015 }), [0, 0, 0]);

// 2. Pin deterministic stage hashes for allOpsRaw (updated for #1220 material shader form relief
//    and blade ridge width). `sheen` and `occupied_speck` are overlay patterns that shade from the
//    preceding layer's tone, so all four rasters depend on each stage tracking base tones correctly.
const expectedProduct = {
  final: 'sha256:36924bce93aa1addceda5f933aded9202ad36d31ebfe79a47702f643c22ecebf',
  silhouette: 'sha256:8e4e79b69227a4fa7c7ec47500aed56dac231b695aae5d4d1f98c9a3d38f3fc6',
  shade: 'sha256:eca914fc1a8b23a6d6f4ba7e01b935ebda52f9d6e6721a8a87d2313648873738',
  grain: 'sha256:6bb9294932d33399f7b9cdebda2821019217e9f175b18eff0e8fe06cf5773adb',
  evidence: 'sha256:482295f6c1b1fa2baa7afc704419de8ff11bb230b436b0a7756761b0df5c8f21',
  telemetry: {
    width: 64,
    height: 64,
    profile: 'item',
    opaquePixels: 1418,
    layerCount: 7,
    authoredPatternPixels: 292,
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
  expectedProduct,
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
    pixelCtx: { shadeOnly: true, silhouetteRgb: null, ramps: new Map() },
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

// 4. Verify zero color/grain computation in silhouette stage and zero grain in shade stage.
const bodyLayer = allOpsDoc.item.layers[0] as Extract<SpriteLayer, { readonly op: 'shape' }>;
const bodyRegion = rasterizeSdfLayer(
  (px, py) => evalShapeSdf(bodyLayer.shape, px, py, 64, 64, bodyLayer.mirror),
  64,
  64,
  shapeBounds(bodyLayer.shape, 64, 64, bodyLayer.mirror),
);
const runIsolated = (stage: 'silhouette' | 'shade') => {
  const c: Canvas = {
    width: 64,
    height: 64,
    stage,
    rgba: new Float32Array(64 * 64 * 4),
    evidence: null,
    baseTones: null,
    telemetry: null,
    pixelCtx: {
      shadeOnly: stage === 'shade',
      silhouetteRgb: stage === 'silhouette' ? SILHOUETTE_RGB : null,
      ramps,
    },
  };
  const { material, shade, grain } = bodyLayer;
  return paintWithTrackingCounts(() =>
    paintSdfRegion([c], bodyRegion, material, shade, grain, undefined, null),
  ).evals;
};
const sil = runIsolated('silhouette');
for (const fn of ['evaluateMaterialShade', 'grainDelta', 'resolvePixelRgb']) {
  assert.equal(sil.get(fn) ?? 0, 0);
}
const shd = runIsolated('shade');
assert.equal(shd.get('grainDelta'), undefined);
assert.ok((shd.get('evaluateMaterialShade') ?? 0) > 0 && (shd.get('resolvePixelRgb') ?? 0) > 0);

console.log('sprite geometry reuse ok');
