import assert from 'node:assert/strict';
import { paintSpriteStages } from '../../src/compiler/sprite/paint';
import {
  evaluatePattern,
  preparePattern,
  type PatternSample,
} from '../../src/compiler/sprite/patterns';
import { buildMaterialRamps } from '../../src/compiler/sprite/ramp';
import type { SpriteDocument, SpritePatternSpec } from '../../src/project/sprite/contract';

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

const testPaintSpriteStagesGeneratesOncePerLayer = (): void => {
  const size = 256;
  const pattern: CrackPattern = { kind: 'crack', count: 32, seed: 113, crack_material: 'mortar' };
  for (const wrap of [false, true]) {
    const doc: SpriteDocument = {
      masks: [],
      materials: [
        { id: 'stone', ramp: { mode: 'explicit', colors: ['#2a2a2a', '#6a6a6a', '#aaaaaa'] } },
        { id: 'mortar', ramp: { mode: 'explicit', colors: ['#101010', '#303030', '#505050'] } },
      ],
      item: {
        id: 'cracked_stone',
        profile: wrap ? 'tile' : 'item',
        canvas: [size, size],
        layers: [{ id: 'cracks', op: 'pattern', material: 'stone', pattern, clip: 'canvas' }],
      },
    };
    const ramps = buildMaterialRamps(doc.materials);
    let painted!: ReturnType<typeof paintSpriteStages>;
    const cosCalls = countMathCos(() => {
      painted = paintSpriteStages(doc, ramps);
    });
    assert.equal(
      cosCalls,
      pattern.count,
      `paintSpriteStages 256x256 (wrap=${wrap}) must generate exactly count segments total`,
    );
    const expectedAlpha = Uint8Array.from({ length: size * size }, (_, i) =>
      evalCrackRef(pattern, i % size, Math.floor(i / size), size, size, wrap, 'stone').active
        ? 255
        : 0,
    );
    assert.ok(expectedAlpha.includes(255), `256x256 overlay (wrap=${wrap}) must contain hits`);
    for (const [stage, raster] of Object.entries({
      final: painted.final.raster,
      ...painted.stages,
    })) {
      const alpha = raster.rgba.copy().filter((_, i) => i % 4 === 3);
      assert.deepEqual(alpha, expectedAlpha, `${stage} crack overlay (wrap=${wrap})`);
    }
  }
};

testCrackParityUnwrappedAndWrapped();
testCrackGenerationOncePerPrepare();
testPaintSpriteStagesGeneratesOncePerLayer();
console.log('crack pattern precomputation tests ok');
