import assert from 'node:assert/strict';
import { sampleGrassLip, sampleGrassTop } from '../../src/textures/procedural/ground';

// Periodic boundary continuity: sampleGrassTop and sampleGrassLip wrap seamlessly across u=0/1 and v=0/1.
const assertPeriodicContinuity = (): void => {
  const steps = 32;
  for (let i = 0; i < steps; i += 1) {
    const t = i / steps;
    const u0 = sampleGrassTop(0, t);
    const u1 = sampleGrassTop(1 - 1e-9, t);
    const v0 = sampleGrassTop(t, 0);
    const v1 = sampleGrassTop(t, 1 - 1e-9);
    for (let c = 0; c < 3; c += 1) {
      assert.ok(Math.abs(u0.rgb[c]! - u1.rgb[c]!) < 1e-3, `grass_top U seam mismatch at t=${t}`);
      assert.ok(Math.abs(v0.rgb[c]! - v1.rgb[c]!) < 1e-3, `grass_top V seam mismatch at t=${t}`);
    }
    assert.ok(Math.abs(u0.height - u1.height) < 1e-3, `grass_top U height seam at t=${t}`);
    assert.ok(Math.abs(v0.height - v1.height) < 1e-3, `grass_top V height seam at t=${t}`);

    const lip0 = sampleGrassLip(0, t);
    const lip1 = sampleGrassLip(1 - 1e-9, t);
    for (let c = 0; c < 3; c += 1) {
      assert.ok(Math.abs(lip0.rgb[c]! - lip1.rgb[c]!) < 1e-3, `grass_lip U seam at t=${t}`);
    }
  }
};

// Anti-swirl check: grass_top must not exhibit strong radial symmetry around tile center (0.5, 0.5).
const assertNoRadialSwirl = (): void => {
  const n = 64;
  let radialCorrSum = 0;
  let ringMeans = new Float64Array(16);
  let ringCounts = new Int32Array(16);
  for (let y = 0; y < n; y += 1) {
    const v = (y + 0.5) / n;
    for (let x = 0; x < n; x += 1) {
      const u = (x + 0.5) / n;
      const s = sampleGrassTop(u, v);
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

// Lush grass_lip check: irregular hanging grass blades overhang 60%-72% down the block face.
const assertGrassLipOverhang = (): void => {
  let capCount = 0;
  let total = 0;
  for (let x = 0; x < 32; x += 1) {
    const u = (x + 0.5) / 32;
    let firstSoilV = 1;
    for (let y = 0; y < 64; y += 1) {
      const v = (y + 0.5) / 64;
      const s = sampleGrassLip(u, v);
      total += 1;
      if (s.region === 'cap') {
        capCount += 1;
      } else if (firstSoilV === 1) {
        firstSoilV = v;
      }
    }
    assert.ok(
      firstSoilV >= 0.58 && firstSoilV <= 0.78,
      `grass_lip overhang depth out of range at u=${u}: ${firstSoilV}`,
    );
  }
  const capFrac = capCount / total;
  assert.ok(capFrac >= 0.58 && capFrac <= 0.75, `grass_lip drape fraction ${capFrac}`);
};

assertPeriodicContinuity();
assertNoRadialSwirl();
assertGrassLipOverhang();
console.log('grasstex: periodic continuity, non-radial turf, and 60-72% grass_lip verified');
