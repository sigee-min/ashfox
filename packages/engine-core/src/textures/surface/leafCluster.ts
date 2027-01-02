import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import { STOCK_ART_TARGETS } from '../../../../library/sdk/spec/artDirection';
import type { SurfaceTilePx } from '../../../../library/sdk/spec/surface';
import type { RecordEntry } from '../../project/stdlib/records';
import { weightedSrgbLuminance } from '../color';
import { linearToSrgbByte, srgbFromHex, toLinear } from '../colorSpace';
import type { LinearTriple } from '../procedural/contract';
import { visitNearest } from '../procedural/cutout';
import {
  clampDryReflectance,
  clampDryRoughness,
  isDryNonmetal,
  sampleRamp,
} from './materials/shared';
import { sampleLeafBlade } from './leafShapes';

type LeafCluster = RecordEntry<'leaf_cluster'>['value'];

interface LeafCanvas {
  readonly size: number;
  readonly blossom: boolean;
  readonly dry: boolean;
  readonly rgba: Uint8Array;
  readonly normals: Float32Array;
  readonly ao: Float32Array;
  readonly roughness: Float32Array;
  readonly zBuf: Float32Array;
}

interface ShootSeg {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

const nextRand = (state: { s: number }): number => {
  state.s = (state.s + 0x6d2b79f5) | 0;
  let t = Math.imul(state.s ^ (state.s >>> 15), 1 | state.s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const toLinearHex = (hex: string): LinearTriple => toLinear(srgbFromHex(hex));

// Scale the whole blade colour to preserve the hue of shaded greens.
const leafReflectance = (rgb: LinearTriple): LinearTriple => {
  const y = weightedSrgbLuminance(rgb[0], rgb[1], rgb[2]);
  if (!y) return clampDryReflectance(rgb);
  const gain = Math.min(
    STOCK_ART_TARGETS.nonmetalAlbedoMax / Math.max(...rgb),
    Math.max(1, STOCK_ART_TARGETS.nonmetalAlbedoMin / y),
  );
  return gain === 1 ? rgb : [rgb[0] * gain, rgb[1] * gain, rgb[2] * gain];
};

const writeTexel = (
  c: LeafCanvas,
  idx: number,
  color: LinearTriple,
  depth: number,
  ao: number,
  rough: number,
  nx = 0,
  ny = 0,
): void => {
  const o4 = idx * 4;
  const rgb = c.blossom ? clampDryReflectance(color) : leafReflectance(color);
  const nz = 1 / Math.hypot(nx, ny, 1);
  c.normals[idx * 3] = nx * nz;
  c.normals[idx * 3 + 1] = ny * nz;
  c.normals[idx * 3 + 2] = nz;
  c.rgba[o4] = linearToSrgbByte(rgb[0]);
  c.rgba[o4 + 1] = linearToSrgbByte(rgb[1]);
  c.rgba[o4 + 2] = linearToSrgbByte(rgb[2]);
  c.rgba[o4 + 3] = 255;
  c.zBuf[idx] = depth;
  c.ao[idx] = clamp01(ao);
  c.roughness[idx] = c.dry ? clampDryRoughness(rough) : clamp01(rough);
};

const paintTwigs = (c: LeafCanvas, cluster: LeafCluster, shoots: readonly ShootSeg[]): void => {
  const bark = toLinearHex(cluster.twig_color ?? cluster.ramp[0]!);
  const shadow = toLinearHex(cluster.ramp[0]!);
  const twigRgb = bark.map((channel, i) => channel * 0.35 + shadow[i]! * 0.65);
  const rad = Math.max(0.5, c.size * 0.009);
  const { size } = c;
  for (let i = 0; i < shoots.length; i += 1) {
    const s = shoots[i]!;
    const dx = s.x1 - s.x0;
    const dy = s.y1 - s.y0;
    const lenSq = Math.max(1e-4, dx * dx + dy * dy);
    const radius = i % 3 === 0 ? rad * 1.2 : rad * 0.85;
    const depth = 0.08 + i * 0.004;
    const minX = Math.floor(Math.min(s.x0, s.x1) - radius - 1);
    const maxX = Math.ceil(Math.max(s.x0, s.x1) + radius + 1);
    const minY = Math.floor(Math.min(s.y0, s.y1) - radius - 1);
    const maxY = Math.ceil(Math.max(s.y0, s.y1) + radius + 1);
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const t = clamp01(((x - s.x0) * dx + (y - s.y0) * dy) / lenSq);
        const px = s.x0 + dx * t;
        const py = s.y0 + dy * t;
        const dist = Math.hypot(x - px, y - py);
        const rLocal = radius * (1 - 0.45 * t);
        if (dist > rLocal) continue;
        const idx = y * size + x;
        if (c.zBuf[idx]! > depth) continue;
        const shade = 0.88 + 0.12 * (1 - dist / Math.max(0.5, rLocal));
        writeTexel(
          c,
          idx,
          [twigRgb[0]! * shade, twigRgb[1]! * shade, twigRgb[2]! * shade],
          depth,
          0.46 + 0.16 * t,
          0.92,
        );
      }
    }
  }
};

const paintBladeRaster = (
  c: LeafCanvas,
  cluster: LeafCluster,
  ramp: readonly LinearTriple[],
  accentRamp: readonly LinearTriple[],
  cx: number,
  cy: number,
  angle: number,
  length: number,
  width: number,
  depth: number,
): void => {
  const { size } = c;
  const { shape } = cluster;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  // Project a folded blade in the same local frame that defines its silhouette.
  const tilt = shape === 'blossom' ? 0 : 1.15;
  const reach = Math.hypot(length, width) * 0.5 + 1;
  const minX = Math.max(0, Math.floor(cx - reach));
  const maxX = Math.min(size - 1, Math.ceil(cx + reach));
  const minY = Math.max(0, Math.floor(cy - reach));
  const maxY = Math.min(size - 1, Math.ceil(cy + reach));
  const invLength = 1 / length;
  const invHalfWidth = 2 / width;
  const rBase = cluster.roughness.base;
  const rFromH = cluster.roughness.from_height;
  const isBlossom = shape === 'blossom' && accentRamp.length >= 2;
  const rampMax = ramp.length - 1;
  const rampLoMax = ramp.length - 2;
  // Recessed shoots use the shaded stops even at their tips.
  const light = smoothstep(0.22, 0.96, depth - 0.35 * (cy / size - 0.5));
  const hit = { inside: false, edge: 0, cross: 0, along: 0, vein: 0 };
  for (let y = minY; y <= maxY; y += 1) {
    const dy = y - cy;
    const rowOff = y * size;
    const uBase = dy * sin * invLength + 0.5;
    const vBase = dy * cos * invHalfWidth;
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x - cx;
      sampleLeafBlade(shape, dx * cos * invLength + uBase, -dx * sin * invHalfWidth + vBase, hit);
      if (!hit.inside) continue;
      const idx = rowOff + x;
      const prevZ = c.zBuf[idx]!;
      const localDepth = clamp01(depth + hit.edge * 0.055 + hit.vein * 0.025);
      if (prevZ >= localDepth) continue;
      // A stepped rim separates overlapping leaves without baking a lighting direction.
      const overlapDark = hit.edge < 0.15 && prevZ >= 0 ? 0.74 : 1;
      const t =
        clamp01(
          light * (0.45 + hit.along * 0.29) +
            hit.along * 0.16 +
            hit.vein * 0.14 +
            (hit.edge < 0.17 ? 0.08 : 0),
        ) * rampMax;
      const lo = Math.min(Math.floor(t), rampLoMax);
      const f = Math.round((t - lo) * 4) / 4;
      const ra = ramp[lo]!;
      const rb = ramp[lo + 1]!;
      let r = ra[0] + (rb[0] - ra[0]) * f;
      let g = ra[1] + (rb[1] - ra[1]) * f;
      let b = ra[2] + (rb[2] - ra[2]) * f;
      if (isBlossom && hit.edge > 0.58) {
        const edgeMix = smoothstep(0.58, 0.92, hit.edge);
        const acc = sampleRamp(accentRamp, (hit.edge - 0.58) / 0.42);
        r += (acc[0] - r) * edgeMix;
        g += (acc[1] - g) * edgeMix;
        b += (acc[2] - b) * edgeMix;
      }
      const fold = hit.cross * 0.7;
      writeTexel(
        c,
        idx,
        [r * overlapDark, g * overlapDark, b * overlapDark],
        localDepth,
        0.35 + 0.65 * light * (0.52 + 0.48 * hit.along),
        rBase + rFromH * localDepth + hit.vein * 0.04,
        tilt * (cos - fold * sin),
        -tilt * (sin + fold * cos),
      );
    }
  }
};

const paintBlades = (
  c: LeafCanvas,
  cluster: LeafCluster,
  ramp: readonly LinearTriple[],
  accentRamp: readonly LinearTriple[],
  rng: { s: number },
): void => {
  const { size } = c;
  const count = Math.round(7 + 2 * cluster.density);
  const spread = ['blossom', 'palmate', 'fan'].includes(cluster.shape) ? 1.52 : 1;
  const shoots: ShootSeg[] = [{ x0: size * 0.5, y0: size * 0.96, x1: size * 0.5, y1: size * 0.3 }];
  for (let i = 0; i < count; i++) {
    const tip = i === count - 1;
    const side = i % 2 ? 1 : -1;
    const angle = -Math.PI / 2 + (tip ? 0 : side * (1.16 + 0.22 * nextRand(rng)));
    const length = size * (tip ? 0.26 : 0.408 + 0.018 * nextRand(rng)) * cluster.leaf_scale;
    const width = size * (tip ? 0.22 : 0.142 + 0.009 * nextRand(rng)) * cluster.leaf_scale * spread;
    const y0 = size * (tip ? 0.3 + 0.02 : 0.91 - (0.55 * i) / (count - 2));
    const x0 = size * 0.5;
    const x1 = x0 + 0.039 * size * Math.cos(angle),
      y1 = y0 + 0.039 * size * Math.sin(angle);
    shoots.push({ x0, y0, x1, y1 });
    paintBladeRaster(
      c,
      cluster,
      ramp,
      accentRamp,
      x1 + length * 0.47 * Math.cos(angle),
      y1 + length * 0.47 * Math.sin(angle),
      angle,
      length,
      width,
      tip ? 0.69 : i % 4 === 1 ? 0.3 : 0.54 + 0.32 * nextRand(rng),
    );
  }
  paintTwigs(c, cluster, shoots);
};

const paintBerry = (
  c: LeafCanvas,
  bx: number,
  by: number,
  r: number,
  ramp: readonly LinearTriple[],
): void => {
  const n = c.size;
  for (let y = Math.floor(by - r - 1); y <= Math.ceil(by + r + 1); y += 1) {
    for (let x = Math.floor(bx - r - 1); x <= Math.ceil(bx + r + 1); x += 1) {
      const dx = (x - bx) / r;
      const dy = (y - by) / r;
      const d2 = dx * dx + dy * dy;
      if (d2 > 1) continue;
      const nz = Math.sqrt(Math.max(0.05, 1 - d2));
      const rgb = sampleRamp(ramp, clamp01(0.28 + nz * 0.55 - dy * 0.25 - dx * 0.15));
      writeTexel(c, y * n + x, rgb, 0.98, 0.78 + 0.22 * nz, 0.36);
    }
  }
};

const paintAccents = (
  c: LeafCanvas,
  accent: LeafCluster['accent'],
  ramp: readonly LinearTriple[],
  rng: { s: number },
): void => {
  if (ramp.length < 2) return;
  const n = c.size;
  if (accent === 'berry') {
    for (let g = 0; g < 2; g += 1) {
      const gx = (0.5 + (nextRand(rng) - 0.5) * 0.06) * n;
      const gy = (0.44 + g * 0.29) * n;
      const berries = 2 + Math.floor(nextRand(rng) * 2);
      for (let b = 0; b < berries; b += 1) {
        const r = n * (0.032 + nextRand(rng) * 0.012);
        paintBerry(
          c,
          gx + (nextRand(rng) - 0.5) * r * 2.4,
          gy + (nextRand(rng) - 0.5) * r * 2.4,
          r,
          ramp,
        );
      }
    }
    return;
  }
  if (accent !== 'snow') return;
  for (let y = 0; y < n; y += 1) {
    const vNorm = y / n;
    for (let x = 0; x < n; x += 1) {
      const idx = y * n + x;
      if (c.rgba[idx * 4 + 3] === 0) continue;
      const depth = c.zBuf[idx]!;
      // Subtle frost dusting on top-facing outer tips instead of opaque white rosettes.
      const capBias = (1 - vNorm) * 0.28 + depth * 0.72;
      if (capBias < 0.8 + (nextRand(rng) - 0.5) * 0.1) continue;
      writeTexel(
        c,
        idx,
        sampleRamp(ramp, clamp01((capBias - 0.76) * 3.0)),
        Math.min(1, depth + 0.04),
        0.92,
        0.64,
      );
    }
  }
};

/**
 * Deterministically bakes a species-specific 128px (or requested SurfaceTilePx) botanical leaf
 * cluster texture with albedo, binary cutout alpha, analytic tangent-space normals, cavity AO,
 * and per-texel roughness. All channels are dilated across transparent pixels for clean mips.
 */
export const bakeLeafCluster = (cluster: LeafCluster, size: SurfaceTilePx) => {
  const rng = { s: (cluster.seed | 0) ^ 0x4b1d92f3 };
  const ramp = cluster.ramp.map(toLinearHex);
  const accentRamp = cluster.accent_ramp.map(toLinearHex);
  const n = size * size;
  const normals = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) normals[i * 3 + 2] = 1;
  const c: LeafCanvas = {
    blossom: cluster.shape === 'blossom',
    dry: isDryNonmetal(cluster.metallic, cluster.roughness.base),
    size,
    rgba: new Uint8Array(n * 4),
    normals,
    ao: new Float32Array(n).fill(1),
    roughness: new Float32Array(n).fill(cluster.roughness.base),
    zBuf: new Float32Array(n).fill(-1),
  };
  paintBlades(c, cluster, ramp, accentRamp, rng);
  paintAccents(c, cluster.accent, accentRamp, rng);
  const any = visitNearest(
    size,
    size,
    (i) => c.rgba[i * 4 + 3]! > 0,
    (i, nearest) => {
      c.rgba[i * 4] = c.rgba[nearest * 4]!;
      c.rgba[i * 4 + 1] = c.rgba[nearest * 4 + 1]!;
      c.rgba[i * 4 + 2] = c.rgba[nearest * 4 + 2]!;
      c.ao[i] = c.ao[nearest]!;
      c.roughness[i] = c.roughness[nearest]!;
      c.zBuf[i] = c.zBuf[nearest]!;
      normals.copyWithin(i * 3, nearest * 3, nearest * 3 + 3);
    },
  );
  if (!any) c.zBuf.fill(0);
  // Petal shading is authored directly into the blossom ramp.
  if (c.blossom) c.ao.fill(1);
  const reliefDepthM = cluster.relief;
  for (let i = 0; i < n; i += 1) c.zBuf[i] = c.zBuf[i]! * reliefDepthM;
  return {
    size,
    rgba: c.rgba,
    height: c.zBuf,
    roughness: c.roughness,
    ao: c.ao,
    basinPotential: new Float32Array(n),
    normals,
    metallic: cluster.metallic,
    reliefDepthM,
    regions: new Array<string>(n).fill('leaf'),
    authored: { height: true, roughness: true },
  };
};
