import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import { ART_DIRECTION_BOUNDS } from '../../../../library/sdk/spec/artDirection';
import type { SurfaceTilePx } from '../../../../library/sdk/spec/surface';
import type { RecordEntry } from '../../project/stdlib/records';
import { linearChannelToSrgb, srgbFromHex, toLinear } from '../colorSpace';
import type { LinearTriple } from '../procedural/contract';
import { visitNearest } from '../procedural/cutout';
import { sampleLeafBlade, type LeafShapeKind } from './leafShapes';

type LeafCluster = RecordEntry<'leaf_cluster'>['value'];

interface LeafCanvas {
  readonly size: number;
  readonly rgba: Uint8Array;
  readonly height: Float32Array;
  readonly ao: Float32Array;
  readonly roughness: Float32Array;
  readonly normals: Float32Array;
  readonly zBuf: Float32Array;
}

interface ShootSeg {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly angle: number;
}

const wrapCoord = (v: number, size: number): number => {
  const m = v % size;
  return m < 0 ? m + size : m;
};

const nextRand = (state: { s: number }): number => {
  state.s = (state.s + 0x6d2b79f5) | 0;
  let t = Math.imul(state.s ^ (state.s >>> 15), 1 | state.s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const toLinearHex = (hex: string): LinearTriple => toLinear(srgbFromHex(hex));

const encodeSrgbByte = (linear: number): number =>
  Math.round(linearChannelToSrgb(clamp01(linear)) * 255);

const sampleRamp = (ramp: readonly LinearTriple[], t: number): LinearTriple => {
  const pos = clamp01(t) * (ramp.length - 1);
  const lo = Math.min(Math.floor(pos), ramp.length - 2);
  const f = pos - lo;
  const a = ramp[lo]!;
  const b = ramp[lo + 1]!;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
};

const clampNonmetal = (v: number): number =>
  v < ART_DIRECTION_BOUNDS.nonmetalAlbedoMin
    ? ART_DIRECTION_BOUNDS.nonmetalAlbedoMin
    : v > ART_DIRECTION_BOUNDS.nonmetalAlbedoMax
      ? ART_DIRECTION_BOUNDS.nonmetalAlbedoMax
      : v;

const clampDryRough = (v: number): number =>
  v < ART_DIRECTION_BOUNDS.dryRoughnessMin
    ? ART_DIRECTION_BOUNDS.dryRoughnessMin
    : v > ART_DIRECTION_BOUNDS.dryRoughnessMax
      ? ART_DIRECTION_BOUNDS.dryRoughnessMax
      : v;

const writeTexelRgb = (
  c: LeafCanvas,
  idx: number,
  r: number,
  g: number,
  b: number,
  depth: number,
  ao: number,
  rough: number,
  nx: number,
  ny: number,
  nz: number,
): void => {
  const len = Math.hypot(nx, ny, nz) || 1;
  const o4 = idx * 4;
  c.rgba[o4] = encodeSrgbByte(clampNonmetal(r));
  c.rgba[o4 + 1] = encodeSrgbByte(clampNonmetal(g));
  c.rgba[o4 + 2] = encodeSrgbByte(clampNonmetal(b));
  c.rgba[o4 + 3] = 255;
  c.zBuf[idx] = depth;
  c.height[idx] = depth;
  c.ao[idx] = ao < 0 ? 0 : ao > 1 ? 1 : ao;
  c.roughness[idx] = clampDryRough(rough);
  const o3 = idx * 3;
  const nxx = nx / len;
  const nyy = ny / len;
  const nzz = nz / len;
  if (nzz >= 0.35) {
    c.normals[o3] = nxx;
    c.normals[o3 + 1] = nyy;
    c.normals[o3 + 2] = nzz;
  } else {
    const renorm = Math.hypot(nxx, nyy, 0.35) || 1;
    c.normals[o3] = nxx / renorm;
    c.normals[o3 + 1] = nyy / renorm;
    c.normals[o3 + 2] = 0.35 / renorm;
  }
};

const writeTexel = (
  c: LeafCanvas,
  idx: number,
  rgb: LinearTriple,
  depth: number,
  ao: number,
  rough: number,
  nx: number,
  ny: number,
  nz: number,
): void => writeTexelRgb(c, idx, rgb[0], rgb[1], rgb[2], depth, ao, rough, nx, ny, nz);

const BLADE_DIMS: Readonly<Record<string, readonly [number, number]>> = {
  ovate: [1.05, 0.72],
  lobed: [1.18, 0.82],
  cordate: [1.04, 0.9],
  lanceolate: [1.28, 0.56],
  vine: [1.28, 0.58],
  needle: [1.62, 0.66],
  scale: [1.52, 0.74],
  frond: [1.75, 0.92],
  bipinnate: [1.55, 0.8],
  blossom: [0.98, 0.98],
  palmate: [1.08, 1.06],
  fan: [1.08, 1.06],
};

// Base blade counts calibrated for full-tile seamless Fancy Leaves (20-35% open cutout pores).
const BLADE_COUNTS: Readonly<Record<string, number>> = {
  frond: 54,
  lanceolate: 82,
  vine: 88,
  ovate: 108,
  cordate: 56,
  lobed: 82,
  palmate: 84,
  fan: 96,
  bipinnate: 112,
  blossom: 90,
  needle: 82,
  scale: 66,
};

/** Generates a full-tile branching twig skeleton that wraps seamlessly across voxel edges. */
const buildBranchShoots = (
  size: number,
  shape: LeafShapeKind,
  rng: { s: number },
): readonly ShootSeg[] => {
  const segs: ShootSeg[] = [];
  if (shape === 'lanceolate' || shape === 'vine') {
    for (let i = 0; i < 8; i += 1) {
      const x0 = ((i + 0.5) / 8) * size + (nextRand(rng) - 0.5) * size * 0.08;
      const y0 = nextRand(rng) * size * 0.25;
      const len = size * (0.68 + nextRand(rng) * 0.28);
      const ang = Math.PI * 0.5 + (nextRand(rng) - 0.5) * 0.34;
      segs.push({ x0, y0, x1: x0 + Math.cos(ang) * len, y1: y0 + Math.sin(ang) * len, angle: ang });
    }
    return segs;
  }
  const stemCount = shape === 'frond' ? 10 : 8;
  for (let i = 0; i < stemCount; i += 1) {
    const col = i % 4;
    const row = Math.floor(i / 4);
    const x0 = ((col + 0.15 + nextRand(rng) * 0.7) / 4) * size;
    const y0 = ((row + 0.15 + nextRand(rng) * 0.7) / Math.ceil(stemCount / 4)) * size;
    const ang =
      shape === 'scale'
        ? -Math.PI * 0.5 + (nextRand(rng) - 0.5) * 1.15
        : nextRand(rng) * Math.PI * 2;
    const len = size * (0.34 + nextRand(rng) * 0.22);
    segs.push({ x0, y0, x1: x0 + Math.cos(ang) * len, y1: y0 + Math.sin(ang) * len, angle: ang });
  }
  return segs;
};

const paintTwigs = (c: LeafCanvas, cluster: LeafCluster, shoots: readonly ShootSeg[]): void => {
  const twigRgb = toLinearHex(cluster.twig_color ?? '#433324');
  const rad = Math.max(0.9, c.size * 0.0085);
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
      const wy = wrapCoord(y, size);
      for (let x = minX; x <= maxX; x += 1) {
        const t = clamp01(((x - s.x0) * dx + (y - s.y0) * dy) / lenSq);
        const px = s.x0 + dx * t;
        const py = s.y0 + dy * t;
        const dist = Math.hypot(x - px, y - py);
        const rLocal = radius * (1 - 0.45 * t);
        if (dist > rLocal) continue;
        const idx = wy * size + wrapCoord(x, size);
        if (c.zBuf[idx]! > depth) continue;
        const shade = 0.88 + 0.12 * (1 - dist / Math.max(0.5, rLocal));
        writeTexel(
          c,
          idx,
          [twigRgb[0] * shade, twigRgb[1] * shade, twigRgb[2] * shade],
          depth,
          0.46 + 0.16 * t,
          0.92,
          (x - px) * 0.35,
          -(y - py) * 0.35,
          0.88,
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
  shade: number,
  tiltX: number,
  tiltY: number,
): void => {
  const { size } = c;
  const { shape } = cluster;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const reach = Math.hypot(length, width) + 2;
  const minX = Math.floor(cx - reach);
  const maxX = Math.ceil(cx + reach);
  const minY = Math.floor(cy - reach);
  const maxY = Math.ceil(cy + reach);
  const invLength = 1 / length;
  const invHalfWidth = 2 / width;
  const rBase = cluster.roughness.base;
  const rFromH = cluster.roughness.from_height;
  const isBlossom = shape === 'blossom' && accentRamp.length >= 2;
  const rampMax = ramp.length - 1;
  const rampLoMax = ramp.length - 2;
  // Keep canopy value groups restrained; interior occlusion lives in baked AO.
  const shadeBase = 0.5 + shade * 0.2;
  const hit = { inside: false, edge: 0, cross: 0, along: 0, vein: 0 };
  for (let y = minY; y <= maxY; y += 1) {
    const dy = y - cy;
    const rowOff = wrapCoord(y, size) * size;
    const uBase = dy * sin * invLength + 0.14;
    const vBase = dy * cos * invHalfWidth;
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x - cx;
      sampleLeafBlade(shape, dx * cos * invLength + uBase, -dx * sin * invHalfWidth + vBase, hit);
      if (!hit.inside) continue;
      const idx = rowOff + wrapCoord(x, size);
      const prevZ = c.zBuf[idx]!;
      const localDepth = clamp01(depth + hit.edge * 0.055 + hit.vein * 0.025);
      if (prevZ >= localDepth) continue;
      const overlapDark = prevZ >= 0 ? 0.94 : 1;
      const t =
        clamp01(shadeBase + hit.along * 0.12 + hit.vein * 0.08 + localDepth * 0.08) * rampMax;
      const lo = Math.min(Math.floor(t), rampLoMax);
      const f = t - lo;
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
      const cupX = hit.cross * 0.48;
      const cupY = (hit.along - 0.5) * 0.24 + hit.vein * 0.22;
      writeTexelRgb(
        c,
        idx,
        r * overlapDark,
        g * overlapDark,
        b * overlapDark,
        localDepth,
        0.46 + 0.54 * localDepth - (prevZ >= 0 ? 0.08 : 0),
        rBase + rFromH * localDepth + hit.vein * 0.04,
        tiltX + cupX * -sin + cupY * cos,
        -(tiltY + cupX * cos + cupY * sin),
        0.84,
      );
    }
  }
};

const sampleBladeAngle = (
  shape: LeafShapeKind,
  shootAngle: number,
  side: number,
  rng: { s: number },
): number => {
  if (shape === 'lanceolate' || shape === 'vine') {
    return Math.PI * 0.5 + (nextRand(rng) - 0.5) * 0.62;
  }
  if (shape === 'scale') return shootAngle + (nextRand(rng) - 0.5) * 0.55;
  if (shape === 'frond') return shootAngle + (nextRand(rng) - 0.5) * 0.85;
  if (shape === 'needle') return shootAngle + side * 0.52 + (nextRand(rng) - 0.5) * 0.72;
  if (shape === 'bipinnate')
    return (nextRand(rng) < 0.5 ? 0 : Math.PI) + (nextRand(rng) - 0.5) * 0.6;
  return nextRand(rng) < 0.5
    ? shootAngle + side * 0.65 + (nextRand(rng) - 0.5) * 0.9
    : nextRand(rng) * Math.PI * 2;
};

const paintBlades = (
  c: LeafCanvas,
  cluster: LeafCluster,
  shoots: readonly ShootSeg[],
  ramp: readonly LinearTriple[],
  accentRamp: readonly LinearTriple[],
  rng: { s: number },
): void => {
  const { size } = c;
  const { shape } = cluster;
  const base = size * 0.165 * cluster.leaf_scale;
  const [lm, wm] = BLADE_DIMS[shape] ?? [1.04, 0.78];
  const baseLen = base * lm;
  const baseWid = base * wm;
  const densityGain = 0.55 + cluster.density * 0.78;
  const count = Math.max(16, Math.round((BLADE_COUNTS[shape] ?? 112) * densityGain));
  // Stratified toroidal cells eliminate clumping gaps and blank square corners while keeping
  // organic 20-35% see-through cutout pores distributed across every face.
  const gridN = Math.max(3, Math.ceil(Math.sqrt(count)));
  const cell = size / gridN;
  const perm = Array.from({ length: gridN * gridN }, (_, i) => i);
  for (let i = perm.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand(rng) * (i + 1));
    [perm[i], perm[j]] = [perm[j]!, perm[i]!];
  }
  for (let i = 0; i < count; i += 1) {
    const slot = perm[i % perm.length]!;
    const gx = slot % gridN;
    const gy = Math.floor(slot / gridN);
    const seg = shoots[i % shoots.length]!;
    const jitter = 0.14 + nextRand(rng) * 0.72;
    const jitterY = 0.14 + nextRand(rng) * 0.72;
    const px = wrapCoord((gx + jitter) * cell, size);
    const py = wrapCoord((gy + jitterY) * cell, size);
    const side = i % 2 === 0 ? 1 : -1;
    const angle = sampleBladeAngle(shape, seg.angle, side, rng);
    const sizeVar = 0.8 + nextRand(rng) * 0.4;
    const tier = i / count;
    paintBladeRaster(
      c,
      cluster,
      ramp,
      accentRamp,
      px,
      py,
      angle,
      baseLen * sizeVar,
      baseWid * sizeVar,
      0.1 + tier * 0.84,
      clamp01(0.2 + tier * 0.76 + (nextRand(rng) - 0.5) * 0.2),
      (nextRand(rng) - 0.5) * 0.48,
      (nextRand(rng) - 0.5) * 0.48,
    );
  }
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
    const wy = wrapCoord(y, n);
    for (let x = Math.floor(bx - r - 1); x <= Math.ceil(bx + r + 1); x += 1) {
      const dx = (x - bx) / r;
      const dy = (y - by) / r;
      const d2 = dx * dx + dy * dy;
      if (d2 > 1) continue;
      const nz = Math.sqrt(Math.max(0.05, 1 - d2));
      const rgb = sampleRamp(ramp, clamp01(0.28 + nz * 0.55 - dy * 0.25 - dx * 0.15));
      writeTexel(
        c,
        wy * n + wrapCoord(x, n),
        rgb,
        0.98,
        0.78 + 0.22 * nz,
        0.36,
        dx * 0.72,
        -dy * 0.72,
        nz,
      );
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
    for (let g = 0; g < 6; g += 1) {
      const gx = nextRand(rng) * n;
      const gy = nextRand(rng) * n;
      const berries = 2 + Math.floor(nextRand(rng) * 2);
      for (let b = 0; b < berries; b += 1) {
        const r = Math.max(2.3, n * (0.022 + nextRand(rng) * 0.008));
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
        0,
        0.25,
        0.96,
      );
    }
  }
};

/**
 * Deterministically bakes a species-specific 128px (or requested SurfaceTilePx) botanical leaf
 * cluster texture with albedo, binary cutout alpha, analytic tangent-space normals, cavity AO,
 * and per-texel roughness. All channels are dilated across transparent pixels for clean mips.
 */
export const bakeLeafCluster = (cluster: LeafCluster, size: SurfaceTilePx, heightScale = 1) => {
  const rng = { s: (cluster.seed | 0) ^ 0x4b1d92f3 };
  const ramp = cluster.ramp.map(toLinearHex);
  const accentRamp = cluster.accent_ramp.map(toLinearHex);
  const n = size * size;
  const normals = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) normals[i * 3 + 2] = 1;
  const c: LeafCanvas = {
    size,
    rgba: new Uint8Array(n * 4),
    height: new Float32Array(n),
    ao: new Float32Array(n).fill(1),
    roughness: new Float32Array(n).fill(0.82),
    normals,
    zBuf: new Float32Array(n).fill(-1),
  };
  const shoots = buildBranchShoots(size, cluster.shape, rng);
  paintTwigs(c, cluster, shoots);
  paintBlades(c, cluster, shoots, ramp, accentRamp, rng);
  paintAccents(c, cluster.accent, accentRamp, rng);
  const any = visitNearest(
    size,
    (i) => c.rgba[i * 4 + 3]! > 0,
    (i, nearest) => {
      c.rgba[i * 4] = c.rgba[nearest * 4]!;
      c.rgba[i * 4 + 1] = c.rgba[nearest * 4 + 1]!;
      c.rgba[i * 4 + 2] = c.rgba[nearest * 4 + 2]!;
      c.ao[i] = c.ao[nearest]!;
      c.roughness[i] = c.roughness[nearest]!;
      c.height[i] = c.height[nearest]!;
      c.normals[i * 3] = c.normals[nearest * 3]!;
      c.normals[i * 3 + 1] = c.normals[nearest * 3 + 1]!;
      c.normals[i * 3 + 2] = c.normals[nearest * 3 + 2]!;
    },
  );
  if (!any) c.rgba.fill(0);
  const reliefDepthM = cluster.relief * heightScale;
  for (let i = 0; i < n; i += 1) c.height[i] = c.height[i]! * reliefDepthM;
  return {
    size,
    rgba: c.rgba,
    height: c.height,
    roughness: c.roughness,
    ao: c.ao,
    basinPotential: new Float32Array(n),
    normals: c.normals,
    metallic: cluster.metallic,
    reliefDepthM,
    regions: new Array<string>(n).fill('leaf'),
    authored: { height: true, roughness: true },
  };
};
