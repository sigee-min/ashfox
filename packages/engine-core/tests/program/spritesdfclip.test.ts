import { shapeSource } from '../support/shapeSource';
import type { ShapeSpec } from '../../src/textures/shape/contract';
import assert from 'node:assert/strict';
import { paintSpriteStages } from '../../src/compiler/sprite/paint';
import { buildMaterialRamps } from '../../src/compiler/sprite/ramp';
import { evalShapeSdf, prepareMaskSdf } from '../../src/textures/shape/sdf';
import {
  DISABLED_GRAIN,
  type SpriteDocument,
  type SpriteLayer,
  type SpriteMask,
} from '../../src/project/sprite/contract';
import { readSpriteDocument } from '../../src/project/sprite/read';

// Clip insets: negative insets expand smoothly without sentinel truncation, alongside positive,
// mirrored, chained, and part-mask clip targets.
const clipMaterials: SpriteDocument['materials'] = [
  { id: 'base', ramp: { mode: 'auto', base: '#304050', preset: 'cool' } },
  { id: 'cover', ramp: { mode: 'auto', base: '#d8a642', preset: 'warm' } },
];
const clipRamps = buildMaterialRamps(clipMaterials);
const flatShade = { form: 'flat' as const };
const noGrain = DISABLED_GRAIN;
const fullCanvasRect: ShapeSpec = { kind: 'rect', x: 0, y: 0, width: 64, height: 64 };

{
  const rectLayer = {
    op: 'shape',
    material: 'base',
    shade: flatShade,
    grain: noGrain,
    mirror: 'none',
  };
  const occupied = {
    ...rectLayer,
    id: 'occupied',
    shape: { kind: 'rect', at: [8, 8], size: [24, 48] },
  };
  const target = {
    ...rectLayer,
    id: 'target',
    shape: { kind: 'rect', at: [24, 8], size: [24, 48] },
    alpha: 0,
  };
  for (const overlay of [
    { ...rectLayer, shape: shapeSource(fullCanvasRect) },
    { op: 'pattern', pattern: { kind: 'solid' } },
  ]) {
    for (const clip of [undefined, 'canvas', 'occupied']) {
      for (const clip_to of [undefined, target.id]) {
        const layer = { ...overlay, id: 'cover', material: 'cover', clip, clip_to };
        const doc = readSpriteDocument({
          masks: [],
          materials: clipMaterials,
          item: {
            id: 'clip_modes',
            canvas: [64, 64],
            profile: 'item',
            layers: [occupied, target, layer],
          },
        });
        const { evidence } = paintSpriteStages(doc, clipRamps).final;
        const painted = [16, 28, 40, 56].map((x) => evidence[32 * 64 + x]?.layer === layer.id);
        const label = `${layer.op} clip=${clip} clip_to=${clip_to}`;
        const occupiedOnly = clip === 'occupied' || (clip === undefined && layer.op === 'pattern');
        const expected = occupiedOnly ? [true, true, false, false] : [true, true, true, true];
        assert.deepEqual(painted, clip_to ? [false, true, true, false] : expected, label);
        assert.equal(doc.item.layers[2] && 'clip' in doc.item.layers[2], !clip_to, label);
      }
    }
  }
}

const renderClipLayers = (layers: readonly SpriteLayer[], masks: readonly SpriteMask[] = []) =>
  paintSpriteStages(
    {
      masks,
      materials: clipMaterials,
      item: { id: 'clip_inset_test', canvas: [64, 64], profile: 'item', layers },
    },
    clipRamps,
  ).final;

const assertAlphaMatchesAnalytical = (
  label: string,
  rgba: Uint8Array,
  width: number,
  height: number,
  evalDist: (px: number, py: number) => number,
): void => {
  let opaqueInside = 0;
  let clearOutside = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = rgba[(y * width + x) * 4 + 3]!;
      const dist = evalDist(x + 0.5, y + 0.5);
      if (dist <= -1.25) {
        assert.equal(alpha, 255, `${label}: expected opaque at (${x},${y}), dist=${dist}`);
        opaqueInside += 1;
      } else if (dist >= 1.75) {
        assert.equal(alpha, 0, `${label}: expected transparent at (${x},${y}), dist=${dist}`);
        clearOutside += 1;
      }
    }
  }
  assert.ok(opaqueInside > 0, `${label}: expected non-empty interior`);
  assert.ok(clearOutside > 0, `${label}: expected non-empty exterior`);
};

// 1. Negative inset on circular and eccentric ellipses expands smoothly and symmetrically.
{
  const target: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 6, ry: 6 };
  const result = renderClipLayers([
    {
      id: 'target',
      op: 'shape',
      shape: target,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
    },
    {
      id: 'expanded',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip_to: 'target',
      inset: -16,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  const rgba = result.raster.rgba.copy();
  assertAlphaMatchesAnalytical(
    'negative-inset-circle',
    rgba,
    64,
    64,
    (px, py) => evalShapeSdf(target, px, py, 64, 64, 'none').dist - 16,
  );
  // Check 4-way quadrant symmetry across the full expanded contour.
  for (let y = 0; y < 32; y += 1) {
    for (let x = 0; x < 32; x += 1) {
      const a00 = rgba[(y * 64 + x) * 4 + 3]!;
      const a10 = rgba[(y * 64 + (63 - x)) * 4 + 3]!;
      const a01 = rgba[((63 - y) * 64 + x) * 4 + 3]!;
      const a11 = rgba[((63 - y) * 64 + (63 - x)) * 4 + 3]!;
      assert.equal(a00, a10, `horizontal symmetry mismatch at (${x},${y})`);
      assert.equal(a00, a01, `vertical symmetry mismatch at (${x},${y})`);
      assert.equal(a00, a11, `diagonal symmetry mismatch at (${x},${y})`);
    }
  }
}

{
  // Eccentric ellipse where approximate SDF underestimates Euclidean distance beyond rx + |inset|.
  const eccentric: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 14, ry: 4 };
  const result = renderClipLayers([
    {
      id: 'eccentric',
      op: 'shape',
      shape: eccentric,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
    },
    {
      id: 'expanded',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip_to: 'eccentric',
      inset: -12,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'negative-inset-eccentric',
    result.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalShapeSdf(eccentric, px, py, 64, 64, 'none').dist - 12,
  );
}

{
  // Large negative inset reaching all four canvas bounds without truncation.
  const tiny: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 4, ry: 4 };
  const result = renderClipLayers([
    {
      id: 'tiny',
      op: 'shape',
      shape: tiny,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
    },
    {
      id: 'full_expand',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip_to: 'tiny',
      inset: -44,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  const rgba = result.raster.rgba.copy();
  assert.equal(rgba[(0 * 64 + 0) * 4 + 3], 255);
  assert.equal(rgba[(0 * 64 + 63) * 4 + 3], 255);
  assert.equal(rgba[(63 * 64 + 0) * 4 + 3], 255);
  assert.equal(rgba[(63 * 64 + 63) * 4 + 3], 255);
}

// 2. Positive inset shrinks the clipped consumer cleanly against analytical distance.
{
  const target: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 20, ry: 20 };
  const result = renderClipLayers([
    {
      id: 'target',
      op: 'shape',
      shape: target,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      alpha: 0,
    },
    {
      id: 'shrunk',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip_to: 'target',
      inset: 6,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'positive-inset-circle',
    result.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalShapeSdf(target, px, py, 64, 64, 'none').dist + 6,
  );
}

// 3. Mirrored clip target expands both mirrored lobes symmetrically.
{
  const lobe: ShapeSpec = { kind: 'ellipse', cx: 16, cy: 32, rx: 4, ry: 4 };
  const result = renderClipLayers([
    {
      id: 'mirrored',
      op: 'shape',
      shape: lobe,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'x',
      clip: 'canvas',
    },
    {
      id: 'expanded',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip_to: 'mirrored',
      inset: -10,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  const rgba = result.raster.rgba.copy();
  assertAlphaMatchesAnalytical(
    'mirrored-negative-inset',
    rgba,
    64,
    64,
    (px, py) => evalShapeSdf(lobe, px, py, 64, 64, 'x').dist - 10,
  );
  for (let y = 0; y < 64; y += 1) {
    for (let x = 0; x < 32; x += 1) {
      assert.equal(rgba[(y * 64 + x) * 4 + 3], rgba[(y * 64 + (63 - x)) * 4 + 3]);
    }
  }
}

// 4. Chained clips propagate outward domain expansion through negative and mixed-sign chains.
{
  const seed: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 4, ry: 4 };
  const negChain = renderClipLayers([
    {
      id: 'seed',
      op: 'shape',
      shape: seed,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      alpha: 0,
    },
    {
      id: 'mid',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip_to: 'seed',
      inset: -6,
      alpha: 0,
    },
    {
      id: 'outer',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip_to: 'mid',
      inset: -8,
    },
  ]);
  assert.equal(negChain.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'chained-negative-inset',
    negChain.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalShapeSdf(seed, px, py, 64, 64, 'none').dist - 14,
  );

  const mixedSeed: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 8, ry: 8 };
  const mixedChain = renderClipLayers([
    {
      id: 'seed',
      op: 'shape',
      shape: mixedSeed,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      alpha: 0,
    },
    {
      id: 'shrunk',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip_to: 'seed',
      inset: 4,
      alpha: 0,
    },
    {
      id: 'reexpanded',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip_to: 'shrunk',
      inset: -14,
    },
  ]);
  assert.equal(mixedChain.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'chained-mixed-inset',
    mixedChain.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalShapeSdf(mixedSeed, px, py, 64, 64, 'none').dist - 10,
  );
}

// 5. Part mask clip target expands beyond its mask placement box on negative inset.
{
  const partMask: SpriteMask = {
    id: 'orb_mask',
    width: 16,
    height: 16,
    mirror: 'none',
    shapes: [{ mode: 'add', shape: { kind: 'ellipse', cx: 8, cy: 8, rx: 5, ry: 5 } }],
  };
  const evalMask = prepareMaskSdf(partMask, 24, 24, 1, 'none');
  const result = renderClipLayers(
    [
      {
        id: 'part_target',
        op: 'part',
        mask: 'orb_mask',
        material: 'base',
        at: [24, 24],
        shade: flatShade,
        grain: noGrain,
        mirror: 'none',
      },
      {
        id: 'expanded',
        op: 'shape',
        shape: fullCanvasRect,
        material: 'cover',
        shade: flatShade,
        grain: noGrain,
        mirror: 'none',
        clip_to: 'part_target',
        inset: -12,
      },
    ],
    [partMask],
  );
  assert.equal(result.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'part-mask-negative-inset',
    result.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalMask(px, py).dist - 12,
  );
}

// 6. A transparent expanding clip consumer leaves the part's paint bounds intact.
{
  const mask: SpriteMask = {
    id: 'oversized_mask',
    width: 8,
    height: 8,
    mirror: 'none',
    shapes: [{ mode: 'add', shape: { kind: 'rect', x: 0, y: 0, width: 16, height: 8 } }],
  };
  const target: SpriteLayer = {
    id: 'part_target',
    op: 'part',
    mask: mask.id,
    material: 'base',
    at: [24, 24],
    shade: flatShade,
    grain: noGrain,
    mirror: 'none',
  };
  const consumer: SpriteLayer = {
    id: 'expanded',
    op: 'shape',
    shape: fullCanvasRect,
    material: 'cover',
    shade: flatShade,
    grain: noGrain,
    mirror: 'none',
    clip_to: target.id,
    inset: -1,
    alpha: 0,
  };
  const targetPixels = renderClipLayers([target], [mask]).raster.rgba.copy();
  const clippedPixels = renderClipLayers([target, consumer], [mask]).raster.rgba.copy();
  // #1188 clips overhanging shapes to the part's declared canvas.
  const right = target.at[0] + mask.width;
  const boundary = (28 * 64 + right) * 4 + 3;
  assert.equal(targetPixels[boundary - 4], 255, 'target paints up to the placement boundary');
  assert.equal(targetPixels[boundary], 0, 'target stops at the placement boundary');
  assert.ok(
    targetPixels.every((channel, index) => channel === clippedPixels[index]),
    'a transparent expanding consumer must preserve all target RGBA pixels',
  );
  const visiblePixels = renderClipLayers(
    [target, { ...consumer, alpha: 1 }],
    [mask],
  ).raster.rgba.copy();
  assert.equal(
    visiblePixels[boundary],
    255,
    'the retained distance lets the consumer paint beyond the boundary',
  );
}
