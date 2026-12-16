import assert from 'node:assert/strict';

import { surfaceSampler } from '../../src/textures/surface/surfaceField';
import { testRecord } from '../support/atlas';
const sampler = (id: string) => {
  const rec = testRecord(id).recipe;
  assert.equal(rec.schema, 'surface_texture');
  return surfaceSampler(rec.value);
};
// Periodic boundary continuity: natural ground samplers wrap seamlessly across u=0/1 and v=0/1.
const assertPeriodicContinuity = (): void => {
  const samplers = [
    ['grass_top', sampler('grass_top')],
    ['dirt', sampler('dirt')],
    ['dirt_path', sampler('dirt_path')],
    ['beach_sand', sampler('beach_sand')],
    ['terracotta', sampler('terracotta')],
    ['snow_top', sampler('snow_top')],
  ] as const;
  const steps = 32;
  for (const [name, sample] of samplers) {
    for (let i = 0; i < steps; i += 1) {
      const t = i / steps;
      const u0 = sample(0, t);
      const u1 = sample(1 - 1e-9, t);
      const v0 = sample(t, 0);
      const v1 = sample(t, 1 - 1e-9);
      for (let c = 0; c < 3; c += 1) {
        assert.ok(Math.abs(u0.rgb[c]! - u1.rgb[c]!) < 1e-3, `${name} U seam mismatch at t=${t}`);
        assert.ok(Math.abs(v0.rgb[c]! - v1.rgb[c]!) < 1e-3, `${name} V seam mismatch at t=${t}`);
      }
      assert.ok(Math.abs(u0.height - u1.height) < 1e-3, `${name} U height seam at t=${t}`);
      assert.ok(Math.abs(v0.height - v1.height) < 1e-3, `${name} V height seam at t=${t}`);
    }
  }
};

// Anti-swirl check: grass_top must not exhibit strong radial symmetry around tile center (0.5, 0.5).
const assertNoRadialSwirl = (): void => {
  const grass = sampler('grass_top');
  const n = 64;
  let radialCorrSum = 0;
  let ringMeans = new Float64Array(16);
  let ringCounts = new Int32Array(16);
  for (let y = 0; y < n; y += 1) {
    const v = (y + 0.5) / n;
    for (let x = 0; x < n; x += 1) {
      const u = (x + 0.5) / n;
      const s = grass(u, v);
      const lum = 0.2126 * s.rgb[0] + 0.7152 * s.rgb[1] + 0.0722 * s.rgb[2];
      const r = Math.hypot(u - 0.5, v - 0.5);
      const bin = Math.min(15, Math.floor(r * 22));
      ringMeans[bin] = ringMeans[bin]! + lum;
      ringCounts[bin] = ringCounts[bin]! + 1;
      radialCorrSum += lum;
    }
  }
  const globalMean = radialCorrSum / (n * n);
  let maxRingDev = 0;
  for (let b = 0; b < 16; b += 1) {
    if (ringCounts[b]! < 16) continue;
    const dev = Math.abs(ringMeans[b]! / ringCounts[b]! - globalMean);
    maxRingDev = Math.max(maxRingDev, dev);
  }
  assert.ok(
    maxRingDev < 0.015,
    `grass_top exhibits radial ring bias (maxRingDev=${maxRingDev.toFixed(4)})`,
  );
};

// Isotropic ground check: natural ground tiles must not have horizontal/vertical/diagonal zebra stripes.
const assertIsotropicGround = (): void => {
  const n = 64;
  for (const [name, sample] of [
    ['beach_sand', sampler('beach_sand')],
    ['terracotta', sampler('terracotta')],
    ['dirt', sampler('dirt')],
    ['dirt_path', sampler('dirt_path')],
    ['snow_top', sampler('snow_top')],
  ] as const) {
    const rowMeans = new Float64Array(n);
    const colMeans = new Float64Array(n);
    const diagMeans = new Float64Array(n);
    let total = 0;
    for (let y = 0; y < n; y += 1) {
      const v = (y + 0.5) / n;
      for (let x = 0; x < n; x += 1) {
        const u = (x + 0.5) / n;
        const lum =
          0.2126 * sample(u, v).rgb[0] +
          0.7152 * sample(u, v).rgb[1] +
          0.0722 * sample(u, v).rgb[2];
        rowMeans[y] = rowMeans[y]! + lum / n;
        colMeans[x] = colMeans[x]! + lum / n;
        const d = (x + y) % n;
        diagMeans[d] = diagMeans[d]! + lum / n;
        total += lum;
      }
    }
    const mean = total / (n * n);
    const maxRowDev = Math.max(...Array.from(rowMeans, (m) => Math.abs(m - mean)));
    const maxColDev = Math.max(...Array.from(colMeans, (m) => Math.abs(m - mean)));
    const maxDiagDev = Math.max(...Array.from(diagMeans, (m) => Math.abs(m - mean)));
    assert.ok(maxRowDev < 0.04, `${name} horizontal stripe bias ${maxRowDev.toFixed(4)}`);
    assert.ok(maxColDev < 0.04, `${name} vertical stripe bias ${maxColDev.toFixed(4)}`);
    assert.ok(maxDiagDev < 0.04, `${name} diagonal stripe bias ${maxDiagDev.toFixed(4)}`);
  }
};

assertPeriodicContinuity();
assertNoRadialSwirl();
assertIsotropicGround();
console.log('grasstex: periodic continuity, non-radial turf, and isotropic ground verified');
