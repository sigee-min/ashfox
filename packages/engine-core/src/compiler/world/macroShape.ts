import type { WorldLandform } from '../../project/world/contract';
import { clamp01, fbm2d, hash2d, ridgedFbm2d, smax, smoothstep } from './noise';

export const ARCHIPELAGO_ISLANDS = 7;

export const warpedRegionDist = (
  dx: number,
  dz: number,
  radius: number,
  seed: number,
  coastWarp = 0.3,
): number => {
  const safeR = Math.max(16, radius);
  const rawDist = Math.hypot(dx, dz) / safeR;
  if (coastWarp <= 1e-4) return rawDist;
  const warpScale = coastWarp / 0.3;
  const coastFade = smoothstep(0.54, 0.9, rawDist);
  const interiorFade = smoothstep(0.25, 0.65, rawDist);
  const f1 = 1.45 / safeR;
  const f2 = 3.2 / safeR;
  const warpX =
    fbm2d(dx * f1, dz * f1, seed + 17, 3) * (safeR * 0.25 * warpScale * interiorFade) +
    fbm2d(dx * f2, dz * f2, seed + 59, 2) * (safeR * 0.09 * warpScale * coastFade);
  const warpZ =
    fbm2d(dx * f1, dz * f1, seed + 37, 3) * (safeR * 0.25 * warpScale * interiorFade) +
    fbm2d(dx * f2, dz * f2, seed + 83, 2) * (safeR * 0.09 * warpScale * coastFade);
  const theta = Math.atan2(dz, dx);
  const p2 = hash2d(seed, 13, 101) * Math.PI * 2;
  const p3 = hash2d(seed, 29, 211) * Math.PI * 2;
  const p5 = hash2d(seed, 47, 307) * Math.PI * 2;
  const p7 = hash2d(seed, 71, 409) * Math.PI * 2;
  const macroLobe = 0.13 * Math.sin(theta * 2 + p2) * smoothstep(0.2, 0.58, rawDist);
  const bayLobe =
    (0.1 * Math.sin(theta * 3 + p3) +
      0.07 * Math.sin(theta * 5 + p5) +
      0.04 * Math.cos(theta * 7 + p7)) *
    coastFade;
  const radialScale = Math.max(0.55, 1 + (macroLobe + bayLobe) * warpScale);
  return Math.hypot(dx + warpX, dz + warpZ) / (safeR * radialScale);
};

export const hypsometricShape = (
  normH: number,
  seaFrac: number,
  coastalPlain = 0.45,
  aboveSea = 60,
): number => {
  const u = clamp01(normH);
  if (seaFrac >= 0.99) return u;
  if (u <= seaFrac) {
    const s = seaFrac > 1e-4 ? u / seaFrac : 0;
    return seaFrac * (1 - Math.pow(1 - s, 2.1));
  }
  const land = (u - seaFrac) / Math.max(1e-4, 1 - seaFrac);
  const cp = clamp01(coastalPlain);
  const ext = clamp01((cp - 0.45) / 0.55);
  const plainW = 0.24 + ext * 0.28;
  const mtnStart = 0.45 + ext * 0.34;
  const foothill = smoothstep(0.3 + ext * 0.25, 0.76 + ext * 0.16, land) * 0.3;
  const peak = Math.pow(clamp01((land - mtnStart) / Math.max(0.05, 1 - mtnStart)), 2.1) * 0.7;
  const hypsoLand = plainW * land + (1 - plainW) * (foothill + peak);
  const cpBlend = clamp01(cp / 0.45);
  const cliffLand = Math.pow(land, 0.62);
  const shaped = cliffLand * (1 - cpBlend) + hypsoLand * cpBlend;
  const tallWeight = cp < 0.05 ? 1 : clamp01((aboveSea - 18) / 24);
  const lowPlateau = Math.pow(land, 1.5);
  return seaFrac + (1 - seaFrac) * (lowPlateau * (1 - tallWeight) + shaped * tallWeight);
};

const shapeContinent = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  coastWarp: number,
  ruggedness: number,
): number => {
  const dist = warpedRegionDist(dx, dz, radius, seed, coastWarp);
  const rug = 0.2 + 1.6 * clamp01(ruggedness);
  const shelf = smoothstep(1.28, 0.64, dist) * 0.58;
  const plain = smoothstep(0.9, 0.32, dist) * 0.28;
  const ridge = ridgedFbm2d(dx * 0.0024, dz * 0.0024, seed + 17, 3);
  const hills = (fbm2d(dx * 0.0055, dz * 0.0055, seed + 53, 3) * 0.5 + 0.5) * 0.04 * rug;
  const chain = Math.pow(ridge, 2.3) * smoothstep(0.72, 0.2, dist) * 0.16 * rug;
  return elev * clamp01(shelf + plain + chain + hills * smoothstep(1, 0.45, dist));
};

const shapeIsland = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  coastWarp: number,
  ruggedness: number,
): number => {
  const dist = warpedRegionDist(dx, dz, radius, seed, coastWarp);
  const rug = 0.2 + 1.6 * clamp01(ruggedness);
  const shore = smoothstep(1.22, 0.56, dist) * 0.6;
  const dome = smoothstep(0.68, 0.1, dist);
  const ridge = ridgedFbm2d(dx * 0.005, dz * 0.005, seed + 31, 4);
  return elev * clamp01(shore + dome * (0.14 + Math.pow(ridge, 1.8) * 0.34 * rug));
};

const shapeArchipelago = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  islands: Float64Array,
  coastWarp: number,
  ruggedness: number,
): number => {
  const rug = 0.2 + 1.6 * clamp01(ruggedness);
  let best = 0;
  for (let i = 0; i < ARCHIPELAGO_ISLANDS; i += 1) {
    const base = i * 3;
    const sx = dx - islands[base]!;
    const sz = dz - islands[base + 1]!;
    const d = warpedRegionDist(sx, sz, islands[base + 2]!, seed + i * 29, coastWarp);
    const h =
      smoothstep(1.14, 0.2, d) *
      (0.5 + 0.5 * ridgedFbm2d(sx * 0.007, sz * 0.007, seed + i * 29, 3) * rug);
    best = smax(best, h, 0.14);
  }
  const reef = smoothstep(1.24, 0.72, warpedRegionDist(dx, dz, radius, seed, coastWarp)) * 0.24;
  return elev * clamp01(best + reef);
};

const shapeBasin = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  coastWarp: number,
  ruggedness: number,
): number => {
  const safeR = Math.max(16, radius);
  const dist = warpedRegionDist(dx, dz, safeR, seed, coastWarp);
  const rug = 0.2 + 1.6 * clamp01(ruggedness);
  const shelf = smoothstep(1.24, 0.58, dist) * 0.55;
  const floor = smoothstep(0.84, 0.28, dist) * 0.14;
  const notch = dz > 0 ? smoothstep(0.24, 0.56, Math.abs(dx / safeR)) : 1;
  const theta = Math.atan2(dz, dx);
  const asym = 0.38 + 0.62 * clamp01(0.5 + 0.5 * Math.sin(theta * 2 + hash2d(seed, 19, 89) * 6.28));
  const rimArg = (dist - 0.74) / 0.17;
  const rim = Math.exp(-(rimArg * rimArg)) * notch * asym;
  const ridge = ridgedFbm2d(dx * 0.004, dz * 0.004, seed + 71, 3);
  const hills = (fbm2d(dx * 0.006, dz * 0.006, seed + 97, 3) * 0.5 + 0.5) * 0.04 * rug;
  return (
    elev *
    clamp01(
      shelf +
        floor +
        rim * (0.12 + Math.pow(ridge, 1.6) * 0.24 * rug) +
        hills * smoothstep(1, 0.5, dist),
    )
  );
};

const shapeAlpineValley = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  coastWarp: number,
  ruggedness: number,
): number => {
  const dist = warpedRegionDist(dx, dz, radius, seed, coastWarp);
  const rug = 0.2 + 1.6 * clamp01(ruggedness);
  const outer = smoothstep(1.22, 0.68, dist);
  const apron = smoothstep(1.24, 0.82, dist) * 0.24;
  const bend = fbm2d(0, dz * 0.003, seed + 131, 2) * radius * 0.22;
  const valleyDist = Math.abs(dx - bend) / (radius * 0.34);
  const trough = smoothstep(0.18, 1.0, valleyDist);
  const gentleSlope = clamp01(0.5 + dz / (radius * 2)) * 0.18;
  const ridge = ridgedFbm2d(dx * 0.0055, dz * 0.0055, seed + 157, 4);
  return (
    elev * clamp01(apron + outer * (0.12 + gentleSlope + trough * (0.34 + 0.62 * ridge * rug)))
  );
};

const shapeCanyon = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  coastWarp: number,
  ruggedness: number,
): number => {
  const dist = warpedRegionDist(dx, dz, radius, seed, coastWarp);
  const rug = 0.2 + 1.6 * clamp01(ruggedness);
  const mesa = smoothstep(1.06, 0.48, dist);
  const apron = smoothstep(1.27, 0.63, dist) * 0.35;
  const wave = Math.sin((dz / radius) * 3.4) * radius * 0.16;
  const meander = fbm2d(dz * 0.006, dx * 0.003, seed + 181, 3) * radius * 0.36 + wave;
  const gorgeDist = Math.abs(dx - meander) / (radius * 0.17);
  const gorgeCut = smoothstep(0.32, 1.15, gorgeDist);
  const raw = 0.64 * mesa * gorgeCut * Math.min(1.4, rug);
  const phase = raw * 5.5;
  const stepBase = Math.floor(phase);
  const frac = phase - stepBase;
  const terraced = (stepBase + smoothstep(0.68, 1, frac) * 0.72 + frac * 0.28) / 5.5;
  const strata = raw * 0.58 + terraced * 0.42;
  const grit = fbm2d(dx * 0.012, dz * 0.012, seed + 211, 3) * 0.05 * mesa * rug;
  return elev * clamp01(apron + strata * mesa + grit);
};

const shapeCaldera = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  coastWarp: number,
  ruggedness: number,
): number => {
  const dist = warpedRegionDist(dx, dz, radius, seed, coastWarp);
  const rug = 0.2 + 1.6 * clamp01(ruggedness);
  const outer = smoothstep(1.18, 0.56, dist);
  const apron = smoothstep(1.24, 0.76, dist) * 0.24;
  const ridge = ridgedFbm2d(dx * 0.006, dz * 0.006, seed + 239, 4);
  const rimArg = (dist - 0.46) / 0.18;
  const rim = Math.exp(-(rimArg * rimArg)) * (0.55 + 0.45 * ridge * rug);
  const crater = smoothstep(0.42, 0.16, dist) * 0.62;
  return elev * (apron + outer * (0.22 + 0.42 * ridge * rug) + rim * 0.62 - crater);
};

const evalPeakLobe = (
  u: number,
  v: number,
  pu: number,
  pv: number,
  sig: number,
  amp: number,
): number => {
  const du = u - pu;
  const dv = v - pv;
  const d2 = (du * du + dv * dv * 1.15) / (sig * sig);
  const cone = Math.max(0, 1 - Math.sqrt(d2) * 0.55);
  return amp * (0.58 * Math.exp(-d2 * 0.85) + 0.42 * cone * cone);
};

const evalMassifPeaks = (u: number, vSpine: number, seed: number): number => {
  const j1 = (hash2d(seed, 3, 41) - 0.5) * 0.06;
  const j2 = (hash2d(seed, 7, 53) - 0.5) * 0.06;
  const j3 = (hash2d(seed, 11, 67) - 0.5) * 0.06;
  const j4 = (hash2d(seed, 17, 79) - 0.5) * 0.05;
  const p1 = evalPeakLobe(u, vSpine, -0.07 + j1, 0.03, 0.4, 0.92);
  const p2 = evalPeakLobe(u, vSpine, 0.25 + j2, -0.05, 0.34, 0.8);
  const p3 = evalPeakLobe(u, vSpine, -0.37 + j3, -0.04, 0.33, 0.72);
  const p4 = evalPeakLobe(u, vSpine, 0.48 + j4, 0.05, 0.29, 0.58);
  return smax(smax(p1, p2, 0.11), smax(p3, p4, 0.11), 0.11);
};

const shapeRidgedSpire = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  coastWarp: number,
  ruggedness: number,
): number => {
  const safeR = Math.max(16, radius);
  const dist = warpedRegionDist(dx, dz, safeR, seed, coastWarp);
  const rug = 0.2 + 1.6 * clamp01(ruggedness);
  const invR = 1 / safeR;
  const nx = dx * invR;
  const nz = dz * invR;
  const ang = hash2d(seed, 5, 73) * Math.PI * 2;
  const cosA = Math.cos(ang);
  const sinA = Math.sin(ang);
  const u = nx * cosA + nz * sinA;
  const v = -nx * sinA + nz * cosA;
  const bend =
    0.13 * Math.sin(u * 2.8 + hash2d(seed, 11, 137) * 6.28) +
    fbm2d(dx * 0.014, dz * 0.014, seed + 251, 2) * 0.09;
  const vSpine = v - bend;
  const peaks = evalMassifPeaks(u, vSpine, seed);
  const spineArg = vSpine / 0.3;
  const spine = Math.exp(-(spineArg * spineArg)) * smoothstep(0.84, 0.16, Math.abs(u)) * 0.6;
  const theta = Math.atan2(nz, nx);
  const spurWave =
    0.5 + 0.5 * Math.cos(theta * 5 + ang * 1.7 + fbm2d(nx * 2.1, nz * 2.1, seed + 293, 2) * 1.4);
  const spurs =
    spurWave * spurWave * smoothstep(0.85, 0.14, dist) * smoothstep(0.06, 0.28, dist) * 0.44;
  const sharp = Math.pow(ridgedFbm2d(dx * 0.0085, dz * 0.0085, seed + 271, 4), 1.25) * rug;
  const massif = smax(
    smax(peaks, spine * (0.64 + 0.36 * sharp), 0.09),
    spurs * (0.64 + 0.36 * sharp),
    0.09,
  );
  const colA = (u + 0.22) / 0.09;
  const colB = (u - 0.11) / 0.09;
  const colCut = Math.exp(-(colA * colA)) * 0.11 + Math.exp(-(colB * colB)) * 0.09;
  const apron = smoothstep(1.06, 0.38, dist) * 0.18;
  const strata = fbm2d(dx * 0.018, dz * 0.018, seed + 307, 3) * 0.04 * rug;
  const body = Math.max(0, massif * (0.78 + 0.24 * sharp) - colCut * 0.5);
  return (
    elev *
    clamp01(apron + body * smoothstep(0.98, 0.48, dist) + strata * smoothstep(0.9, 0.35, dist))
  );
};

type ScalarShaper = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  coastWarp: number,
  ruggedness: number,
) => number;

const SCALAR_SHAPERS: Readonly<Record<Exclude<WorldLandform, 'archipelago'>, ScalarShaper>> = {
  continent: shapeContinent,
  island: shapeIsland,
  basin: shapeBasin,
  alpine_valley: shapeAlpineValley,
  canyon: shapeCanyon,
  caldera: shapeCaldera,
  ridged_spire: shapeRidgedSpire,
};

export const evalLandformShape = (
  landform: WorldLandform,
  dx: number,
  dz: number,
  radius: number,
  elevDiff: number,
  regionSeed: number,
  coastWarp: number,
  ruggedness: number,
  islands?: Float64Array,
): number => {
  if (landform === 'archipelago') {
    return shapeArchipelago(dx, dz, radius, elevDiff, regionSeed, islands!, coastWarp, ruggedness);
  }
  return SCALAR_SHAPERS[landform](dx, dz, radius, elevDiff, regionSeed, coastWarp, ruggedness);
};
