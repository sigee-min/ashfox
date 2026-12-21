import { clamp01, fnv1a32, smoothstep } from '@ashfox/internal-contracts';
import { MinHeap } from '../../../math/minHeap';
import { fbm2d } from '../../../math/noise';
import {
  D8_DIST,
  D8_DX,
  D8_DZ,
  type PcgBufferLayout,
  type PcgStageStats,
  type PcgTileConfig,
  type PcgTileCoord,
  createBufferLayout,
  fieldDigestHex,
  hexDigest,
  layerSeed,
} from './graph';

export type PcgLandformKind =
  'ravine' | 'tributary' | 'basin' | 'delta' | 'stratified_cliff' | 'sea_cliff';

export interface PcgFeatureSpec {
  readonly kind: PcgLandformKind;
  readonly cx: number;
  readonly cz: number;
  readonly radius: number;
  readonly relief: number;
  readonly azimuth?: number;
  readonly strataStep?: number;
}

export interface PcgMacroSpec {
  readonly seed: number;
  readonly cellSize: number;
  readonly seaLevel: number;
  readonly baseElevation: number;
  readonly noiseAmp: number;
  readonly extentMinX: number;
  readonly extentMinZ: number;
  readonly extentMaxX: number;
  readonly extentMaxZ: number;
  readonly coarseStep: number;
  readonly features: readonly PcgFeatureSpec[];
}

export interface PcgMacroSample {
  readonly height: number;
  readonly strataResistance: number;
  readonly tempBase: number;
  readonly moistBase: number;
  readonly rainBase: number;
}

export interface PcgMacroSummary {
  readonly digest: string;
  readonly minX: number;
  readonly minZ: number;
  readonly step: number;
  readonly width: number;
  readonly height: number;
  readonly elevation: Float32Array;
  readonly spillLevel: Float32Array;
  readonly flux: Float32Array;
  readonly outletIdx: Int32Array;
  readonly divideMask: Uint8Array;
  readonly horizonMaxSlope: Float32Array;
  readonly sampleCount: number;
}

export interface PcgSummarySample {
  readonly elevation: number;
  readonly spillLevel: number;
  readonly flux: number;
  readonly divide: number;
  readonly horizonSlope: number;
}

export interface PcgMacroTile {
  readonly layout: PcgBufferLayout;
  readonly heights: Float32Array;
  readonly strataResistance: Float32Array;
  readonly tempBase: Float32Array;
  readonly moistBase: Float32Array;
  readonly rainBase: Float32Array;
  readonly stats: PcgStageStats;
  readonly digest: string;
}

const SUN_DIR_X = -0.6;
const SUN_DIR_Z = -0.8;

const rotateLocal = (dx: number, dz: number, azimuth: number): readonly [number, number] => {
  const c = Math.cos(azimuth);
  const s = Math.sin(azimuth);
  return [dx * c + dz * s, -dx * s + dz * c];
};

const evalRavine = (f: PcgFeatureSpec, dx: number, dz: number): number => {
  const [u, v] = rotateLocal(dx, dz, f.azimuth ?? 0);
  const along = smoothstep(f.radius * 1.1, f.radius * 0.15, Math.abs(v));
  const notch = 1 - smoothstep(f.radius * 0.06, f.radius * 0.34, Math.abs(u));
  const slopeDown = ((v + f.radius) / Math.max(1, f.radius * 2)) * 0.18;
  return -f.relief * along * notch * (0.82 + slopeDown);
};

const evalTributary = (f: PcgFeatureSpec, dx: number, dz: number): number => {
  const [u, v] = rotateLocal(dx, dz, f.azimuth ?? 0);
  const envelope = smoothstep(f.radius * 1.15, f.radius * 0.2, Math.hypot(u, v));
  const main = 1 - smoothstep(f.radius * 0.05, f.radius * 0.24, Math.abs(u));
  const branchDist = v < 0 ? Math.abs(u - v * 0.65) : Infinity;
  const branch = (1 - smoothstep(f.radius * 0.04, f.radius * 0.2, branchDist)) * 0.72;
  const grad = 0.75 + 0.35 * clamp01((v + f.radius) / Math.max(1, f.radius * 2));
  return -f.relief * envelope * Math.max(main, branch) * grad;
};

const evalBasin = (f: PcgFeatureSpec, dx: number, dz: number): number => {
  const [u, v] = rotateLocal(dx, dz, f.azimuth ?? 0);
  const rNorm = Math.hypot(u, v) / Math.max(1, f.radius);
  const bowl = smoothstep(0.88, 0.24, rNorm);
  const rim = Math.exp(-Math.pow((rNorm - 0.85) / 0.18, 2));
  const spillNotch = v > 0 ? 1 - smoothstep(0.08, 0.36, Math.abs(u) / Math.max(1, f.radius)) : 0;
  return -f.relief * bowl + f.relief * 0.45 * rim * (1 - spillNotch * 0.78);
};

const evalDelta = (f: PcgFeatureSpec, dx: number, dz: number): number => {
  const [u, v] = rotateLocal(dx, dz, f.azimuth ?? 0);
  const span = smoothstep(-f.radius, f.radius, v);
  const width = f.radius * (0.22 + span * 0.58);
  const lobe = smoothstep(width, width * 0.15, Math.abs(u));
  const fade = smoothstep(f.radius * 1.1, f.radius * 0.35, Math.abs(v));
  const fanHeight = f.relief * (1 - span * 1.12);
  return fanHeight * lobe * fade;
};

const evalStratifiedCliff = (f: PcgFeatureSpec, dx: number, dz: number): number => {
  const [u, v] = rotateLocal(dx, dz, f.azimuth ?? 0);
  const mask = smoothstep(f.radius * 1.1, f.radius * 0.35, Math.abs(v));
  const ramp = smoothstep(-f.radius * 0.55, f.radius * 0.55, u);
  const stepH = Math.max(1, f.strataStep ?? 4);
  const raw = f.relief * ramp;
  const phase = raw / stepH;
  const frac = phase - Math.floor(phase);
  const terraced = (Math.floor(phase) + smoothstep(0.58, 0.96, frac)) * stepH;
  return terraced * mask;
};

const evalSeaCliff = (f: PcgFeatureSpec, dx: number, dz: number): number => {
  const [u, v] = rotateLocal(dx, dz, f.azimuth ?? 0);
  const mask = smoothstep(f.radius * 1.15, f.radius * 0.3, Math.abs(v));
  const drop = smoothstep(f.radius * 0.22, -f.radius * 0.16, u);
  return f.relief * (drop - 0.55) * mask;
};

const FEATURE_EVAL: Readonly<
  Record<PcgLandformKind, (f: PcgFeatureSpec, dx: number, dz: number) => number>
> = {
  ravine: evalRavine,
  tributary: evalTributary,
  basin: evalBasin,
  delta: evalDelta,
  stratified_cliff: evalStratifiedCliff,
  sea_cliff: evalSeaCliff,
};

const computeStrataResistance = (h: number, strataStep: number): number => {
  const wave = Math.sin((h / Math.max(1, strataStep)) * Math.PI * 2);
  return clamp01(0.62 + wave * 0.34);
};

export const sampleMacroPoint = (spec: PcgMacroSpec, wx: number, wz: number): PcgMacroSample => {
  const baseSeed = layerSeed(spec.seed, 'macro.base');
  const moistSeed = layerSeed(spec.seed, 'macro.moist');
  const tempSeed = layerSeed(spec.seed, 'macro.temp');
  let height =
    spec.baseElevation + fbm2d(wx * 0.012, wz * 0.012, baseSeed, 4, 2.02, 0.5) * spec.noiseAmp;
  let strataStep = 5;
  for (let i = 0; i < spec.features.length; i += 1) {
    const feat = spec.features[i]!;
    const dx = wx - feat.cx;
    const dz = wz - feat.cz;
    if (dx * dx + dz * dz > feat.radius * feat.radius * 2.25) continue;
    height += FEATURE_EVAL[feat.kind](feat, dx, dz);
    if (feat.strataStep !== undefined) strataStep = feat.strataStep;
  }
  const alt = Math.max(0, height - spec.seaLevel);
  const strataResistance = computeStrataResistance(height, strataStep);
  const tempBase = clamp01(0.72 + fbm2d(wx * 0.004, wz * 0.004, tempSeed, 2) * 0.14 - alt * 0.006);
  const moistBase = clamp01(
    0.48 + fbm2d(wx * 0.006, wz * 0.006, moistSeed, 3) * 0.24 + (alt < 6 ? 0.12 : 0),
  );
  const rainBase = clamp01(0.35 + moistBase * 0.65);
  return { height, strataResistance, tempBase, moistBase, rainBase };
};

const fillCoarseSpill = (elev: Float32Array, w: number, h: number): Float32Array => {
  const count = w * h;
  const spill = new Float32Array(elev);
  const visited = new Uint8Array(count);
  const heap = new MinHeap(count);
  for (let z = 0; z < h; z += 1) {
    for (let x = 0; x < w; x += 1) {
      if (x === 0 || z === 0 || x === w - 1 || z === h - 1) {
        const idx = z * w + x;
        visited[idx] = 1;
        heap.push(idx, elev[idx]!);
      }
    }
  }
  while (heap.size > 0) {
    const cur = heap.popIndex();
    const level = heap.lastPriority;
    const cx = cur % w;
    const cz = (cur - cx) / w;
    for (let d = 0; d < 8; d += 1) {
      const nx = cx + D8_DX[d]!;
      const nz = cz + D8_DZ[d]!;
      if (nx < 0 || nz < 0 || nx >= w || nz >= h) continue;
      const ni = nz * w + nx;
      if (visited[ni]) continue;
      visited[ni] = 1;
      const nextH = Math.max(elev[ni]!, level + 1e-4);
      spill[ni] = nextH;
      heap.push(ni, nextH);
    }
  }
  return spill;
};

const computeCoarseFluxAndOutlets = (
  spill: Float32Array,
  rain: Float32Array,
  w: number,
  h: number,
  seaLevel: number,
): {
  readonly flux: Float32Array;
  readonly outletIdx: Int32Array;
  readonly divideMask: Uint8Array;
} => {
  const count = w * h;
  const downstream = new Int32Array(count).fill(-1);
  const order = new Int32Array(count);
  const flux = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    order[i] = i;
    flux[i] = 0.5 + rain[i]!;
  }
  order.sort((a, b) => spill[b]! - spill[a]! || a - b);
  for (let i = 0; i < count; i += 1) {
    const cx = i % w;
    const cz = (i - cx) / w;
    if (cx === 0 || cz === 0 || cx === w - 1 || cz === h - 1 || spill[i]! <= seaLevel) continue;
    let bestSlope = 0;
    let best = -1;
    for (let d = 0; d < 8; d += 1) {
      const ni = (cz + D8_DZ[d]!) * w + (cx + D8_DX[d]!);
      const slope = (spill[i]! - spill[ni]!) / D8_DIST[d]!;
      if (slope > bestSlope) {
        bestSlope = slope;
        best = ni;
      }
    }
    downstream[i] = best;
  }
  const hasInflow = new Uint8Array(count);
  for (let k = 0; k < count; k += 1) {
    const idx = order[k]!;
    const next = downstream[idx]!;
    if (next >= 0) {
      flux[next]! += flux[idx]!;
      hasInflow[next] = 1;
    }
  }
  const outletIdx = new Int32Array(count).fill(-1);
  for (let k = count - 1; k >= 0; k -= 1) {
    const idx = order[k]!;
    const next = downstream[idx]!;
    outletIdx[idx] = next < 0 ? idx : outletIdx[next]!;
  }
  const divideMask = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    if (!hasInflow[i]) divideMask[i] = 1;
  }
  return { flux, outletIdx, divideMask };
};

const computeCoarseHorizon = (
  elev: Float32Array,
  w: number,
  h: number,
  step: number,
): Float32Array => {
  const out = new Float32Array(w * h);
  for (let z = 0; z < h; z += 1) {
    for (let x = 0; x < w; x += 1) {
      const h0 = elev[z * w + x]!;
      let maxSlope = 0;
      for (let s = 1; s <= 6; s += 1) {
        const nx = Math.max(0, Math.min(w - 1, Math.round(x + SUN_DIR_X * s)));
        const nz = Math.max(0, Math.min(h - 1, Math.round(z + SUN_DIR_Z * s)));
        const dist = Math.hypot(nx - x, nz - z) * step;
        if (dist <= 1e-4) continue;
        const slope = (elev[nz * w + nx]! - h0) / dist;
        if (slope > maxSlope) maxSlope = slope;
      }
      out[z * w + x] = maxSlope;
    }
  }
  return out;
};

export const buildMacroSummary = (spec: PcgMacroSpec): PcgMacroSummary => {
  const step = Math.max(1, spec.coarseStep);
  const width = Math.max(3, Math.ceil((spec.extentMaxX - spec.extentMinX) / step) + 1);
  const height = Math.max(3, Math.ceil((spec.extentMaxZ - spec.extentMinZ) / step) + 1);
  const count = width * height;
  const elevation = new Float32Array(count);
  const rain = new Float32Array(count);
  for (let z = 0; z < height; z += 1) {
    const wz = spec.extentMinZ + z * step;
    for (let x = 0; x < width; x += 1) {
      const wx = spec.extentMinX + x * step;
      const sample = sampleMacroPoint(spec, wx, wz);
      const idx = z * width + x;
      elevation[idx] = sample.height;
      rain[idx] = sample.rainBase;
    }
  }
  const spillLevel = fillCoarseSpill(elevation, width, height);
  const { flux, outletIdx, divideMask } = computeCoarseFluxAndOutlets(
    spillLevel,
    rain,
    width,
    height,
    spec.seaLevel,
  );
  const horizonMaxSlope = computeCoarseHorizon(elevation, width, height, step);
  const digest = hexDigest(
    fnv1a32(
      `${spec.seed}|${step}|${width}x${height}|${fieldDigestHex(elevation)}|${fieldDigestHex(spillLevel)}|${fieldDigestHex(flux)}`,
    ),
  );
  return {
    digest,
    minX: spec.extentMinX,
    minZ: spec.extentMinZ,
    step,
    width,
    height,
    elevation,
    spillLevel,
    flux,
    outletIdx,
    divideMask,
    horizonMaxSlope,
    sampleCount: count,
  };
};

const bilinearField = (
  field: Float32Array,
  w: number,
  ix: number,
  iz: number,
  u: number,
  v: number,
): number => {
  const row0 = iz * w;
  const row1 = row0 + w;
  const a = field[row0 + ix]!;
  const b = field[row0 + ix + 1]!;
  const c = field[row1 + ix]!;
  const d = field[row1 + ix + 1]!;
  return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
};

export const sampleMacroSummaryBilinear = (
  summary: PcgMacroSummary,
  wx: number,
  wz: number,
): PcgSummarySample => {
  const fx = Math.max(0, Math.min(summary.width - 1 - 1e-6, (wx - summary.minX) / summary.step));
  const fz = Math.max(0, Math.min(summary.height - 1 - 1e-6, (wz - summary.minZ) / summary.step));
  const ix = Math.min(summary.width - 2, Math.floor(fx));
  const iz = Math.min(summary.height - 2, Math.floor(fz));
  const u = fx - ix;
  const v = fz - iz;
  const nearest = Math.round(fz) * summary.width + Math.round(fx);
  return {
    elevation: bilinearField(summary.elevation, summary.width, ix, iz, u, v),
    spillLevel: bilinearField(summary.spillLevel, summary.width, ix, iz, u, v),
    flux: bilinearField(summary.flux, summary.width, ix, iz, u, v),
    divide: summary.divideMask[nearest]!,
    horizonSlope: bilinearField(summary.horizonMaxSlope, summary.width, ix, iz, u, v),
  };
};

export const evaluateMacroTile = (
  spec: PcgMacroSpec,
  coord: PcgTileCoord,
  cfg: PcgTileConfig,
  halo = cfg.halo,
): PcgMacroTile => {
  const layout = createBufferLayout(coord, cfg, halo);
  const { padSize, padCount, originX, originZ } = layout;
  const heights = new Float32Array(padCount);
  const strataResistance = new Float32Array(padCount);
  const tempBase = new Float32Array(padCount);
  const moistBase = new Float32Array(padCount);
  const rainBase = new Float32Array(padCount);
  for (let pz = 0; pz < padSize; pz += 1) {
    const wz = (originZ + pz) * cfg.cellSize;
    const row = pz * padSize;
    for (let px = 0; px < padSize; px += 1) {
      const wx = (originX + px) * cfg.cellSize;
      const sample = sampleMacroPoint(spec, wx, wz);
      const idx = row + px;
      heights[idx] = sample.height;
      strataResistance[idx] = sample.strataResistance;
      tempBase[idx] = sample.tempBase;
      moistBase[idx] = sample.moistBase;
      rainBase[idx] = sample.rainBase;
    }
  }
  const digest = hexDigest(
    fnv1a32(
      `${spec.seed}|${coord.tx},${coord.tz}|${fieldDigestHex(heights)}|${fieldDigestHex(strataResistance)}`,
    ),
  );
  return {
    layout,
    heights,
    strataResistance,
    tempBase,
    moistBase,
    rainBase,
    stats: {
      sampleCount: padCount,
      stencilReads: 0,
      maxReadRadius: 0,
      scratchBytes: 0,
    },
    digest,
  };
};
