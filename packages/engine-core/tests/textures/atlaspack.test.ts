import assert from 'node:assert/strict';

import { AUTO_ATLAS_GUTTER_PX, resolveAtlasPadding } from '../../src/textures/atlas/contract';
import { packMaxRectsAtlas } from '../../src/textures/atlas/maxRects';
import { packShelfAtlas } from '../../src/textures/atlas/pack';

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

// 4. Shelf packing sorts uniform tiles by ID and preserves padding across rows.
{
  const grid = packShelfAtlas(
    [
      { id: 'tile_b', width: 16, height: 16 },
      { id: 'tile_d', width: 16, height: 16 },
      { id: 'tile_a', width: 16, height: 16 },
      { id: 'tile_c', width: 16, height: 16 },
    ],
    { gutterPx: 2, borderMarginPx: 1, minDim: 16 },
  );
  assert.ok(grid);
  assert.equal(grid.width, 64);
  assert.equal(grid.height, 64);
  assert.deepEqual(grid.placements.get('tile_a'), { x: 1, y: 1, width: 16, height: 16 });
  assert.deepEqual(grid.placements.get('tile_b'), { x: 19, y: 1, width: 16, height: 16 });
  assert.deepEqual(grid.placements.get('tile_c'), { x: 37, y: 1, width: 16, height: 16 });
  assert.deepEqual(grid.placements.get('tile_d'), { x: 1, y: 19, width: 16, height: 16 });
}

// 5. Incremental MaxRects pruning matches naive all-pairs oracle on a representative mixed fixture.
{
  interface OracleRect {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  }

  const contains = (inner: OracleRect, outer: OracleRect): boolean =>
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h;

  const findOracleBest = (
    free: readonly OracleRect[],
    rw: number,
    rh: number,
  ): OracleRect | null => {
    let best: OracleRect | null = null;
    let bestShort = Infinity;
    let bestLong = Infinity;
    for (const f of free) {
      if (rw > f.w || rh > f.h) continue;
      const shortFit = Math.min(f.w - rw, f.h - rh);
      const longFit = Math.max(f.w - rw, f.h - rh);
      const better =
        shortFit < bestShort ||
        (shortFit === bestShort && longFit < bestLong) ||
        (shortFit === bestShort &&
          longFit === bestLong &&
          best !== null &&
          (f.y < best.y || (f.y === best.y && f.x < best.x)));
      if (better) {
        best = { x: f.x, y: f.y, w: rw, h: rh };
        bestShort = shortFit;
        bestLong = longFit;
      }
    }
    return best;
  };

  const splitAndPruneOracle = (free: readonly OracleRect[], best: OracleRect): OracleRect[] => {
    const split: OracleRect[] = [];
    for (const f of free) {
      if (
        best.x >= f.x + f.w ||
        best.x + best.w <= f.x ||
        best.y >= f.y + f.h ||
        best.y + best.h <= f.y
      ) {
        split.push(f);
        continue;
      }
      if (best.x > f.x) split.push({ x: f.x, y: f.y, w: best.x - f.x, h: f.h });
      if (best.x + best.w < f.x + f.w) {
        split.push({ x: best.x + best.w, y: f.y, w: f.x + f.w - (best.x + best.w), h: f.h });
      }
      if (best.y > f.y) split.push({ x: f.x, y: f.y, w: f.w, h: best.y - f.y });
      if (best.y + best.h < f.y + f.h) {
        split.push({ x: f.x, y: best.y + best.h, w: f.w, h: f.y + f.h - (best.y + best.h) });
      }
    }
    return split.filter((cand, i) => !split.some((other, j) => i !== j && contains(cand, other)));
  };

  const packOracle = (
    items: readonly { readonly id: string; readonly width: number; readonly height: number }[],
    maxWidth: number,
    maxHeight: number,
    gutterPx: number,
    borderMarginPx: number,
  ): Readonly<{
    readonly usedHeight: number;
    readonly placements: Map<string, { x: number; y: number; width: number; height: number }>;
  }> | null => {
    const sorted = [...items].sort(
      (a, b) =>
        Math.max(b.width, b.height) - Math.max(a.width, a.height) ||
        b.width * b.height - a.width * a.height ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const innerW = maxWidth - 2 * borderMarginPx + gutterPx;
    const innerH = maxHeight - 2 * borderMarginPx + gutterPx;
    let free: OracleRect[] = [{ x: 0, y: 0, w: innerW, h: innerH }];
    const placements = new Map<string, { x: number; y: number; width: number; height: number }>();
    let usedInnerH = 0;
    for (const item of sorted) {
      const best = findOracleBest(free, item.width + gutterPx, item.height + gutterPx);
      if (best === null) return null;
      placements.set(item.id, {
        x: borderMarginPx + best.x,
        y: borderMarginPx + best.y,
        width: item.width,
        height: item.height,
      });
      if (best.y + best.h > usedInnerH) usedInnerH = best.y + best.h;
      free = splitAndPruneOracle(free, best);
    }
    const usedHeight = usedInnerH > 0 ? usedInnerH - gutterPx + 2 * borderMarginPx : 0;
    return { usedHeight, placements };
  };

  const makeMixedCharts = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `chart_${String(i).padStart(4, '0')}`,
      width: 16 + ((i * 37 + 11) % 80),
      height: 16 + ((i * 53 + 29) % 80),
    }));

  const representative = makeMixedCharts(96);
  const explicitPolicy = {
    gutterPx: 2,
    borderMarginPx: 1,
    minDim: 16,
    maxDim: 2048,
    explicitSize: [1024, 1024] as const,
  };
  const actualExplicit = packMaxRectsAtlas(representative, explicitPolicy);
  const oracleExplicit = packOracle(representative, 1024, 1024, 2, 1);
  assert.ok(actualExplicit && oracleExplicit);
  assert.equal(actualExplicit.width, 1024);
  assert.equal(actualExplicit.height, 1024);
  assert.equal(actualExplicit.placements.size, oracleExplicit.placements.size);
  for (const [id, expected] of oracleExplicit.placements) {
    assert.deepEqual(actualExplicit.placements.get(id), expected);
  }

  const oracleAutoBest = (
    items: readonly { readonly id: string; readonly width: number; readonly height: number }[],
    gutterPx: number,
    borderMarginPx: number,
    minDim: number,
    maxDim: number,
  ): Readonly<{
    readonly width: number;
    readonly height: number;
    readonly placements: Map<string, { x: number; y: number; width: number; height: number }>;
  }> | null => {
    let best: {
      width: number;
      height: number;
      placements: Map<string, { x: number; y: number; width: number; height: number }>;
    } | null = null;
    for (let width = minDim; width <= maxDim; width *= 2) {
      const packed = packOracle(items, width, maxDim, gutterPx, borderMarginPx);
      if (packed === null) continue;
      let height = minDim;
      while (height < packed.usedHeight && height < maxDim) height *= 2;
      if (packed.usedHeight > height) continue;
      const area = width * height;
      const bestArea = best ? best.width * best.height : Infinity;
      if (area < bestArea || (area === bestArea && best !== null && width < best.width)) {
        best = { width, height, placements: packed.placements };
      }
    }
    return best;
  };

  // Reversed input order and auto-sizing match exhaustive power-of-2 oracle.
  const autoPolicy = { gutterPx: 2, borderMarginPx: 1, minDim: 16, maxDim: 4096 };
  const autoForward = packMaxRectsAtlas(representative, autoPolicy);
  const autoReversed = packMaxRectsAtlas([...representative].reverse(), autoPolicy);
  const oracleAuto = oracleAutoBest(representative, 2, 1, 16, 4096);
  assert.ok(autoForward && autoReversed && oracleAuto);
  assert.equal(autoForward.width, oracleAuto.width);
  assert.equal(autoForward.height, oracleAuto.height);
  assert.equal(autoForward.width, autoReversed.width);
  assert.equal(autoForward.height, autoReversed.height);
  for (const [id, expected] of oracleAuto.placements) {
    assert.deepEqual(autoForward.placements.get(id), expected);
    assert.deepEqual(autoReversed.placements.get(id), expected);
  }

  const padded = { gutterPx: 4, borderMarginPx: 2, minDim: 16, maxDim: 2048 };
  for (const [width, height] of [
    [12, 2044],
    [2044, 12],
    [60, 60],
  ] as const) {
    const slots = [{ id: 'tile', width, height }];
    const page = packMaxRectsAtlas(slots, padded);
    assert.deepEqual(page, oracleAutoBest(slots, 4, 2, 16, 2048));
    assert.ok(page);
    assert.deepEqual([page.width, page.height], [width + 4, height + 4]);
    assert.deepEqual(page.placements.get('tile'), { x: 2, y: 2, width, height });
  }

  // Empty input stays valid and deterministic.
  const emptyPacked = packMaxRectsAtlas([], autoPolicy);
  assert.ok(emptyPacked);
  assert.equal(emptyPacked.width, 16);
  assert.equal(emptyPacked.height, 16);
  assert.equal(emptyPacked.placements.size, 0);

  // 6. Bound containment checks and auto-sizing pack attempts on mixed-size charts.
  const measureFixed = (count: number): number => {
    let checks = 0;
    const packed = packMaxRectsAtlas(
      makeMixedCharts(count),
      {
        gutterPx: 2,
        borderMarginPx: 1,
        minDim: 16,
        maxDim: 2048,
        explicitSize: [2048, 2048],
      },
      {
        onContainmentCheck: () => {
          checks += 1;
        },
      },
    );
    assert.ok(packed);
    assert.equal(packed.placements.size, count);
    return checks;
  };

  // All-pairs pruning took ~4.1M checks for 256 charts and ~29.6M for 512 charts.
  const checks256 = measureFixed(256);
  const checks512 = measureFixed(512);
  assert.ok(checks256 > 0 && checks256 < 250_000, `256 charts did ${checks256} containment checks`);
  assert.ok(checks512 > 0 && checks512 < 800_000, `512 charts did ${checks512} containment checks`);
  assert.ok(
    checks512 < checks256 * 5,
    `doubling charts grew checks from ${checks256} to ${checks512}`,
  );

  // Auto-sizing skips wider candidates that cannot beat the best power-of-2 area.
  let autoAttempts = 0;
  const autoPacked = packMaxRectsAtlas(makeMixedCharts(256), autoPolicy, {
    onPackAttempt: () => {
      autoAttempts += 1;
    },
  });
  assert.ok(autoPacked);
  assert.equal(autoAttempts, 1, `auto-sizing ran ${autoAttempts} pack attempts`);
}

{
  const policy = { gutterPx: 4, borderMarginPx: 2, maxDim: 16 };
  const tile = { id: 'tile', width: 12, height: 12 };
  const observer = { onPackAttempt: () => assert.fail('invalid input reached placement') };
  for (const size of [0, -1, 15.5, 17, 32, Infinity, NaN]) {
    for (const explicitSize of [
      [size, 16],
      [16, size],
      [size, size],
    ] as const) {
      assert.equal(packMaxRectsAtlas([tile], { ...policy, explicitSize }, observer), null);
    }
  }
  for (const bounds of [{ maxDim: 0 }, { maxDim: 16.5 }, { minDim: 32 }, { minDim: 0 }]) {
    assert.equal(packMaxRectsAtlas([tile], { ...policy, ...bounds }, observer), null);
  }
  for (const explicitSize of [null, [16, 16]] as const) {
    const options = { ...policy, explicitSize };
    const packed = packMaxRectsAtlas([tile], options);
    assert.ok(packed);
    assert.deepEqual([packed.width, packed.height], [16, 16]);
    assert.deepEqual(packed.placements.get('tile'), { x: 2, y: 2, width: 12, height: 12 });
    assert.equal(packMaxRectsAtlas([{ ...tile, width: 13 }], options), null);
    assert.throws(
      () => packMaxRectsAtlas([tile, { ...tile, width: 1 }], options, observer),
      /Duplicate atlas slot id "tile"/,
    );
    const pair = ['b', 'a'].map((id) => ({ id, width: 4, height: 4 }));
    const result = packMaxRectsAtlas(pair, options);
    assert.ok(result);
    assert.deepEqual([...result.placements.keys()], ['a', 'b']);
    assert.deepEqual(result, packMaxRectsAtlas(pair.reverse(), options));
  }
}
