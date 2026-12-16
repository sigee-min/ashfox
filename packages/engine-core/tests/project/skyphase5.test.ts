import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

type Vec3 = readonly [number, number, number];
type Vec4 = readonly [number, number, number, number];

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const sat = (x: number): number => clamp(x, 0, 1);
const mix = (a: number, b: number, t: number): number => a * (1 - t) + b * t;
const mix3 = (a: Vec3, b: Vec3, t: number): Vec3 => [
  mix(a[0], b[0], t),
  mix(a[1], b[1], t),
  mix(a[2], b[2], t),
];
const mul3 = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const smoothstep = (e0: number, e1: number, x: number): number => {
  const k = sat((x - e0) / (e1 - e0));
  return k * k * (3 - 2 * k);
};
const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const lum = (c: Vec3): number => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
const norm3 = (v: Vec3): Vec3 => mul3(v, 1 / (Math.hypot(v[0], v[1], v[2]) || 1));
const srgbToLin = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
const hexToLin = (hex: string): Vec3 => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [
    srgbToLin(((n >> 16) & 255) / 255),
    srgbToLin(((n >> 8) & 255) / 255),
    srgbToLin((n & 255) / 255),
  ];
};
const sunDirDeg = (elDeg: number, azDeg = 210): Vec3 => {
  const el = (elDeg * Math.PI) / 180;
  const az = (azDeg * Math.PI) / 180;
  return [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)];
};

// CPU reference port of noise.core.glsl (ashfoxValueNoise) + sky.core.glsl (ashfoxCloudFbm3).
const fract = (x: number): number => x - Math.floor(x);
const hash21 = (px: number, py: number): number => {
  const x = fract(px * 0.1031);
  const y = fract(py * 0.1031);
  const d = x * (y + 33.33) + y * (x + 33.33) + x * (x + 33.33);
  return fract((x + y + 2 * d) * (x + d));
};
const valueNoise = (px: number, py: number): number => {
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  return mix(
    mix(hash21(ix, iy), hash21(ix + 1, iy), ux),
    mix(hash21(ix, iy + 1), hash21(ix + 1, iy + 1), ux),
    uy,
  );
};
const cloudFbm3 = (px: number, py: number): number => {
  const qx = (0.8 * px - 0.6 * py) * 2.04 + 13.7;
  const qy = (0.6 * px + 0.8 * py) * 2.04 + 7.3;
  return (
    0.55 * valueNoise(px, py) +
    0.3 * valueNoise(qx, qy) +
    0.15 * valueNoise((0.8 * qx - 0.6 * qy) * 2.03 + 5.1, (0.6 * qx + 0.8 * qy) * 2.03 + 19.4)
  );
};

// CPU reference port of sky.core.glsl.
const BETA_R: Vec3 = [0.005802, 0.013558, 0.0331];
const BETA_O: Vec3 = [0.00065, 0.001881, 0.000085];
const hgPhase = (cosT: number, g: number): number =>
  (1 - g * g) / (4 * 3.1415926 * Math.pow(Math.max(1 + g * g - 2 * g * cosT, 0.001), 1.5));
const atmoRayDist = (r: number, mu: number, targetR: number): number =>
  Math.max(-r * mu + Math.sqrt(Math.max(r * r * (mu * mu - 1) + targetR * targetR, 0)), 0);

const sunOpticalDepth = (r: number, muSun: number): Vec3 => {
  const tSun = atmoRayDist(r, muSun, 6420);
  let ox = 0;
  let oy = 0;
  let oz = 0;
  for (let j = 0; j < 3; j += 1) {
    const u = (j + 0.5) / 3;
    const t = tSun * u * u;
    const ds = tSun * ((2 * u) / 3);
    const alt = Math.max(
      Math.sqrt(Math.max(r * r + 2 * r * t * muSun + t * t, 6360 * 6360)) - 6360,
      0,
    );
    ox += Math.exp(-alt / 8) * ds;
    oy += Math.exp(-alt / 1.2) * ds;
    oz += Math.max(0, 1 - Math.abs(alt - 25) / 15) * ds;
  }
  return [ox, oy, oz];
};

const evalPhysicalSky = (
  dir: Vec3,
  sunDir: Vec3,
  sunColor: Vec3,
  zenithTint: Vec3,
  horizonTint: Vec3,
  mieHalo: number,
  alpenglow: number,
): Vec3 => {
  const mu = clamp(dir[1], 0.001, 1);
  const r0 = 6360.2;
  const tMax = atmoRayDist(r0, mu, 6420);
  const cosT = clamp(dot3(dir, sunDir), -1, 1);
  const phaseR = 0.0596831 * (1 + cosT * cosT);
  const phaseM = hgPhase(cosT, 0.76);
  const mieScale = 0.65 + clamp(mieHalo, 0, 2) * 1.45;
  const betaMScat = 0.003996 * mieScale;
  const betaMExt = 0.0044 * mieScale;
  const sumR = [0, 0, 0];
  const sumM = [0, 0, 0];
  const odView = [0, 0, 0];
  const muSun = clamp(sunDir[1], -1, 1);
  for (let i = 0; i < 8; i += 1) {
    const t0 = tMax * (i / 8) * (i / 8);
    const t1 = tMax * ((i + 1) / 8) * ((i + 1) / 8);
    const tMid = 0.5 * (t0 + t1);
    const ds = t1 - t0;
    const r = Math.sqrt(Math.max(r0 * r0 + 2 * r0 * tMid * mu + tMid * tMid, 6360 * 6360));
    const alt = Math.max(r - 6360, 0);
    const dR = Math.exp(-alt / 8) * ds;
    const dM = Math.exp(-alt / 1.2) * ds;
    odView[0] += dR;
    odView[1] += dM;
    odView[2] += Math.max(0, 1 - Math.abs(alt - 25) / 15) * ds;
    const muHoriz = -Math.sqrt(Math.max(1 - (6360 / r) * (6360 / r), 0));
    const sunVis = smoothstep(muHoriz - 0.06, muHoriz + 0.03, muSun);
    const odSun = sunOpticalDepth(r, Math.max(muSun, -0.25));
    for (let c = 0; c < 3; c += 1) {
      const tau =
        BETA_R[c]! * (odView[0]! + odSun[0]!) +
        betaMExt * (odView[1]! + odSun[1]!) +
        BETA_O[c]! * (odView[2]! + odSun[2]!);
      const tr = Math.exp(-Math.min(tau, 40)) * sunVis;
      sumR[c]! += tr * dR;
      sumM[c]! += tr * dM;
    }
  }
  const sunLift = smoothstep(-0.18, 0.06, sunDir[1]);
  const lowH = Math.exp(-mu * 5.5) * smoothstep(-0.08, 0.04, sunDir[1]) * clamp(alpenglow, 0, 1.5);
  const alpen: Vec3 = [0.24, 0.11, 0.03];
  const nightBase = mix3([0.052, 0.068, 0.11], [0.024, 0.036, 0.068], 1 - Math.exp(-mu * 3.5));
  const nightGrad = mix3(horizonTint, zenithTint, 1 - Math.exp(-mu * 4));
  return [0, 1, 2].map((c) => {
    const sc =
      (sumR[c]! * BETA_R[c]! * phaseR + sumM[c]! * betaMScat * phaseM) *
        18 *
        sunColor[c]! *
        sunLift +
      sunColor[c]! * alpen[c]! * lowH * (0.4 + 0.6 * Math.max(cosT, 0));
    return Math.max(sc + nightBase[c]! + nightGrad[c]! * 0.18, 0);
  }) as unknown as Vec3;
};

const evalCloudLayers = (
  layers: number,
  dir: Vec3,
  sunDir: Vec3,
  sunColor: Vec3,
  skyH: Vec3,
  skyZ: Vec3,
  cov: number,
  alt: number,
  time: number,
  noise = cloudFbm3,
): Vec4 => {
  if (dir[1] <= 0.01 || cov <= 0.001 || layers <= 0) return [0, 0, 0, 0];
  const altScale = clamp(alt, 60, 1200) / 220;
  const cloudDay = smoothstep(0.04, 0.42, sat(lum(skyH) * 2.5));
  const sdRaw = clamp(dot3(dir, sunDir), -1, 1);
  const fwd = Math.pow(Math.max(sdRaw, 0), 4) * 0.32 + hgPhase(sdRaw, 0.62) * 0.1;
  const cloudTop = mix3(
    mix3(mul3(skyH, 1.35), mul3(skyZ, 1.65), 0.45),
    mul3(mix3([1, 0.99, 0.97], mul3(sunColor, 1.06), 0.26), 1 + fwd),
    cloudDay,
  );
  const cloudShade = mix3(
    mul3(skyZ, 0.92),
    mul3(mix3([0.42, 0.52, 0.68], skyZ, 0.46), 0.82),
    cloudDay,
  );
  let accCol: Vec3 = [0, 0, 0];
  let accA = 0;
  if (layers >= 3) {
    const n2 = noise(
      (dir[0] / (dir[1] + 0.1)) * (1.45 / (altScale * 2.8)) + time * 0.024 - 5.3,
      (dir[2] / (dir[1] + 0.1)) * (0.55 / (altScale * 2.8)) + time * 0.007 + 4.1,
    );
    accA = smoothstep(0.72 - cov * 0.3, 0.9 - cov * 0.3, n2) * 0.38;
    accCol = mul3(mix3(mul3(cloudTop, 1.02), mul3(skyH, 1.05), 0.25), accA);
  }
  if (layers >= 2) {
    const s1 = 0.72 / (altScale * 1.65);
    const n1 = noise(
      (dir[0] / (dir[1] + 0.13)) * s1 + time * 0.015 + 3.7,
      (dir[2] / (dir[1] + 0.13)) * s1 + time * 0.0055 - 2.1,
    );
    const a1 = smoothstep(0.69 - cov * 0.36, 0.85 - cov * 0.36, n1) * 0.62;
    accCol = mix3(
      accCol,
      mix3(mul3(cloudTop, 0.98), mul3(cloudShade, 1.06), smoothstep(0.42, 0.78, n1)),
      a1,
    );
    accA = a1 + accA * (1 - a1);
  }
  const s0 = 0.42 / altScale;
  const u0x = (dir[0] / (dir[1] + 0.16)) * s0 + time * 0.009;
  const u0z = (dir[2] / (dir[1] + 0.16)) * s0 + time * 0.0035;
  const n0 = noise(u0x, u0z);
  const n0S = noise(u0x + sunDir[0] * 0.06, u0z + sunDir[2] * 0.06);
  const a0 = smoothstep(0.66 - cov * 0.42, 0.8 - cov * 0.42, n0);
  const shadeW = clamp(
    smoothstep(-0.12, 0.14, n0S - n0) * 0.62 + smoothstep(0.38, 0.78, n0) * 0.38,
    0,
    0.84,
  );
  accCol = mix3(accCol, mix3(cloudTop, cloudShade, shadeW), a0);
  accA = a0 + accA * (1 - a0);
  const fade = smoothstep(0.015, 0.12, dir[1]) * 0.95;
  return [...mul3(accCol, fade), accA * fade];
};

// CPU reference port of aerial.core.glsl.
const heightFogOd = (
  dist: number,
  camY: number,
  worldY: number,
  refY: number,
  rho: number,
  falloff: number,
): number => {
  if (dist <= 0 || rho <= 0) return 0;
  const lo = Math.min(camY, worldY) - refY;
  const hi = Math.max(camY, worldY) - refY;
  if (hi <= 0) return rho * dist;
  const k = Math.max(falloff, 0);
  const below = lo < 0 ? -lo / (hi - lo) : 0;
  const h0 = Math.max(lo, 0);
  const x = k * (hi - h0);
  const hTerm = x > 0.001 ? -Math.expm1(-x) / x : 1 - 0.5 * x + (x * x) / 6;
  return rho * dist * (below + (1 - below) * Math.exp(-k * h0) * hTerm);
};

const evalAerialFog = (
  viewDir: Vec3,
  dist: number,
  camY: number,
  worldY: number,
  refY: number,
  density: number,
  falloff: number,
  mistAlt: number,
  mistDens: number,
  zenith: Vec3,
  horizon: Vec3,
  sunDir: Vec3,
  sunCol: Vec3,
  mieHalo: number,
  alpenglow: number,
  skyAccess: number,
  camSub: number,
): Vec4 => {
  const od =
    heightFogOd(dist, camY, worldY, refY, density, falloff) +
    heightFogOd(dist, camY, worldY, mistAlt, mistDens, Math.max(falloff * 3, 0.04));
  const lit = evalPhysicalSky(viewDir, sunDir, sunCol, zenith, horizon, mieHalo, alpenglow);
  const rgb = mix3(lit, [0.0024, 0.0034, 0.0056], sat(Math.max(1 - skyAccess, camSub * 0.85)));
  return [rgb[0], rgb[1], rgb[2], Math.min(sat(1 - Math.exp(-od)), 0.96)];
};

const hemisphereMeanLum = (sunDir: Vec3, sunCol: Vec3, zTint: Vec3, hTint: Vec3): number => {
  let sum = 0;
  let count = 0;
  for (const elDeg of [4, 15, 30, 50, 70, 88]) {
    for (let azDeg = 0; azDeg < 360; azDeg += 45) {
      const col = evalPhysicalSky(
        sunDirDeg(elDeg, azDeg),
        sunDir,
        sunCol,
        zTint,
        hTint,
        0.25,
        0.35,
      );
      assert.ok(
        col.every((v) => Number.isFinite(v) && v >= 0),
        `finite @${elDeg},${azDeg}`,
      );
      sum += lum(col);
      count += 1;
    }
  }
  return sum / count;
};

// 1. Source sync guard against shader-core kernels.
{
  const coreDir = path.resolve(__dirname, '../../../../packages/library/sdk/shader-core');
  const skySrc = fs.readFileSync(path.join(coreDir, 'sky.core.glsl'), 'utf8');
  const aerialSrc = fs.readFileSync(path.join(coreDir, 'aerial.core.glsl'), 'utf8');
  assert.match(skySrc, /vec3\(0\.005802, 0\.013558, 0\.0331\)/);
  assert.match(skySrc, /vec3\(0\.000650, 0\.001881, 0\.000085\)/);
  assert.match(skySrc, /for \(int i = 0; i < 8; i\+\+\)/);
  assert.match(skySrc, /for \(int j = 0; j < 3; j\+\+\)/);
  assert.match(aerialSrc, /ashfoxHeightFogOpticalDepth\(/);
  assert.match(aerialSrc, /ashfoxEvalAerialFog\(/);
  assert.match(aerialSrc, /ashfoxAerialSubShadow\(skyScatter, subMix\)/);
  assert.match(aerialSrc, /od \+= ashfoxHeightFogOpticalDepth\(/);
  assert.match(skySrc, /accCol = c2 \* a2;/);
  assert.match(skySrc, /vec4\(accCol \* fade, accAlpha \* fade\)/);
}

// 2. Physical sky invariants (Phase 5 ACs).
{
  const sunWhite: Vec3 = [1, 0.96, 0.9];
  const zenithDir: Vec3 = [0, 1, 0];
  const noonZ = hexToLin('#4880ca');
  const noonH = hexToLin('#cfe4f7');
  const zNoon = evalPhysicalSky(zenithDir, sunDirDeg(55, 210), sunWhite, noonZ, noonH, 0.25, 0.35);
  const hNoon = evalPhysicalSky(
    norm3([Math.sin((210 * Math.PI) / 180), 0.04, Math.cos((210 * Math.PI) / 180)]),
    sunDirDeg(55, 210),
    sunWhite,
    noonZ,
    noonH,
    0.25,
    0.35,
  );
  assert.ok(zNoon[2] / zNoon[0] > hNoon[2] / hNoon[0], 'zenith bluer than horizon at noon');

  const lowZ = hexToLin('#485c8c');
  const lowH = hexToLin('#ffc280');
  const lowHDir = norm3([Math.sin((235 * Math.PI) / 180), 0.04, Math.cos((235 * Math.PI) / 180)]);
  for (const el of [0, 2, 5]) {
    const s = sunDirDeg(el, 235);
    const zc = evalPhysicalSky(zenithDir, s, sunWhite, lowZ, lowH, 0.35, 0.65);
    const hc = evalPhysicalSky(lowHDir, s, sunWhite, lowZ, lowH, 0.35, 0.65);
    assert.ok(hc[0] / hc[2] > zc[0] / zc[2], `horizon redder than zenith @${el} deg`);
  }

  let prevZ = -1;
  let prevMid = -1;
  const neutral: Vec3 = [0.02, 0.03, 0.05];
  const perpMid = sunDirDeg(45, 300);
  for (let el = -10; el <= 90; el += 2) {
    const s = sunDirDeg(el, 210);
    const zl = lum(evalPhysicalSky(zenithDir, s, sunWhite, neutral, neutral, 0.25, 0.35));
    const ml = lum(evalPhysicalSky(perpMid, s, sunWhite, neutral, neutral, 0.25, 0.35));
    const mean = hemisphereMeanLum(s, sunWhite, neutral, neutral);
    assert.ok(Number.isFinite(zl) && Number.isFinite(ml) && Number.isFinite(mean));
    assert.ok(zl + 1e-6 >= prevZ && ml + 1e-6 >= prevMid, `monotonic @${el} deg`);
    prevZ = zl;
    prevMid = ml;
  }

  const nightZ = hexToLin('#12182b');
  const nightH = hexToLin('#243052');
  for (const [el, zt, ht] of [
    [-14, nightZ, nightH],
    [-10, nightZ, nightH],
    [-14, [0, 0, 0] as Vec3, [0, 0, 0] as Vec3],
  ] as const) {
    const m = hemisphereMeanLum(sunDirDeg(el, 315), sunWhite, zt, ht);
    assert.ok(m >= 0.03 && m <= 0.12, `night mean lum @${el} deg in [0.03, 0.12], got ${m}`);
  }
}

// 3. Tiered cloud layers (0..3) and height-based exponential aerial fog.
{
  const sun = sunDirDeg(40, 210);
  const sunCol: Vec3 = [1, 0.95, 0.88];
  const hCol: Vec3 = [0.6, 0.72, 0.85];
  const zCol: Vec3 = [0.18, 0.38, 0.72];
  assert.deepEqual(
    evalCloudLayers(2, [0, -0.1, 1], sun, sunCol, hCol, zCol, 0.6, 220, 10),
    [0, 0, 0, 0],
  );
  assert.deepEqual(
    evalCloudLayers(0, [0, 0.5, 0.86], sun, sunCol, hCol, zCol, 0.6, 220, 10),
    [0, 0, 0, 0],
  );
  const sums = [0, 0, 0];
  for (let i = 0; i < 24; i += 1) {
    const d = norm3([Math.sin(i * 0.7), 0.25 + (i % 5) * 0.14, Math.cos(i * 0.7)]);
    for (let l = 1; l <= 3; l += 1) {
      const c = evalCloudLayers(l, d, sun, sunCol, hCol, zCol, 0.65, 220, 12);
      assert.ok(c.every(Number.isFinite));
      sums[l - 1]! += c[3];
    }
  }
  assert.ok(
    sums[0]! > 0 && sums[1]! > sums[0]! && sums[2]! > sums[1]!,
    'more cloud layers increase coverage',
  );

  // Isolate layer samples: partial cumulus must not attenuate its RGB twice;
  // transparent cirrus must not change lower layers.
  const cloudAt = (layers: number, cov: number, samples: number[]): Vec4 =>
    evalCloudLayers(layers, [0, 0.5, 0.86], sun, sunCol, hCol, zCol, cov, 220, 12, () =>
      samples.shift()!,
    );
  const partial = cloudAt(1, 0.4, [0.56, 0.56]);
  const opaque = cloudAt(1, 0.9, [0.56, 0.56]);
  assert.ok(partial[3] > 0 && partial[3] < opaque[3]);
  assert.ok(
    partial.slice(0, 3).every((c, i) => Math.abs(c / partial[3] - opaque[i]! / opaque[3]) < 1e-12),
  );
  const lower = cloudAt(2, 0.65, [0.62, 0.56, 0.56]);
  const transparentCirrus = cloudAt(3, 0.65, [0, 0.62, 0.56, 0.56]);
  assert.deepEqual(transparentCirrus, lower);

  assert.equal(heightFogOd(0, 10, 10, 0, 0.002, 0.015), 0);
  assert.equal(heightFogOd(100, 10, 10, 0, 0, 0.015), 0);
  assert.ok(Math.abs(heightFogOd(100, 10, 10, 0, 0.002, 0.015) - 0.2 * Math.exp(-0.15)) < 1e-6);
  assert.ok(heightFogOd(120, 2, 2, 0, 0.002, 0.02) > heightFogOd(120, 80, 80, 0, 0.002, 0.02) * 3);
  // Compare against numerical integration of the capped density, in both
  // directions and at both the reference and the valley mist altitude.
  for (const [ref, k] of [
    [0, 0.01],
    [12, 0.045],
  ] as const) {
    for (const [lo, hi] of [
      [-100, 0],
      [-20, 40],
      [30, 180],
      [-100, -20],
    ] as const) {
      const d = 200;
      const rho = 0.002;
      const expected = Array.from(
        { length: 10000 },
        (_, i) =>
          ((rho * d) / 10000) *
          Math.exp(-k * Math.max(lo + ((hi - lo) * (i + 0.5)) / 10000 - ref, 0)),
      ).reduce((a, b) => a + b, 0);
      const forward = heightFogOd(d, lo, hi, ref, rho, k);
      assert.equal(forward, heightFogOd(d, hi, lo, ref, rho, k));
      assert.ok(Math.abs(forward - expected) < 1e-7);
    }
  }
  const fogAt = (
    dist: number,
    y: number,
    mistAlt = 0,
    mistDens = 0,
    skyAccess = 1,
    camSub = 0,
    endY = y,
  ): Vec4 =>
    evalAerialFog(
      [0, 0.05, 1],
      dist,
      y,
      endY,
      0,
      0.002,
      0.015,
      mistAlt,
      mistDens,
      zCol,
      hCol,
      sun,
      sunCol,
      0.25,
      0.35,
      skyAccess,
      camSub,
    );
  const near = fogAt(40, 5);
  const far = fogAt(300, 5);
  const mist = fogAt(120, 2, 12, 0.012);
  const dry = fogAt(120, 2, 12, 0);
  const cave = fogAt(120, 2, 0, 0, 0, 1);
  const crossing = fogAt(200, -20, 12, 0.002, 1, 0, 40);
  assert.equal(crossing[3], fogAt(200, 40, 12, 0.002, 1, 0, -20)[3]);
  const combinedOd =
    heightFogOd(200, -20, 40, 0, 0.002, 0.015) + heightFogOd(200, -20, 40, 12, 0.002, 0.045);
  assert.ok(Math.abs(crossing[3] - (1 - Math.exp(-combinedOd))) < 1e-9);
  assert.ok(far[3] > near[3] && mist[3] > dry[3]);
  assert.deepEqual(
    dry.slice(0, 3),
    evalPhysicalSky([0, 0.05, 1], sun, sunCol, zCol, hCol, 0.25, 0.35),
  );
  assert.ok(lum([cave[0], cave[1], cave[2]]) < lum([dry[0], dry[1], dry[2]]) * 0.2);
}
