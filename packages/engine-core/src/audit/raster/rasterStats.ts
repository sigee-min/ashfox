import type { TextureAsset } from '../../model/texture';
import { weightedSrgbLuminance } from '../../textures/color';
import {
  canonicalRgbaBackingBuffer,
  rasterizeTextureSpec,
} from '../../textures/textureRecipe/raster';
import { compareText, ramp } from '@ashfox/internal-contracts';
import type { AuditFaceBinding, AuditSceneGeometry } from '../model/geometry';

export interface AuditRasterStats {
  readonly allFacesCovered: boolean;
  readonly missingFaceTargets: readonly string[];
  readonly isolatedNoiseRate: number;
  readonly noisyTextureIds: readonly string[];
  readonly lumP10: number;
  readonly lumP90: number;
  readonly lumRange: number;
  readonly upDownContrast: number;
  readonly meanPpu: number;
  readonly ppuConsistency: number;
  readonly highFreqClutterRate: number;
  readonly checkerRate: number;
  readonly paletteHarmonyScore: number;
  readonly atlasUtilization: number;
}

interface RasterBuffer {
  readonly width: number;
  readonly height: number;
  readonly isEmissive: boolean;
  readonly rgba: Uint8Array;
  readonly lumas: Float64Array;
  readonly usedPixels: Uint8Array;
}

const rasterizeTextureBuffer = (texture: TextureAsset): RasterBuffer | null => {
  if (texture.raster === undefined) return null;
  const result = rasterizeTextureSpec(texture.width, texture.height, texture.raster);
  const rgba = canonicalRgbaBackingBuffer(result.rgba) ?? result.rgba.copy();
  const total = result.width * result.height;
  const lumas = new Float64Array(total);
  for (let i = 0, o = 0; i < total; i += 1, o += 4) {
    if (rgba[o + 3] === 255) {
      lumas[i] = weightedSrgbLuminance(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!) / 255;
    }
  }
  return {
    width: result.width,
    height: result.height,
    isEmissive: texture.renderMode === 'emissive',
    rgba,
    lumas,
    usedPixels: new Uint8Array(total),
  };
};

const neighborDiffCode = (
  rgba: Uint8Array,
  lumas: Float64Array,
  center: number,
  nIdx: number,
): number => {
  if (rgba[nIdx * 4 + 3] !== 255) return 0;
  return Math.abs(lumas[nIdx]! - center) > 0.12 ? 0x101 : 1;
};

const classifyIsolatedAt = (
  rgba: Uint8Array,
  lumas: Float64Array,
  w: number,
  h: number,
  x: number,
  y: number,
): 0 | 1 | 2 => {
  const idx = y * w + x;
  if (rgba[idx * 4 + 3] !== 255) return 0;
  const center = lumas[idx]!;
  let packed = 0;
  if (x > 0) packed += neighborDiffCode(rgba, lumas, center, idx - 1);
  if (x + 1 < w) packed += neighborDiffCode(rgba, lumas, center, idx + 1);
  if (y > 0) packed += neighborDiffCode(rgba, lumas, center, idx - w);
  if (y + 1 < h) packed += neighborDiffCode(rgba, lumas, center, idx + w);
  const neighbors = packed & 0xff;
  if (neighbors < 2) return 0;
  return packed >>> 8 === neighbors ? 2 : 1;
};

/**
 * Isolated-noise counts over texels a visible face samples (`usedPixels`, filled
 * by sampleFacePixels). Unused atlas space and background never dilute the rate.
 */
const measureBufferNoise = (
  buf: RasterBuffer,
): { readonly eligible: number; readonly isolated: number } => {
  let eligible = 0;
  let isolated = 0;
  for (let y = 0; y < buf.height; y += 1) {
    for (let x = 0; x < buf.width; x += 1) {
      if (buf.usedPixels[y * buf.width + x] !== 1) continue;
      const code = classifyIsolatedAt(buf.rgba, buf.lumas, buf.width, buf.height, x, y);
      if (code === 0) continue;
      eligible += 1;
      if (code === 2) isolated += 1;
    }
  }
  return { eligible, isolated };
};

interface FaceBounds {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly uvW: number;
  readonly uvH: number;
}

const facePixelBounds = (binding: AuditFaceBinding, buf: RasterBuffer): FaceBounds | null => {
  const uv = binding.face.uv;
  if (!uv) return null;
  const xMin = Math.max(0, Math.floor(Math.min(uv[0], uv[2])));
  const xMax = Math.min(buf.width, Math.ceil(Math.max(uv[0], uv[2])));
  const yMin = Math.max(0, Math.floor(Math.min(uv[1], uv[3])));
  const yMax = Math.min(buf.height, Math.ceil(Math.max(uv[1], uv[3])));
  if (xMax <= xMin || yMax <= yMin) return null;
  return {
    x0: xMin,
    y0: yMin,
    x1: xMax,
    y1: yMax,
    uvW: Math.abs(uv[2] - uv[0]),
    uvH: Math.abs(uv[3] - uv[1]),
  };
};

interface FaceSampleAcc {
  // Exact face-weighted counts bounded by distinct 24-bit RGB luminances, not visits.
  // Atlas coverage and noise use the separate unique-pixel plane.
  readonly lumaVisits: Map<number, number>;
  topSum: number;
  topCount: number;
  botSum: number;
  botCount: number;
  readonly ppuSamples: Array<{ readonly ppu: number; readonly weight: number }>;
  adjPairs: number;
  harshPairs: number;
  checkerEligible: number;
  checkerHits: number;
  totalOpaque: number;
  chromaticTotal: number;
  neonCount: number;
  readonly hueBuckets: Uint32Array;
}

const recordHslSample = (acc: FaceSampleAcc, r: number, g: number, b: number): void => {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  const d = max - min;
  if (d <= 1e-5) return;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  if (s > 0.85) acc.neonCount += 1;
  if (s < 0.2 || l < 0.12 || l > 0.9) return;
  const deg =
    max === rn
      ? ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60
      : max === gn
        ? ((bn - rn) / d + 2) * 60
        : ((rn - gn) / d + 4) * 60;
  acc.chromaticTotal += 1;
  const bucket = Math.floor((((deg % 360) + 360) % 360) / 30) % 12;
  acc.hueBuckets[bucket] = (acc.hueBuckets[bucket] ?? 0) + 1;
};

const paletteHarmonyScore = (acc: FaceSampleAcc): number => {
  if (acc.totalOpaque === 0) return 0;
  let activeBuckets = 0;
  if (acc.chromaticTotal > 0) {
    for (let i = 0; i < 12; i += 1) {
      if (acc.hueBuckets[i]! / acc.chromaticTotal >= 0.02) activeBuckets += 1;
    }
  }
  return Math.max(
    0,
    1 - ramp(activeBuckets, 3, 6) * 0.55 - ramp(acc.neonCount / acc.totalOpaque, 0.05, 0.3) * 0.45,
  );
};

const checkPairClutter = (
  buf: RasterBuffer,
  lCenter: number,
  nIdx: number,
  acc: FaceSampleAcc,
): void => {
  if (buf.rgba[nIdx * 4 + 3] !== 255) return;
  acc.adjPairs += 1;
  if (Math.abs(lCenter - buf.lumas[nIdx]!) > 0.09) acc.harshPairs += 1;
};

const checkCheckerCenter = (
  buf: RasterBuffer,
  lCenter: number,
  idx: number,
  acc: FaceSampleAcc,
): void => {
  const w = buf.width;
  const rgba = buf.rgba;
  if (
    rgba[(idx - 1) * 4 + 3] !== 255 ||
    rgba[(idx + 1) * 4 + 3] !== 255 ||
    rgba[(idx - w) * 4 + 3] !== 255 ||
    rgba[(idx + w) * 4 + 3] !== 255
  ) {
    return;
  }
  acc.checkerEligible += 1;
  const lumas = buf.lumas;
  const dL = lCenter - lumas[idx - 1]!;
  const dR = lCenter - lumas[idx + 1]!;
  const dU = lCenter - lumas[idx - w]!;
  const dD = lCenter - lumas[idx + w]!;
  if (dL * dR > 0.015 && dU * dD > 0.015) acc.checkerHits += 1;
};

const recordFaceTexel = (
  binding: AuditFaceBinding,
  buf: RasterBuffer,
  bounds: FaceBounds,
  x: number,
  y: number,
  acc: FaceSampleAcc,
): boolean => {
  const idx = y * buf.width + x;
  buf.usedPixels[idx] = 1;
  const offset = idx * 4;
  if (buf.rgba[offset + 3] !== 255) return false;
  const l = buf.lumas[idx]!;
  acc.totalOpaque += 1;
  if (!buf.isEmissive)
    recordHslSample(acc, buf.rgba[offset]!, buf.rgba[offset + 1]!, buf.rgba[offset + 2]!);
  acc.lumaVisits.set(l, (acc.lumaVisits.get(l) ?? 0) + 1);
  if (binding.isTop) {
    acc.topSum += l;
    acc.topCount += 1;
  } else if (binding.isBottom) {
    acc.botSum += l;
    acc.botCount += 1;
  }
  if (x + 1 < bounds.x1) checkPairClutter(buf, l, idx + 1, acc);
  if (y + 1 < bounds.y1) checkPairClutter(buf, l, idx + buf.width, acc);
  if (x > bounds.x0 && x + 1 < bounds.x1 && y > bounds.y0 && y + 1 < bounds.y1) {
    checkCheckerCenter(buf, l, idx, acc);
  }
  return true;
};

const sampleFacePixels = (
  binding: AuditFaceBinding,
  buf: RasterBuffer,
  acc: FaceSampleAcc,
  faceIndex: number,
): boolean => {
  const bounds = facePixelBounds(binding, buf);
  if (bounds === null) return false;
  let opaqueCount = 0;
  for (let y = bounds.y0; y < bounds.y1; y += 1) {
    for (let x = bounds.x0; x < bounds.x1; x += 1) {
      if (recordFaceTexel(binding, buf, bounds, x, y, acc)) opaqueCount += 1;
    }
  }
  const worldArea = Math.max(0.25, binding.worldArea);
  const uvArea = bounds.uvW * bounds.uvH;
  acc.ppuSamples[faceIndex] = { ppu: Math.sqrt(uvArea / worldArea), weight: worldArea };
  return opaqueCount > 0;
};

const finalizePpuStats = (
  samples: readonly { readonly ppu: number; readonly weight: number }[],
): { readonly meanPpu: number; readonly ppuConsistency: number } => {
  if (samples.length === 0) return { meanPpu: 0, ppuConsistency: 0 };
  const totalWeight = samples.reduce((s, item) => s + item.weight, 0);
  const meanPpu =
    totalWeight > 0 ? samples.reduce((s, item) => s + item.ppu * item.weight, 0) / totalWeight : 0;
  const variance =
    totalWeight > 0
      ? samples.reduce((s, item) => s + item.weight * (item.ppu - meanPpu) ** 2, 0) / totalWeight
      : 0;
  const relStd = meanPpu > 0 ? Math.sqrt(variance) / meanPpu : 0;
  return { meanPpu, ppuConsistency: 1 - ramp(relStd, 0.1, 0.55) };
};

const quantileIndex = (length: number, p: number): number =>
  Math.min(length - 1, Math.max(0, Math.floor((length - 1) * p)));

const lumaPercentiles = (visits: ReadonlyMap<number, number>): readonly [number, number] => {
  let totalVisits = 0;
  for (const count of visits.values()) totalVisits += count;
  if (totalVisits === 0) return [0, 0];
  const k10 = quantileIndex(totalVisits, 0.1);
  const k90 = quantileIndex(totalVisits, 0.9);
  let cumulative = 0;
  let p10: number | undefined;
  for (const luma of [...visits.keys()].sort((a, b) => a - b)) {
    cumulative += visits.get(luma)!;
    if (p10 === undefined && cumulative > k10) p10 = luma;
    if (cumulative > k90) return [p10!, luma];
  }
  return [0, 0];
};

interface TextureTotals {
  eligible: number;
  isolated: number;
  atlasPixels: number;
  usedAtlasPixels: number;
  readonly noisyTextureIds: string[];
}

const recordNoise = (id: string, buf: RasterBuffer, totals: TextureTotals): void => {
  const noise = measureBufferNoise(buf);
  totals.eligible += noise.eligible;
  totals.isolated += noise.isolated;
  if (noise.eligible > 0 && noise.isolated / noise.eligible > 0.12) {
    totals.noisyTextureIds.push(id);
  }
  totals.atlasPixels += buf.usedPixels.length;
  for (const v of buf.usedPixels) totals.usedAtlasPixels += v;
};

const groupFaceIndices = (faces: readonly AuditFaceBinding[]): ReadonlyMap<string, number[]> => {
  const groups = new Map<string, number[]>();
  for (const [index, binding] of faces.entries()) {
    const id = binding.face.textureId;
    if (id === null) continue;
    const group = groups.get(id) ?? [];
    group.push(index);
    groups.set(id, group);
  }
  return groups;
};

interface RasterPass {
  readonly faces: readonly AuditFaceBinding[];
  readonly covered: Uint8Array;
  readonly acc: FaceSampleAcc;
  readonly totals: TextureTotals;
}

/** Materialize, consume and reduce one texture before starting the next. */
const sampleTexture = (
  texture: TextureAsset,
  faceIndices: readonly number[],
  pass: RasterPass,
): void => {
  const buf = rasterizeTextureBuffer(texture);
  if (buf === null) return;
  for (const index of faceIndices) {
    const binding = pass.faces[index]!;
    if (sampleFacePixels(binding, buf, pass.acc, index)) pass.covered[index] = 1;
  }
  recordNoise(texture.id, buf, pass.totals);
};

const createRasterPass = (faces: readonly AuditFaceBinding[]): RasterPass => ({
  faces,
  covered: new Uint8Array(faces.length),
  acc: {
    lumaVisits: new Map(),
    topSum: 0,
    topCount: 0,
    botSum: 0,
    botCount: 0,
    ppuSamples: [],
    adjPairs: 0,
    harshPairs: 0,
    checkerEligible: 0,
    checkerHits: 0,
    totalOpaque: 0,
    chromaticTotal: 0,
    neonCount: 0,
    hueBuckets: new Uint32Array(12),
  },
  totals: {
    eligible: 0,
    isolated: 0,
    atlasPixels: 0,
    usedAtlasPixels: 0,
    noisyTextureIds: [],
  },
});

const missingTargets = (pass: RasterPass): readonly string[] => {
  const targets: string[] = [];
  for (const [index, binding] of pass.faces.entries()) {
    if (pass.covered[index] === 0) targets.push(`${binding.nodeId}.${binding.direction}`);
    if (targets.length === 8) break;
  }
  return targets;
};

export const analyzeRasterStats = (
  scene: AuditSceneGeometry,
  textures: Readonly<Record<string, TextureAsset>>,
): AuditRasterStats => {
  const pass = createRasterPass(scene.enabledFaces);
  const groups = groupFaceIndices(scene.enabledFaces);
  // Canonical texture order fixes floating-point reduction order across equivalent texture records.
  for (const texture of Object.values(textures).sort((a, b) => compareText(a.id, b.id))) {
    sampleTexture(texture, groups.get(texture.id) ?? [], pass);
  }
  const { acc, totals } = pass;
  const missingFaceTargets = missingTargets(pass);
  const [lumP10, lumP90] = lumaPercentiles(acc.lumaVisits);
  const upMean = acc.topCount > 0 ? acc.topSum / acc.topCount : 0;
  const downMean = acc.botCount > 0 ? acc.botSum / acc.botCount : 0;
  const ppuStats = finalizePpuStats(acc.ppuSamples);
  return {
    allFacesCovered: scene.enabledFaces.length > 0 && missingFaceTargets.length === 0,
    missingFaceTargets,
    isolatedNoiseRate: totals.eligible > 0 ? totals.isolated / totals.eligible : 0,
    noisyTextureIds: totals.noisyTextureIds.sort(),
    atlasUtilization: totals.atlasPixels > 0 ? totals.usedAtlasPixels / totals.atlasPixels : 0,
    lumP10,
    lumP90,
    lumRange: Math.max(0, lumP90 - lumP10),
    upDownContrast: acc.topCount > 0 && acc.botCount > 0 ? upMean - downMean : 0,
    ...ppuStats,
    highFreqClutterRate: acc.adjPairs > 0 ? acc.harshPairs / acc.adjPairs : 0,
    checkerRate: acc.checkerEligible > 0 ? acc.checkerHits / acc.checkerEligible : 0,
    paletteHarmonyScore: paletteHarmonyScore(acc),
  };
};
