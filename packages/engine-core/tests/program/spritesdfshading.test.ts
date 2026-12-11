import assert from 'node:assert/strict';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import type { Point } from '../../src/project/sprite/contract';

const renderRoundPart = (material: 'gold' | 'steel', at: Point, scale: number) => {
  const built = compileSpriteDocument(
    {
      masks: [
        {
          id: 'round_plate',
          width: 24,
          height: 24,
          mirror: 'none',
          shapes: [{ mode: 'add', shape: { kind: 'rect', x: 2, y: 2, width: 20, height: 20 } }],
        },
      ],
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
            mask: 'round_plate',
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
