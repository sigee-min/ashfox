import { shapeSource } from '../support/shapeSource';
const sourceMask = ({ width, height, shapes, ...props }: SpriteMask) => ({
  ...props,
  size: [width, height],
  shapes: shapes.map(({ mode, shape }) => ({
    mode,
    shape: shapeSource(shape),
  })),
});
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import { rasterizePartMaskSdf } from '../../src/compiler/sprite/partMask';
import { evalShapeSdf } from '../../src/textures/shape/sdf';
import { evaluateMaterialShade } from '../../src/compiler/sprite/shade';
import { shapeBounds } from '../../src/compiler/sprite/shapeBounds';
import { createSdfScratchBuffers, rasterizeSdfLayer } from '../../src/compiler/sprite/shapes';
import type { ShapeSpec } from '../../src/textures/shape/contract';
import type { LitSpriteShade, Point, SpriteMask } from '../../src/project/sprite/contract';

const plate: SpriteMask = {
  id: 'plate',
  width: 24,
  height: 24,
  mirror: 'none',
  shapes: [{ mode: 'add', shape: { kind: 'rect', x: 2, y: 2, width: 20, height: 20 } }],
};

const renderRoundPart = (material: 'gold' | 'steel', at: Point, scale: number) => {
  const built = compileSpriteDocument(
    {
      masks: [sourceMask(plate)],
      materials: [
        { id: 'steel', ramp: { mode: 'auto', base: '#7b93a8', preset: 'metal' } },
        { id: 'gold', ramp: { mode: 'auto', base: '#d8a642', preset: 'warm' } },
      ],
      item: {
        id: 'round_part_mask_space',
        canvas: [128, 128],
        profile: 'item',
        layers: [
          {
            id: 'part',
            op: 'part',
            mask: plate.id,
            at,
            scale,
            mirror: 'none',
            material,
            shade: {
              form: 'round',
              model: material === 'gold' ? 'gold' : 'metal',
              light: 'top_left',
              contrast: 2,
              specular: 1,
            },
          },
        ],
      },
    },
    'round_part_mask_space.ashfox',
  );
  if (!built.ok) throw new Error(JSON.stringify(built.diagnostics));
  const rgba = built.products[0]!.raster.rgba.copy();
  return (localX: number, localY: number) => {
    const x = at[0] + (localX + 0.5) * scale - 0.5;
    const y = at[1] + (localY + 0.5) * scale - 0.5;
    const offset = (y * 128 + x) * 4;
    return Array.from(rgba.subarray(offset, offset + 4));
  };
};

for (const material of ['gold', 'steel'] as const) {
  const unit = renderRoundPart(material, [6, 8], 1);
  const scaled = renderRoundPart(material, [12, 14], 3);
  for (const [x, y] of [
    [6, 6],
    [12, 12],
    [17, 15],
  ] as const) {
    const expected = unit(x, y);
    assert.equal(expected[3], 255);
    assert.deepEqual(scaled(x, y), expected);
  }
}

const clippedRimTone = (shade: LitSpriteShade, scale: number): number | null => {
  const at = [12, 12] as const;
  const built = compileSpriteDocument(
    {
      masks: [sourceMask(plate)],
      materials: [{ id: 'gold', ramp: { mode: 'auto', base: '#d8a642', preset: 'warm' } }],
      item: {
        id: 'clipped_rim',
        canvas: [128, 128],
        profile: 'item',
        layers: [
          {
            id: 'clip',
            op: 'shape',
            shape: {
              kind: 'rect',
              at: [0, at[1] + 8 * scale],
              size: [128, 64],
            },
            material: 'gold',
            shade: { form: 'flat' },
            mirror: 'none',
            clip: 'canvas',
          },
          {
            id: 'cut',
            op: 'part',
            mask: plate.id,
            at,
            scale,
            mirror: 'none',
            clip_to: 'clip',
            inset: 2 * scale,
            material: 'gold',
            shade,
          },
        ],
      },
    },
    'clipped_rim.ashfox',
  );
  assert.ok(built.ok, built.ok ? '' : JSON.stringify(built.diagnostics));
  const x = at[0] + 3.5 * scale - 0.5;
  const y = at[1] + 10.5 * scale - 0.5;
  const pixel = built.products[0]!.evidence[y * 128 + x];
  assert.equal(pixel?.layer, 'cut');
  return pixel.baseTone;
};

for (const model of ['gold', 'glass'] as const) {
  const shade: LitSpriteShade = { form: 'flat', model, light: 'top', contrast: 2, specular: 1 };
  // At (3.5, 10.5), the nearest mask edge is on the left. The inset cut is
  // half a mask pixel above the sample, so its outward normal is (0, -1).
  const expected = evaluateMaterialShade({
    shade,
    x: 3,
    y: 10,
    lx: 3,
    ly: 10,
    bw: plate.width,
    bh: plate.height,
    sdfDist: -0.5,
    gradX: 0,
    gradY: -1,
    spineT: 0,
    spinePerp: 0,
    hasSpine: false,
  });
  for (const scale of [1, 3]) {
    assert.equal(
      clippedRimTone(shade, scale),
      expected.tone,
      `${model} cut normal at scale ${scale}`,
    );
  }
}

// The scaled part covers the clip corner and its probes extend beyond the clip's paint bounds.
const size = 64;
const corner: ShapeSpec = { kind: 'rect', x: 16, y: 16, width: 24, height: 24 };
const sampleCorner = (x: number, y: number) => evalShapeSdf(corner, x, y, size, size, 'none');
const scratch = createSdfScratchBuffers(size, size);
const { sdf: cornerField } = rasterizeSdfLayer(
  sampleCorner,
  size,
  size,
  shapeBounds(corner, size, size, 'none'),
  null,
  0,
  0,
  false,
  scratch,
  true,
);
const cx = 16.5;
const cy = 17.5;
const cornerPixel = 17 * size + 16;
for (const scale of [7.5, 8]) {
  const part = rasterizePartMaskSdf(plate, size, size, -16, -16, scale, 'none', cornerField, 0);
  assert.equal(part.coverage[cornerPixel], 1);
  const step = scale / 2;
  const dx = sampleCorner(cx + step, cy).dist - sampleCorner(cx - step, cy).dist;
  const dy = sampleCorner(cx, cy + step).dist - sampleCorner(cx, cy - step).dist;
  const length = Math.hypot(dx, dy);
  assert.ok(Math.abs(part.gradX[cornerPixel]! - dx / length) < 1e-6, `gradX at ${scale}x`);
  assert.ok(Math.abs(part.gradY[cornerPixel]! - dy / length) < 1e-6, `gradY at ${scale}x`);
}

const checkGradientProbes = () => {
  const shapeProbes = { rect: 0, ellipse: 0, ring: 0 };
  const partProbes = new Map([
    [1, 0],
    [3, 0],
  ]);
  // At the fixture's scales, gradient taps reach integer coordinates. Center
  // and coverage samples always use half- or eighth-pixel coordinates.
  const isGradientProbe = (x: number, y: number) => Number.isInteger(x) || Number.isInteger(y);
  const sdf: typeof import('../../src/textures/shape/sdf') = require('../../src/textures/shape/sdf');
  const { evalShapeSdf, prepareMaskSdf } = sdf;
  const countShapeProbes: typeof evalShapeSdf = (...args) => {
    const [{ kind }, x, y] = args;
    if ((kind === 'rect' || kind === 'ellipse' || kind === 'ring') && isGradientProbe(x, y)) {
      shapeProbes[kind] += 1;
    }
    return evalShapeSdf(...args);
  };
  const countPartProbes: typeof prepareMaskSdf = (...args) => {
    const sample = prepareMaskSdf(...args);
    const scale = args[3];
    return (x: number, y: number) => {
      if (isGradientProbe(x, y)) partProbes.set(scale, (partProbes.get(scale) ?? 0) + 1);
      return sample(x, y);
    };
  };
  const shapeMock = mock.getter(sdf, 'evalShapeSdf', () => countShapeProbes);
  const partMock = mock.getter(sdf, 'prepareMaskSdf', () => countPartProbes);
  const glass: LitSpriteShade = {
    form: 'flat',
    model: 'glass',
    light: 'top_left',
    contrast: 2,
    specular: 1,
  };
  try {
    const built = compileSpriteDocument({
      masks: [sourceMask(plate)],
      materials: [{ id: 'gold', ramp: { mode: 'auto', base: '#d8a642', preset: 'warm' } }],
      item: {
        id: 'gradient_probes',
        canvas: [128, 128],
        profile: 'item',
        layers: [
          {
            id: 'rim',
            op: 'shape',
            material: 'gold',
            shade: glass,
            shape: { kind: 'ring', at: [90, 84], radius: 17, thickness: 7 },
          },
          {
            id: 'base',
            op: 'shape',
            material: 'gold',
            shade: { form: 'flat' },
            feather: 1,
            shape: { kind: 'rect', at: [8, 8], size: [50, 48], rotate: 17 },
          },
          {
            id: 'plate',
            op: 'part',
            material: 'gold',
            shade: { form: 'flat', model: 'standard' },
            mask: plate.id,
            at: [2, 56],
          },
          {
            id: 'glass',
            op: 'part',
            material: 'gold',
            shade: glass,
            mask: plate.id,
            at: [4, 4],
            scale: 3,
            clip_to: 'base',
          },
          {
            id: 'cut',
            op: 'erase',
            clip_to: 'base',
            inset: 1,
            shape: { kind: 'ellipse', at: [22, 14], rx: 11, ry: 7, rotate: 27 },
          },
        ],
      },
    });
    assert.ok(built.ok, built.ok ? '' : JSON.stringify(built.diagnostics));
    const product = built.products[0]!;
    const stageBytes = createHash('sha256');
    for (const stage of [product.stages.silhouette, product.stages.shade, product.stages.grain]) {
      stageBytes.update(stage.rgba.copy());
    }
    assert.deepEqual(
      {
        png: product.receipt.pngHash,
        stages: stageBytes.digest('hex'),
        flatShapeProbes: shapeProbes.rect,
        eraseProbes: shapeProbes.ellipse,
        flatPartProbes: partProbes.get(1),
        litShapeProbed: shapeProbes.ring > 0,
        litPartProbed: partProbes.get(3)! > 0,
      },
      {
        png: 'sha256:95607d6b2aa773afa02d665612596f1a4d37b49ac6b214dc796a8aa42a378f64',
        stages: '96edc255b6d3d29931b623acf63ec6b62f08b74ed5a7c134c98e5998053f66ae',
        flatShapeProbes: 0,
        eraseProbes: 0,
        flatPartProbes: 0,
        litShapeProbed: true,
        litPartProbed: true,
      },
    );
  } finally {
    partMock.mock.restore();
    shapeMock.mock.restore();
  }
};

checkGradientProbes();

{
  const shape: ShapeSpec = {
    kind: 'blade',
    x1: 5,
    y1: 2,
    x2: 5,
    y2: 22,
    base_width: 6,
    tip_width: 4,
    belly: 0,
    curve: 0,
  };
  const mask: SpriteMask = { ...plate, shapes: [{ mode: 'add', shape }] };
  const draw = (part: boolean) => {
    const paint = {
      id: 'ink',
      mirror: 'x',
      material: 'steel',
      shade: { form: 'flat', model: 'metal', light: 'top_left', contrast: 2, specular: 1 },
    } as const;
    const built = compileSpriteDocument(
      {
        masks: [sourceMask({ ...mask, width: 64, height: 64 })],
        materials: [
          {
            id: 'steel',
            ramp: { mode: 'auto', base: '#7b93a8', preset: 'metal' },
          },
        ],
        item: {
          id: 'parity',
          canvas: [64, 64],
          profile: 'item',
          layers: [
            part
              ? { ...paint, op: 'part', mask: mask.id, at: [0, 0], scale: 1 }
              : { ...paint, op: 'shape', shape: shapeSource(shape) },
          ],
        },
      },
      'parity.ashfox',
    );
    assert.ok(built.ok, built.ok ? '' : JSON.stringify(built.diagnostics));
    return built.products[0]!.raster.rgba.copy();
  };
  assert.deepEqual(draw(true), draw(false));
  const scratch = createSdfScratchBuffers(24, 24);
  const raster = (m: SpriteMask) =>
    rasterizePartMaskSdf(m, 24, 24, 0, 0, 1, 'x', null, 0, 0, scratch);
  assert.equal(raster(mask).spineValid![12 * 24 + 5], 1);
  const mixed = raster({
    ...mask,
    shapes: [
      ...mask.shapes,
      { mode: 'subtract', shape: { kind: 'rect', x: 4, y: 9, width: 2, height: 3 } },
      { mode: 'add', shape: { kind: 'rect', x: 10, y: 3, width: 4, height: 17 } },
    ],
  });
  for (const x of [5, 18]) {
    assert.equal(mixed.spineValid![6 * 24 + x], 1);
    assert.equal(mixed.coverage[12 * 24 + x], 1);
    assert.equal(mixed.spineValid![12 * 24 + x], 0);
  }
  assert.equal(mixed.spineValid![6 * 24 + 11], 0);
  assert.equal(raster(plate).spineValid, null);
}
