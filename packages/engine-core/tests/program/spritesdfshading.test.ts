import assert from 'node:assert/strict';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import { rasterizePartMaskSdf } from '../../src/compiler/sprite/partMask';
import { evalShapeSdf } from '../../src/compiler/sprite/sdf';
import { evaluateMaterialShade } from '../../src/compiler/sprite/shade';
import {
  createSdfScratchBuffers,
  rasterizeSdfLayer,
  shapeBounds,
} from '../../src/compiler/sprite/shapes';
import type {
  LitSpriteShade,
  Point,
  ShapeSpec,
  SpriteMask,
} from '../../src/project/sprite/contract';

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
      masks: [plate],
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
      masks: [plate],
      materials: [{ id: 'gold', ramp: { mode: 'auto', base: '#d8a642', preset: 'warm' } }],
      item: {
        id: 'clipped_rim',
        canvas: [128, 128],
        profile: 'item',
        layers: [
          {
            id: 'clip',
            op: 'shape',
            shape: { kind: 'rect', x: 0, y: at[1] + 8 * scale, width: 128, height: 64 },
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
