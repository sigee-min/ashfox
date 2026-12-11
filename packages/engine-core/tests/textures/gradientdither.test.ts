import assert from 'node:assert/strict';
import { evaluatePattern, preparePattern } from '../../src/compiler/sprite/patterns';

const SIZE = 64;

const toneShares = (dither: boolean): { light: number; dark: number }[] => {
  const pattern = { kind: 'gradient', axis: 'x', dither, seed: 1 } as const;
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

testDitheredGradientIsMonotone();
testUnditheredGradientKeepsBands();
console.log('dithered gradient tone ramp tests ok');
