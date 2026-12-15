import assert from 'node:assert/strict';
import { compileSpriteDocument, parseSpriteSource } from '../../src/index';
import { evalShapeSdf } from '../../src/textures/shape/sdf';
import { shapeBounds } from '../../src/compiler/sprite/shapeBounds';
import {
  createSdfScratchBuffers,
  rasterizeFullCanvasSdf,
  rasterizeSdfLayer,
  type RasterizedSdf,
} from '../../src/compiler/sprite/shapes';
import type { ShapeSpec } from '../../src/textures/shape/contract';

// Deterministic allocation budget for a 256x256, 96-layer sprite compile (#334).
//
// Covered: every full-canvas floating-point or index working buffer, i.e. each Float32Array,
// Float64Array, or Int32Array of at least 256 KiB. That is the shared SDF scratch fields (distance,
// coverage, gradients, blade spine), SDF fields retained for `clip_to` consumers, the four stage
// RGBA accumulators, raster-only base tones, outline distance/nearest fields, and the transparent-RGB bleed queue.
// Not covered: 8-bit output rasters and PNG bytes, the final stage's evidence objects, and
// allocations smaller than one full-canvas field.

const readRawSprite = (source: string, file: string) => {
  const parsed = parseSpriteSource(source, file);
  assert.equal(parsed.kind, 'sprite');
  return {
    masks: parsed.masks,
    materials: parsed.materials,
    item: parsed.item!,
  };
};

const buildScaleSpriteSource = (withClipChains: boolean): string => {
  const lines = [
    'ashfox 1',
    'sprite scale96 {',
    '  export resource steel : material { ramp { mode = auto; base = #7b93a8; preset = metal; } }',
    '  export resource gold : material { ramp { mode = auto; base = #d8a642; preset = warm; } }',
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

const MIB = 1024 * 1024;
const FIELD_CELLS = 256 * 256;
const FIELD_BYTES = FIELD_CELLS * 4;

/**
 * Tracks working buffers and Float32Array element clears without relying on garbage collection.
 * A buffer counts as live from allocation until deleted from the map that retains it.
 */
const measureWorkingBuffers = (raw: unknown, file: string) => {
  const live = new Set<unknown>();
  const allocations: number[] = [];
  let liveBytes = 0;
  let peakLiveBytes = 0;
  let clearedElements = 0;
  const trackAllocations = <T extends object>(native: T): T =>
    new Proxy(native, {
      construct(target, args) {
        const buffer = Reflect.construct(target as new () => ArrayBufferView, args);
        if (buffer.byteLength >= FIELD_BYTES) {
          allocations.push(buffer.byteLength);
          live.add(buffer);
          liveBytes += buffer.byteLength;
          peakLiveBytes = Math.max(peakLiveBytes, liveBytes);
        }
        return buffer;
      },
    });
  const { Float32Array: nativeF32, Float64Array: nativeF64, Int32Array: nativeI32 } = globalThis;
  const nativeDelete = Map.prototype.delete;
  const nativeFill = Float32Array.prototype.fill;
  globalThis.Float32Array = trackAllocations(nativeF32);
  globalThis.Float64Array = trackAllocations(nativeF64);
  globalThis.Int32Array = trackAllocations(nativeI32);
  Float32Array.prototype.fill = function (
    this: Float32Array,
    value: number,
    start?: number,
    end?: number,
  ): Float32Array {
    const s = start === undefined ? 0 : Math.max(0, start < 0 ? this.length + start : start);
    const e =
      end === undefined ? this.length : Math.min(this.length, end < 0 ? this.length + end : end);
    if (e > s) clearedElements += e - s;
    return nativeFill.call(this, value, start, end);
  };
  Map.prototype.delete = function (this: Map<unknown, unknown>, key: unknown): boolean {
    const value = this.get(key);
    if (live.delete(value)) liveBytes -= (value as ArrayBufferView).byteLength;
    return nativeDelete.call(this, key);
  };
  let productHash = '';
  let pngHash = '';
  try {
    const result = compileSpriteDocument(raw, file);
    assert.equal(result.ok, true);
    if (result.ok) {
      productHash = result.products[0]!.receipt.productHash;
      pngHash = result.products[0]!.receipt.pngHash;
    }
  } finally {
    globalThis.Float32Array = nativeF32;
    globalThis.Float64Array = nativeF64;
    globalThis.Int32Array = nativeI32;
    Float32Array.prototype.fill = nativeFill;
    Map.prototype.delete = nativeDelete;
  }
  return {
    count: allocations.length,
    cumulativeBytes: allocations.reduce((sum, bytes) => sum + bytes, 0),
    maxSingleBytes: Math.max(...allocations),
    peakLiveBytes,
    clearedElements,
    productHash,
    pngHash,
  };
};

const measureScale = (withClipChains: boolean, file: string) =>
  measureWorkingBuffers(readRawSprite(buildScaleSpriteSource(withClipChains), file), file);

// 4 scratch SDF fields (4 * 256 KiB) + 4 stage RGBA buffers (4 * 1 MiB) = 5 MiB while painting, then
// one 256 KiB bleed queue. Before #334 painting alone allocated >= 388 MiB cumulatively.
// Before #1217, resetting scratch buffers cleared 96 * 4 * 65536 = 25,165,824 elements.
const unclipped = measureScale(false, 'scale-unclipped.ashfox');
assert.deepEqual(
  {
    count: unclipped.count,
    cumulativeBytes: unclipped.cumulativeBytes,
    maxSingleBytes: unclipped.maxSingleBytes,
    peakLiveBytes: unclipped.peakLiveBytes,
  },
  {
    count: 9,
    cumulativeBytes: 5 * MIB + FIELD_BYTES,
    maxSingleBytes: MIB,
    peakLiveBytes: 5 * MIB + FIELD_BYTES,
  },
);
assert.equal(
  unclipped.productHash,
  'sha256:721ce2873963fa2f8bb10afd15838468574ca550f3a19fdcd182f025607db3e8',
);
assert.equal(
  unclipped.pngHash,
  'sha256:aa0885f6d2776c840cd4096e2723ab7551af3ebf5fb3e5bdf67e304ffe727056',
);
assert.ok(
  unclipped.clearedElements < 4 * FIELD_CELLS,
  `unclipped scratch clear work should scale with dirty bounds, got ${unclipped.clearedElements}`,
);

// The 24 clip parents each allocate one retained SDF field, adding 6 MiB cumulatively. Each parent's
// last consumer precedes the next parent, so at most one retained field is live, and none remain
// when the bleed queue is allocated: the peak matches the unclipped compile.
const clipped = measureScale(true, 'scale-clipped.ashfox');
assert.deepEqual(
  {
    count: clipped.count,
    cumulativeBytes: clipped.cumulativeBytes,
    maxSingleBytes: clipped.maxSingleBytes,
    peakLiveBytes: clipped.peakLiveBytes,
  },
  {
    count: 33,
    cumulativeBytes: 11 * MIB + FIELD_BYTES,
    maxSingleBytes: MIB,
    peakLiveBytes: 5 * MIB + FIELD_BYTES,
  },
);
assert.equal(
  clipped.productHash,
  'sha256:317c4dd008b62d118832f1aa676c51ee640dc5b0c5f3d7cca5ea321c43ea7605',
);
assert.equal(
  clipped.pngHash,
  'sha256:f8a52230d334f3049768cafeebfa424a896d8e6ece38e7eda8f81f5051026b33',
);
const retainedClipFieldClears = 24 * FIELD_CELLS;
const clippedScratchClears = clipped.clearedElements - retainedClipFieldClears;
assert.ok(
  clippedScratchClears < 2 * FIELD_CELLS,
  `clipped scratch resets should stay bounded to dirty windows, got ${clippedScratchClears}`,
);

const assertFloat32Equal = (
  actual: Float32Array | null,
  expected: Float32Array | null,
  label: string,
): void => {
  if (actual === null || expected === null) {
    assert.equal(actual, expected, label);
    return;
  }
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < actual.length; i += 1) {
    if (actual[i] !== expected[i]) {
      assert.fail(`${label}: mismatch at index ${i} (${actual[i]} !== ${expected[i]})`);
    }
  }
};

const assertRasterizedMatch = (
  actual: RasterizedSdf,
  expected: RasterizedSdf,
  label: string,
): void => {
  assert.deepEqual(actual.bounds, expected.bounds, `${label}: bounds`);
  assertFloat32Equal(actual.sdf, expected.sdf, `${label}: sdf`);
  assertFloat32Equal(actual.coverage, expected.coverage, `${label}: coverage`);
  assertFloat32Equal(actual.gradX, expected.gradX, `${label}: gradX`);
  assertFloat32Equal(actual.gradY, expected.gradY, `${label}: gradY`);
  assertFloat32Equal(actual.spineT, expected.spineT, `${label}: spineT`);
  assertFloat32Equal(actual.spinePerp, expected.spinePerp, `${label}: spinePerp`);
};

// Verify zero stale data leakage across every scratch state transition on a shared 64x64 scratch:
// disjoint shapes, spine reuse across non-spine layers, retained clip fields, empty-hit layers,
// full-canvas fills/patterns, clamped/empty bounds, dimension checks, and mid-layer exceptions.
const W = 64;
const H = 64;
const sharedScratch = createSdfScratchBuffers(W, H);

const evalAndVerifyShape = (
  label: string,
  shape: ShapeSpec,
  clipField: Float32Array | null,
  trackSpine: boolean,
  retainSdf: boolean,
): RasterizedSdf => {
  const bounds = shapeBounds(shape, W, H, 'none');
  const evalFn = (px: number, py: number) => evalShapeSdf(shape, px, py, W, H, 'none');
  const actual = rasterizeSdfLayer(
    evalFn,
    W,
    H,
    bounds,
    clipField,
    0,
    0,
    trackSpine,
    sharedScratch,
    retainSdf,
  );
  const reference = rasterizeSdfLayer(
    evalFn,
    W,
    H,
    bounds,
    clipField,
    0,
    0,
    trackSpine,
    undefined,
    retainSdf,
  );
  assertRasterizedMatch(actual, reference, label);
  return actual;
};

const ellipseTopLeft: ShapeSpec = { kind: 'ellipse', cx: 12, cy: 12, rx: 6, ry: 6 };
const bladeBottomRight: ShapeSpec = {
  kind: 'blade',
  x1: 42,
  y1: 44,
  x2: 58,
  y2: 58,
  base_width: 6,
  tip_width: 2,
  belly: 1,
  curve: 0,
};
const ellipseRetained: ShapeSpec = { kind: 'ellipse', cx: 18, cy: 18, rx: 7, ry: 7 };
const clippedOutside: ShapeSpec = { kind: 'ellipse', cx: 52, cy: 12, rx: 5, ry: 5 };
const bladeTopRight: ShapeSpec = {
  kind: 'blade',
  x1: 38,
  y1: 8,
  x2: 56,
  y2: 22,
  base_width: 5,
  tip_width: 1,
  belly: 1,
  curve: 0,
};
const ellipseCenter: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 8, ry: 8 };

evalAndVerifyShape('step1-ellipse', ellipseTopLeft, null, false, false);
evalAndVerifyShape('step2-blade-spine', bladeBottomRight, null, true, false);
const retainedParent = evalAndVerifyShape('step3-retained', ellipseRetained, null, false, true);
const emptyClipped = evalAndVerifyShape(
  'step4-clipped-empty',
  clippedOutside,
  retainedParent.sdf,
  false,
  false,
);
assert.deepEqual(emptyClipped.bounds, [0, 0, 0, 0]);
evalAndVerifyShape('step5-second-blade', bladeTopRight, null, true, false);

// Full-canvas unclipped fill followed immediately by a small ellipse must not leak coverage=1
// or negative SDF into the ellipse's bounding-box corners or elsewhere on the canvas.
const fullFill = rasterizeFullCanvasSdf(W, H, null, 0, sharedScratch, false);
assert.deepEqual(fullFill.bounds, [0, 0, W, H]);
assert.equal(fullFill.coverage[0], 1);
assert.equal(fullFill.gradX[0], 0);
evalAndVerifyShape('step7-after-full-fill', ellipseCenter, null, false, false);

// Full-canvas clipped pattern with retained SDF must preserve dirty tracking for subsequent layers.
const clippedPattern = rasterizeFullCanvasSdf(W, H, retainedParent.sdf, 0, sharedScratch, true);
assert.equal(clippedPattern.coverage[18 * W + 18]! > 0.9, true);
assert.equal(clippedPattern.coverage[60 * W + 60], 0);
evalAndVerifyShape('step8-after-clipped-pattern', ellipseTopLeft, null, false, false);

// Mid-layer exception must leave dirty windows conservatively marked so the next layer cleans them.
let calls = 0;
assert.throws(() => {
  rasterizeSdfLayer(
    (px, py) => {
      calls += 1;
      if (calls > 25) throw new Error('simulated eval failure');
      return evalShapeSdf(ellipseTopLeft, px, py, W, H, 'none');
    },
    W,
    H,
    [4, 4, 24, 24],
    null,
    0,
    0,
    true,
    sharedScratch,
    false,
  );
}, /simulated eval failure/u);
evalAndVerifyShape('step9-after-exception-spine', bladeTopRight, null, true, false);

// Empty and out-of-range bounds clamp cleanly without leaking or crashing.
const emptyBoundsRes = rasterizeSdfLayer(
  (px, py) => evalShapeSdf(ellipseCenter, px, py, W, H, 'none'),
  W,
  H,
  [24, 24, 12, 12],
  null,
  0,
  0,
  false,
  sharedScratch,
  false,
);
assert.deepEqual(emptyBoundsRes.bounds, [0, 0, 0, 0]);
assert.equal(emptyBoundsRes.sdf[32 * W + 32], 1e4);
assert.equal(emptyBoundsRes.coverage[32 * W + 32], 0);

const clampedOutOfRange = rasterizeSdfLayer(
  (px, py) => evalShapeSdf(ellipseTopLeft, px, py, W, H, 'none'),
  W,
  H,
  [-6, -6, 22, 22],
  null,
  0,
  0,
  false,
  sharedScratch,
  false,
);
const clampedRef = rasterizeSdfLayer(
  (px, py) => evalShapeSdf(ellipseTopLeft, px, py, W, H, 'none'),
  W,
  H,
  [0, 0, 22, 22],
  null,
  0,
  0,
  false,
  undefined,
  false,
);
assertRasterizedMatch(clampedOutOfRange, clampedRef, 'step10-clamped-bounds');

// Mismatched scratch dimensions fail closed with RangeError.
const wrongScratch = createSdfScratchBuffers(32, 32);
assert.throws(
  () =>
    rasterizeSdfLayer(
      (px, py) => evalShapeSdf(ellipseCenter, px, py, W, H, 'none'),
      W,
      H,
      [0, 0, 16, 16],
      null,
      0,
      0,
      false,
      wrongScratch,
      false,
    ),
  RangeError,
);
assert.throws(() => rasterizeFullCanvasSdf(W, H, null, 0, wrongScratch, false), RangeError);

// End-to-end mixed sprite with fill -> blade -> clipped ellipse -> clipped pattern -> erase -> ellipse.
const mixedSpriteSrc = `ashfox 1
sprite mixed {
  export resource stone : material { ramp { mode = auto; base = #5a636e; preset = stone; } }
  export resource steel : material { ramp { mode = auto; base = #7b93a8; preset = metal; } }
  export resource gold : material { ramp { mode = auto; base = #d8a642; preset = warm; } }
  profile = tile;
  canvas = (64px, 64px);
  fill bg {
    material = stone;
    pattern solid {}
  }
  blade edge {
    from = (10px, 50px); to = (50px, 10px); base_width = 10px; tip_width = 2px; belly = 1px;
    material = steel;
    shade {
      form = bevel; model = blade; light = top_left; contrast = 2; specular = 1;
      axis = [(10px, 50px), (50px, 10px)];
    }
  }
  ellipse boss {
    cx = 20px; cy = 20px; rx = 10px; ry = 10px;
    material = gold;
    shade { form = round; model = metal; light = top_left; contrast = 2; }
  }
  pattern sheen {
    material = steel;
    pattern stripe { axis = x; period = 4px; width = 2px; offset = 0px; }
    clip_to = boss;
    alpha = 0.5;
  }
  erase notch {
    ellipse { cx = 48px; cy = 48px; rx = 6px; ry = 6px; }
  }
  ellipse rivet {
    cx = 48px; cy = 16px; rx = 5px; ry = 5px;
    material = gold;
    shade { form = round; model = gold; light = top_left; contrast = 2; }
  }
}`;
const mixedBuilt = compileSpriteDocument(
  readRawSprite(mixedSpriteSrc, 'mixed.ashfox'),
  'mixed.ashfox',
);
assert.equal(mixedBuilt.ok, true);
if (mixedBuilt.ok) {
  const prod = mixedBuilt.products[0]!;
  // Corner of rivet's bounding box (43, 11) is outside radius 5 around (48, 16), so it must remain
  // owned by `bg` and not leak `coverage = 1` from the earlier `fill bg` layer.
  assert.equal(prod.evidence[11 * 64 + 43]?.layer, 'bg');
  assert.equal(prod.evidence[16 * 64 + 48]?.layer, 'rivet');
  // Erased notch center must be transparent.
  assert.equal(prod.raster.rgba.copy()[(48 * 64 + 48) * 4 + 3], 0);
}

console.log(
  `sprite budget ok | 256x256x96 peak unclipped=${unclipped.peakLiveBytes / MIB}MiB clipped=${clipped.peakLiveBytes / MIB}MiB clears=${unclipped.clearedElements}/${clipped.clearedElements}`,
);
