import assert from 'node:assert/strict';

import { AUTO_ATLAS_GUTTER_PX, resolveAtlasPadding } from '../../src/textures/atlas/contract';
import { packMaxRectsAtlas } from '../../src/textures/atlas/maxRects';
import { packShelfAtlas, packUniformGridAtlas } from '../../src/textures/atlas/pack';

// 1. Default padding resolution derives 1px border margin from 2px gutter.
{
  const resolved = resolveAtlasPadding({ gutterPx: AUTO_ATLAS_GUTTER_PX });
  assert.equal(resolved.gutterPx, 2);
  assert.equal(resolved.borderMarginPx, 1);
  assert.equal(resolved.minDim, 1);
  assert.equal(resolved.maxDim, 4096);
}

// 2. Shelf packer honors borderMarginPx and gutterPx while keeping power-of-2 dimensions.
{
  const items = [
    { id: 'a', width: 16, height: 16 },
    { id: 'b', width: 16, height: 8 },
    { id: 'c', width: 12, height: 12 },
  ];
  const packed = packShelfAtlas(items, { gutterPx: 4, borderMarginPx: 2, minDim: 1 });
  assert.ok(packed);
  assert.equal(packed.width & (packed.width - 1), 0);
  assert.equal(packed.height & (packed.height - 1), 0);
  const rects = [...packed.placements.values()];
  for (const r of rects) {
    assert.ok(r.x >= 2 && r.y >= 2);
    assert.ok(r.x + r.width + 2 <= packed.width);
    assert.ok(r.y + r.height + 2 <= packed.height);
  }
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i]!;
      const b = rects[j]!;
      const sepX = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width));
      const sepY = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height));
      assert.ok(Math.max(sepX, sepY) >= 4);
    }
  }
}

// 3. MaxRects packer respects explicitSize expansion and fail-closed overflow.
{
  const expanded = packMaxRectsAtlas([{ id: 'block', width: 64, height: 32 }], {
    gutterPx: 2,
    borderMarginPx: 1,
    minDim: 16,
    explicitSize: [64, 64],
  });
  assert.ok(expanded);
  assert.equal(expanded.width, 128);
  assert.equal(expanded.height, 64);
  assert.deepEqual(expanded.placements.get('block'), { x: 1, y: 1, width: 64, height: 32 });

  const tooSmall = packMaxRectsAtlas([{ id: 'big', width: 16, height: 10 }], {
    gutterPx: 2,
    borderMarginPx: 1,
    explicitSize: [8, 8],
  });
  assert.equal(tooSmall, null);
}

// 4. Uniform grid packer produces deterministic sorted grid slots with gutter and border margin.
{
  const grid = packUniformGridAtlas(
    [
      { id: 'tile_b', width: 16, height: 16 },
      { id: 'tile_a', width: 16, height: 16 },
      { id: 'tile_c', width: 16, height: 16 },
    ],
    { gutterPx: 2, borderMarginPx: 1, minDim: 16 },
  );
  assert.equal(grid.width, 64);
  assert.equal(grid.height, 64);
  assert.deepEqual(grid.placements.get('tile_a'), { x: 1, y: 1, width: 16, height: 16 });
  assert.deepEqual(grid.placements.get('tile_b'), { x: 19, y: 1, width: 16, height: 16 });
  assert.deepEqual(grid.placements.get('tile_c'), { x: 1, y: 19, width: 16, height: 16 });
}
