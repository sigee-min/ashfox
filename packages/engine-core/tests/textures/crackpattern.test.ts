import assert from 'node:assert/strict';
import { paintSdfRegion, type Canvas } from '../../src/compiler/sprite/canvas';
import {
  evaluatePattern,
  preparePattern,
  type PatternSample,
} from '../../src/compiler/sprite/patterns';
import { buildRampLut } from '../../src/compiler/sprite/ramp';
import type { RasterizedSdf } from '../../src/compiler/sprite/shapes';
import { DISABLED_GRAIN, type SpritePatternSpec } from '../../src/project/sprite/contract';

type CrackPattern = Extract<SpritePatternSpec, { kind: 'crack' }>;

const hash2dRef = (x: number, y: number, seed: number): number => {
  let v = (Math.imul(x, 0x45d9f3b) ^ Math.imul(y, 0x119de1f3) ^ Math.imul(seed, 0x27d4eb2d)) >>> 0;
  v ^= v >>> 16;
  v = Math.imul(v, 0x45d9f3b) >>> 0;
  v ^= v >>> 13;
  return ((v ^ (v >>> 16)) >>> 0) / 0xffffffff;
};

const wrapDeltaRef = (d: number, size: number, wrap: boolean): number => {
  if (!wrap) return d;
  if (d > size * 0.5) return d - size;
  if (d < -size * 0.5) return d + size;
  return d;
};

const evalCrackRef = (
  p: CrackPattern,
  x: number,
  y: number,
  w: number,
  h: number,
  wrap: boolean,
  baseMaterial: string,
): PatternSample => {
  for (let i = 0; i < p.count; i += 1) {
    const x1 = hash2dRef(i, 1, p.seed) * w;
    const y1 = hash2dRef(i, 2, p.seed) * h;
    const angle = hash2dRef(i, 3, p.seed) * Math.PI * 2;
    const len = (0.18 + hash2dRef(i, 4, p.seed) * 0.16) * Math.min(w, h);
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const rx = wrapDeltaRef(x + 0.5 - x1, w, wrap);
    const ry = wrapDeltaRef(y + 0.5 - y1, h, wrap);
    const along = rx * ux + ry * uy;
    if (along < 0 || along > len) continue;
    const wobble = Math.sin((along / Math.max(1, len)) * Math.PI * 2 + i * 2.1) * 0.9;
    const perp = Math.abs(-rx * uy + ry * ux - wobble);
    if (perp <= 0.75) {
      return {
        active: true,
        material: p.crack_material ?? baseMaterial,
        toneDelta: -0.9,
      };
    }
  }
  return { active: false, material: baseMaterial, toneDelta: 0 };
};

const countMathCos = (fn: () => void): number => {
  const origCos = Math.cos;
  let calls = 0;
  Math.cos = (v: number): number => {
    calls += 1;
    return origCos(v);
  };
  try {
    fn();
  } finally {
    Math.cos = origCos;
  }
  return calls;
};

const assertGridMatchesRef = (
  pattern: CrackPattern,
  w: number,
  h: number,
  wrap: boolean,
  label: string,
): number => {
  const prepared = preparePattern(pattern, w, h, wrap);
  let hits = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const actual = evaluatePattern(prepared, x, y, 'stone', x, y, w, h);
      const expected = evalCrackRef(pattern, x, y, w, h, wrap, 'stone');
      assert.deepEqual(actual, expected, `${label} mismatch at (${x}, ${y})`);
      if (actual.active) hits += 1;
    }
  }
  return hits;
};

const testCrackParityUnwrappedAndWrapped = (): void => {
  const cases: readonly { p: CrackPattern; w: number; h: number; wrap: boolean; label: string }[] =
    [
      {
        p: { kind: 'crack', count: 32, seed: 113, crack_material: 'mortar' },
        w: 64,
        h: 64,
        wrap: false,
        label: 'unwrapped 64x64 count=32',
      },
      {
        p: { kind: 'crack', count: 32, seed: 113, crack_material: 'mortar' },
        w: 64,
        h: 64,
        wrap: true,
        label: 'wrapped 64x64 count=32',
      },
      {
        p: { kind: 'crack', count: 16, seed: 7 },
        w: 48,
        h: 32,
        wrap: false,
        label: 'unwrapped 48x32 default material',
      },
      {
        p: { kind: 'crack', count: 16, seed: 7 },
        w: 48,
        h: 32,
        wrap: true,
        label: 'wrapped 48x32 default material',
      },
      {
        p: { kind: 'crack', count: 32, seed: 42, crack_material: 'mortar' },
        w: 8,
        h: 8,
        wrap: false,
        label: 'unwrapped tiny 8x8',
      },
      {
        p: { kind: 'crack', count: 32, seed: 42, crack_material: 'mortar' },
        w: 4,
        h: 4,
        wrap: true,
        label: 'wrapped tiny 4x4 overlapping copies',
      },
      {
        p: { kind: 'crack', count: 1, seed: 0 },
        w: 16,
        h: 16,
        wrap: false,
        label: 'unwrapped min count=1',
      },
      {
        p: { kind: 'crack', count: 1, seed: 0 },
        w: 16,
        h: 16,
        wrap: true,
        label: 'wrapped min count=1',
      },
    ];
  let totalHits = 0;
  for (const c of cases) {
    totalHits += assertGridMatchesRef(c.p, c.w, c.h, c.wrap, c.label);
  }
  assert.ok(totalHits > 0, 'crack fixtures must produce active crack pixels');
};

const testCrackGenerationOncePerPrepare = (): void => {
  const size = 256;
  const pattern: CrackPattern = { kind: 'crack', count: 32, seed: 113, crack_material: 'mortar' };
  for (const wrap of [false, true]) {
    let prepared!: ReturnType<typeof preparePattern>;
    const prepCosCalls = countMathCos(() => {
      prepared = preparePattern(pattern, size, size, wrap);
    });
    assert.equal(
      prepCosCalls,
      pattern.count,
      `preparePattern(wrap=${wrap}) must generate exactly count segments`,
    );
    let hits = 0;
    const evalCosCalls = countMathCos(() => {
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          if (evaluatePattern(prepared, x, y, 'stone', x, y, size, size).active) hits += 1;
        }
      }
    });
    assert.equal(evalCosCalls, 0, `evaluatePattern(wrap=${wrap}) must not regenerate segments`);
    assert.ok(hits > 0, `256x256 crack grid (wrap=${wrap}) must contain hits`);
  }
};

const makeFullCanvasAndRegion = (
  size: number,
  wrap: boolean,
): { readonly canvas: Canvas; readonly region: RasterizedSdf } => {
  const total = size * size;
  const stoneLut = buildRampLut(['#2a2a2a', '#4a4a4a', '#6a6a6a', '#8a8a8a', '#aaaaaa']);
  const mortarLut = buildRampLut(['#101010', '#202020', '#303030', '#404040', '#505050']);
  const ramps = new Map([
    ['stone', stoneLut],
    ['mortar', mortarLut],
  ]);
  const canvas: Canvas = {
    width: size,
    height: size,
    stage: 'final',
    pixelCtx: {
      width: size,
      height: size,
      wrap,
      shadeOnly: false,
      silhouetteRgb: null,
      ramps,
    },
    rgba: new Float32Array(total * 4),
    evidence: null,
    baseTones: new Float64Array(total).fill(2),
    telemetry: null,
  };
  const coverage = new Float32Array(total).fill(1);
  const region: RasterizedSdf = {
    width: size,
    height: size,
    sdf: new Float32Array(total).fill(-4),
    coverage,
    gradX: new Float32Array(total),
    gradY: new Float32Array(total),
    spineT: null,
    spinePerp: null,
    bounds: [0, 0, size, size],
  };
  return { canvas, region };
};

const testPaintSdfRegionGeneratesOncePerLayer = (): void => {
  const size = 256;
  const pattern: CrackPattern = { kind: 'crack', count: 32, seed: 113, crack_material: 'mortar' };
  for (const wrap of [false, true]) {
    const { canvas, region } = makeFullCanvasAndRegion(size, wrap);
    const cosCalls = countMathCos(() => {
      paintSdfRegion(
        canvas,
        region,
        'stone',
        { form: 'flat' },
        DISABLED_GRAIN,
        pattern,
        null,
        true,
      );
    });
    assert.equal(
      cosCalls,
      pattern.count,
      `paintSdfRegion 256x256 (wrap=${wrap}) must generate crack segments O(count) once per layer`,
    );
    let paintedPixels = 0;
    for (let i = 3; i < canvas.rgba.length; i += 4) {
      if (canvas.rgba[i]! > 0) paintedPixels += 1;
    }
    assert.ok(paintedPixels > 0, `paintSdfRegion (wrap=${wrap}) must paint crack overlay pixels`);
  }
};

testCrackParityUnwrappedAndWrapped();
testCrackGenerationOncePerPrepare();
testPaintSdfRegionGeneratesOncePerLayer();
console.log('crack pattern precomputation tests ok');
