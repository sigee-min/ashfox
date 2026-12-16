import assert from 'node:assert/strict';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import { evaluatePattern, preparePattern } from '../../src/compiler/sprite/materialField';

const SIZE = 64;

const toneShares = (dither: boolean): { light: number; dark: number }[] => {
  const pattern = { kind: 'gradient', axis: 'x', dither } as const;
  const prepared = preparePattern(pattern, SIZE, SIZE, false);
  const shares: { light: number; dark: number }[] = [];
  // Fix the gradient position (local lx) and sweep the canvas pixel over one
  // 4x4 Bayer cell so every threshold is sampled once per position.
  for (let lx = 0; lx < SIZE; lx += 1) {
    let light = 0;
    let dark = 0;
    for (let cell = 0; cell < 16; cell += 1) {
      const [x, y] = [cell & 3, cell >> 2];
      const s = evaluatePattern(prepared, x, y, 'm', lx, 0, SIZE, SIZE);
      if (s.toneDelta > 0) light += 1;
      if (s.toneDelta < 0) dark += 1;
    }
    shares.push({ light: light / 16, dark: dark / 16 });
  }
  return shares;
};

const testDitheredGradientIsMonotone = (): void => {
  const shares = toneShares(true);
  for (let x = 1; x < SIZE; x += 1) {
    const prev = shares[x - 1]!;
    const cur = shares[x]!;
    assert.ok(cur.light <= prev.light, `light share must not rise along the axis at x=${x}`);
    assert.ok(cur.dark >= prev.dark, `dark share must not fall along the axis at x=${x}`);
    assert.ok(cur.light === 0 || cur.dark === 0, `light and dark must not mix at x=${x}`);
  }
  assert.equal(shares[0]!.light, 1);
  assert.equal(shares[SIZE - 1]!.dark, 1);
  for (let x = 1; x < SIZE; x += 1) {
    const jump = Math.max(
      Math.abs(shares[x]!.light - shares[x - 1]!.light),
      Math.abs(shares[x]!.dark - shares[x - 1]!.dark),
    );
    assert.ok(jump <= 0.25, `tone density must not jump at a band edge (x=${x}, ${jump})`);
  }
};

const testUnditheredGradientKeepsBands = (): void => {
  const shares = toneShares(false);
  assert.ok(shares.every((s) => s.light === 0 || s.light === 1));
  assert.ok(shares.every((s) => s.dark === 0 || s.dark === 1));
};

const makePatternDoc = (pattern: Record<string, unknown>) => ({
  masks: [],
  materials: [
    { id: 'base', ramp: { mode: 'explicit' as const, colors: ['#4a5058', '#68707a', '#8c96a4'] } },
    { id: 'alt', ramp: { mode: 'explicit' as const, colors: ['#3a5e32', '#557e46', '#7aa466'] } },
  ],
  item: {
    id: 'pattern_seed_check',
    profile: 'tile' as const,
    canvas: [64, 64] as const,
    layers: [
      {
        id: 'surface',
        op: 'fill' as const,
        material: 'base',
        pattern,
        grain: { mode: 'none' as const, amount: 0, seed: 1 },
      },
    ],
  },
});

const assertSeedRejected = (pattern: Record<string, unknown>, label: string): void => {
  const build = compileSpriteDocument(makePatternDoc(pattern), `${label}.ashfox`);
  assert.equal(build.ok, false, `${label} must reject unused seed`);
  if (build.ok) throw new Error(`expected failure for ${label}`);
  assert.equal(build.diagnostics[0]?.code, 'sprite.contract');
  assert.equal(build.diagnostics[0]?.pointer, '/item/layers/0/pattern/seed');
};

const testGradientAndBayerRejectSeed = (): void => {
  assertSeedRejected({ kind: 'gradient', axis: 'x', dither: false, seed: 1 }, 'gradient-smooth');
  assertSeedRejected({ kind: 'gradient', axis: 'y', dither: true, seed: 9 }, 'gradient-dither');
  assertSeedRejected(
    { kind: 'gradient', axis: 'radial', to_material: 'alt', seed: 0 },
    'gradient-default-dither',
  );
  assertSeedRejected(
    { kind: 'dither', mode: 'bayer', density: 0.5, seed: 7, to_material: 'alt' },
    'dither-bayer',
  );
};

const testAcceptedPatternsDeterminismAndReceipts = (): void => {
  const cases: readonly [string, Record<string, unknown>][] = [
    ['gradient-smooth', { kind: 'gradient', axis: 'x', dither: false, to_material: 'alt' }],
    ['gradient-dither', { kind: 'gradient', axis: 'y', dither: true, to_material: 'alt' }],
    ['dither-bayer', { kind: 'dither', mode: 'bayer', density: 0.5, to_material: 'alt' }],
  ];
  for (const [label, pattern] of cases) {
    const first = compileSpriteDocument(makePatternDoc(pattern), `${label}.ashfox`);
    const second = compileSpriteDocument(makePatternDoc(pattern), `${label}.ashfox`);
    assert.equal(first.ok, true, `${label} first compile failed`);
    assert.equal(second.ok, true, `${label} second compile failed`);
    if (!first.ok || !second.ok) throw new Error(`expected success for ${label}`);
    const p1 = first.products[0]!;
    const p2 = second.products[0]!;
    assert.equal(Buffer.compare(p1.raster.rgba.copy(), p2.raster.rgba.copy()), 0);
    assert.deepEqual(p1.receipt, p2.receipt);
  }
};

const testClusterDitherConsumesSeed = (): void => {
  const omitted = compileSpriteDocument(
    makePatternDoc({ kind: 'dither', mode: 'cluster', density: 0.5, to_material: 'alt' }),
    'cluster-default.ashfox',
  );
  const explicitZero = compileSpriteDocument(
    makePatternDoc({ kind: 'dither', mode: 'cluster', density: 0.5, seed: 0, to_material: 'alt' }),
    'cluster-zero.ashfox',
  );
  const seeded = compileSpriteDocument(
    makePatternDoc({ kind: 'dither', mode: 'cluster', density: 0.5, seed: 42, to_material: 'alt' }),
    'cluster-seeded.ashfox',
  );
  assert.equal(omitted.ok, true);
  assert.equal(explicitZero.ok, true);
  assert.equal(seeded.ok, true);
  if (!omitted.ok || !explicitZero.ok || !seeded.ok) throw new Error('expected cluster success');
  const pDefault = omitted.products[0]!;
  const pZero = explicitZero.products[0]!;
  const pSeeded = seeded.products[0]!;
  assert.equal(Buffer.compare(pDefault.raster.rgba.copy(), pZero.raster.rgba.copy()), 0);
  assert.deepEqual(pDefault.receipt, pZero.receipt);
  assert.notEqual(Buffer.compare(pZero.raster.rgba.copy(), pSeeded.raster.rgba.copy()), 0);
  assert.notEqual(pZero.receipt.sourceHash, pSeeded.receipt.sourceHash);
  assert.notEqual(pZero.receipt.productHash, pSeeded.receipt.productHash);
};

testDitheredGradientIsMonotone();
testUnditheredGradientKeepsBands();
testGradientAndBayerRejectSeed();
testAcceptedPatternsDeterminismAndReceipts();
testClusterDitherConsumesSeed();
console.log('dithered gradient tone ramp tests ok');
