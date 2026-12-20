import { clamp01, smoothstep } from '@ashfox/internal-contracts';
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

/**
 * Clean transparent border margin (`8px` on a `128px` tile) so every species silhouette ends
 * strictly in leaf tips inside the tile across mip levels 0..3 with zero straight card edges.
 */
const safeMargin = (size: number): number => Math.max(2, Math.round(size * 0.065));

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
  c.rgba[o4] = encodeSrgbByte(r);
  c.rgba[o4 + 1] = encodeSrgbByte(g);
  c.rgba[o4 + 2] = encodeSrgbByte(b);
  c.rgba[o4 + 3] = 255;
  c.zBuf[idx] = depth;
  c.height[idx] = depth;
  c.ao[idx] = ao < 0 ? 0 : ao > 1 ? 1 : ao;
  c.roughness[idx] = rough < 0 ? 0 : rough > 1 ? 1 : rough;
  const o3 = idx * 3;
  c.normals[o3] = nx / len;
  c.normals[o3 + 1] = ny / len;
  const nzz = nz / len;
  c.normals[o3 + 2] = nzz > 0.35 ? nzz : 0.35;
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
  ovate: [0.92, 0.62],
  lobed: [1.15, 0.78],
  cordate: [1.0, 0.86],
  lanceolate: [1.2, 0.4],
  vine: [1.2, 0.4],
  needle: [1.65, 0.5],
  scale: [1.56, 0.6],
  frond: [2.15, 0.8],
  bipinnate: [1.52, 0.68],
  blossom: [0.9, 0.9],
  palmate: [1.04, 1.02],
  fan: [1.04, 1.02],
};

const BLADE_COUNTS: Readonly<Record<string, number>> = {
  frond: 26,
  lanceolate: 112,
  vine: 112,
  ovate: 120,
  blossom: 122,
  needle: 88,
  scale: 88,
};

/** Generates a forked multi-quadrant branching twig skeleton recessed well inside the safe envelope. */
const buildBranchShoots = (
  size: number,
  shape: LeafShapeKind,
  rng: { s: number },
): readonly ShootSeg[] => {
  const half = size * 0.5;
  const margin = safeMargin(size);
  const segs: ShootSeg[] = [];
  if (shape === 'lanceolate' || shape === 'vine') {
    segs.push({
      x0: half - size * 0.24,
      y0: margin + size * 0.22,
      x1: half + size * 0.24,
      y1: margin + size * 0.2,
      angle: 0,
    });
    for (let i = 0; i < 7; i += 1) {
      const frac = (i + 0.5) / 7 - 0.5;
      const arch = Math.abs(frac) * 2;
      const x0 = half + frac * size * 0.56 + (nextRand(rng) - 0.5) * size * 0.03;
      const y0 = margin + size * (0.09 + arch * 0.15 + nextRand(rng) * 0.04);
      const x1 = x0 + (nextRand(rng) - 0.5) * size * 0.08;
      const y1 = size - margin - size * (0.12 + arch * 0.16 + nextRand(rng) * 0.05);
      segs.push({ x0, y0, x1, y1, angle: Math.atan2(y1 - y0, x1 - x0) });
    }
    return segs;
  }
  if (shape === 'scale') {
    const baseY = size * 0.81;
    segs.push({
      x0: half,
      y0: baseY,
      x1: half + (nextRand(rng) - 0.5) * size * 0.03,
      y1: size * 0.16,
      angle: -Math.PI * 0.5,
    });
    for (let i = 0; i < 8; i += 1) {
      const t = 0.08 + (i / 7) * 0.68;
      const bx = half + (nextRand(rng) - 0.5) * size * 0.03;
      const by = baseY - t * size * 0.52;
      const spread = 0.32 + (1 - t) * 0.36 + nextRand(rng) * 0.12;
      const ang = -Math.PI * 0.5 + (i % 2 === 0 ? 1 : -1) * spread;
      const len = size * (0.32 - t * 0.15 + nextRand(rng) * 0.04);
      segs.push({
        x0: bx,
        y0: by,
        x1: bx + Math.cos(ang) * len,
        y1: by + Math.sin(ang) * len,
        angle: ang,
      });
    }
    return segs;
  }
  if (shape === 'frond') {
    const hubX = half + (nextRand(rng) - 0.5) * size * 0.05;
    const hubY = half + (nextRand(rng) - 0.5) * size * 0.05;
    const baseA = nextRand(rng) * Math.PI * 2;
    for (let i = 0; i < 8; i += 1) {
      const ang = baseA + (i / 8) * Math.PI * 2 + (nextRand(rng) - 0.5) * 0.24;
      const len = size * (0.24 + nextRand(rng) * 0.07);
      segs.push({
        x0: hubX,
        y0: hubY,
        x1: hubX + Math.cos(ang) * len,
        y1: hubY + Math.sin(ang) * len,
        angle: ang,
      });
    }
    return segs;
  }
  const mainAngle = -Math.PI * 0.25 + (nextRand(rng) - 0.5) * 1.4;
  const reach = size * (shape === 'needle' ? 0.31 : 0.33);
  const ca = Math.cos(mainAngle);
  const sa = Math.sin(mainAngle);
  const x0 = half - ca * reach;
  const y0 = half - sa * reach;
  const x1 = half + ca * reach;
  const y1 = half + sa * reach;
  segs.push({ x0, y0, x1, y1, angle: mainAngle });
  const spread = shape === 'needle' ? 0.62 : 0.92;
  for (let i = 0; i < 8; i += 1) {
    const t = 0.08 + (i / 7) * 0.84;
    const bx = x0 + (x1 - x0) * t;
    const by = y0 + (y1 - y0) * t;
    const ang = mainAngle + (i % 2 === 0 ? 1 : -1) * (spread + nextRand(rng) * 0.34);
    const len = size * (0.25 + nextRand(rng) * 0.1) * (1 - Math.abs(t - 0.5) * 0.35);
    segs.push({
      x0: bx,
      y0: by,
      x1: bx + Math.cos(ang) * len,
      y1: by + Math.sin(ang) * len,
      angle: ang,
    });
  }
  return segs;
};

const paintTwigs = (c: LeafCanvas, cluster: LeafCluster, shoots: readonly ShootSeg[]): void => {
  const twigRgb = toLinearHex(cluster.twig_color ?? '#433324');
  const rad = Math.max(0.85, c.size * 0.0095);
  const pad = safeMargin(c.size) + 6;
  for (let i = 0; i < shoots.length; i += 1) {
    const s = shoots[i]!;
    const x0 = s.x0 + (s.x1 - s.x0) * 0.08;
    const y0 = s.y0 + (s.y1 - s.y0) * 0.08;
    const x1 = s.x0 + (s.x1 - s.x0) * 0.84;
    const y1 = s.y0 + (s.y1 - s.y0) * 0.84;
    const radius = i === 0 ? rad * 1.25 : rad * 0.85;
    const depth = 0.18 + i * 0.008;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const lenSq = Math.max(1e-4, dx * dx + dy * dy);
    const minX = Math.max(pad, Math.floor(Math.min(x0, x1) - radius - 1));
    const maxX = Math.min(c.size - 1 - pad, Math.ceil(Math.max(x0, x1) + radius + 1));
    const minY = Math.max(pad, Math.floor(Math.min(y0, y1) - radius - 1));
    const maxY = Math.min(c.size - 1 - pad, Math.ceil(Math.max(y0, y1) + radius + 1));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const t = clamp01(((x - x0) * dx + (y - y0) * dy) / lenSq);
        const px = x0 + dx * t;
        const py = y0 + dy * t;
        const dist = Math.hypot(x - px, y - py);
        const rLocal = radius * (1 - 0.45 * t);
        if (dist > rLocal) continue;
        const idx = y * c.size + x;
        if (c.zBuf[idx]! > depth) continue;
        const shade = 0.55 + 0.45 * (1 - dist / Math.max(0.5, rLocal));
        writeTexel(
          c,
          idx,
          [twigRgb[0] * shade, twigRgb[1] * shade, twigRgb[2] * shade],
          depth,
          0.5 + 0.16 * t,
          0.92,
          (x - px) * 0.35,
          -(y - py) * 0.35,
          0.88,
        );
      }
    }
  }
};

/**
 * Pulls a candidate blade radially inward (never box-clamping) so its full unclipped silhouette
 * lies strictly inside `[margin .. size - 1 - margin]` and terminates in natural leaf tips.
 */
const fitBladeInsideMargin = (
  cx: number,
  cy: number,
  angle: number,
  length: number,
  width: number,
  size: number,
  margin: number,
  rng: { s: number },
): readonly [number, number] | null => {
  const half = size * 0.5;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const offX = cos * 0.36 * length;
  const offY = sin * 0.36 * length;
  const hx = Math.abs(cos) * 0.54 * length + Math.abs(sin) * 0.52 * width + 1;
  const hy = Math.abs(sin) * 0.54 * length + Math.abs(cos) * 0.52 * width + 1;
  const minX = margin + hx;
  const maxX = size - 1 - margin - hx;
  const minY = margin + hy;
  const maxY = size - 1 - margin - hy;
  if (minX >= maxX || minY >= maxY) return null;
  const bx = cx + offX;
  const by = cy + offY;
  if (bx >= minX && bx <= maxX && by >= minY && by <= maxY) return [cx, cy];
  const dx = cx - half;
  const dy = cy - half;
  let t = 1;
  if (bx < minX && dx < -1e-4) t = Math.min(t, (minX - offX - half) / dx);
  if (bx > maxX && dx > 1e-4) t = Math.min(t, (maxX - offX - half) / dx);
  if (by < minY && dy < -1e-4) t = Math.min(t, (minY - offY - half) / dy);
  if (by > maxY && dy > 1e-4) t = Math.min(t, (maxY - offY - half) / dy);
  const shrink = clamp01(t) * (0.76 + nextRand(rng) * 0.22);
  const px = half + dx * shrink;
  const py = half + dy * shrink;
  const fbx = px + offX;
  const fby = py + offY;
  return fbx < minX || fbx > maxX || fby < minY || fby > maxY ? null : [px, py];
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
  margin: number,
): void => {
  const { size } = c;
  const { shape } = cluster;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const reach = Math.hypot(length, width) + 2;
  const minX = Math.max(margin, Math.floor(cx - reach));
  const maxX = Math.min(size - 1 - margin, Math.ceil(cx + reach));
  const minY = Math.max(margin, Math.floor(cy - reach));
  const maxY = Math.min(size - 1 - margin, Math.ceil(cy + reach));
  const invLength = 1 / length;
  const invHalfWidth = 2 / width;
  const rBase = cluster.roughness.base;
  const rFromH = cluster.roughness.from_height;
  const isBlossom = shape === 'blossom' && accentRamp.length >= 2;
  const rampMax = ramp.length - 1;
  const rampLoMax = ramp.length - 2;
  // Deeper interior blades sit in dark cavity shade while outer tips pop bright.
  const shadeBase = shade * 0.58;
  const hit = { inside: false, edge: 0, cross: 0, along: 0, vein: 0 };
  for (let y = minY; y <= maxY; y += 1) {
    const dy = y - cy;
    const rowOff = y * size;
    const uBase = dy * sin * invLength + 0.14;
    const vBase = dy * cos * invHalfWidth;
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x - cx;
      sampleLeafBlade(shape, dx * cos * invLength + uBase, -dx * sin * invHalfWidth + vBase, hit);
      if (!hit.inside) continue;
      const idx = rowOff + x;
      const prevZ = c.zBuf[idx]!;
      const localDepth = clamp01(depth + hit.edge * 0.055 + hit.vein * 0.025);
      if (prevZ >= localDepth) continue;
      const overlapDark = prevZ >= 0 ? 0.78 : 1;
      const t =
        clamp01(shadeBase + hit.along * 0.26 + hit.vein * 0.16 + localDepth * 0.12) * rampMax;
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
        0.42 + 0.58 * localDepth - (prevZ >= 0 ? 0.08 : 0),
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
  radialAngle: number,
  rng: { s: number },
): number => {
  const baseAngle =
    shape === 'frond' || shape === 'scale'
      ? shootAngle
      : nextRand(rng) < 0.62
        ? shootAngle + side * 0.62
        : radialAngle;
  if (shape === 'lanceolate' || shape === 'vine') {
    return Math.PI * 0.5 + (nextRand(rng) - 0.5) * 0.68;
  }
  if (shape === 'scale') return baseAngle + (nextRand(rng) - 0.5) * 0.45;
  if (shape === 'frond') return baseAngle + (nextRand(rng) - 0.5) * 0.32;
  if (shape === 'needle') return baseAngle + (nextRand(rng) - 0.5) * 0.68;
  if (shape === 'bipinnate')
    return (nextRand(rng) < 0.5 ? 0 : Math.PI) + (nextRand(rng) - 0.5) * 0.52;
  return baseAngle + (nextRand(rng) - 0.5) * 1.15;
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
  const base = size * 0.17 * cluster.leaf_scale;
  const [lm, wm] = BLADE_DIMS[shape] ?? [1.0, 0.74];
  const baseLen = base * lm;
  const baseWid = base * wm;
  const count = Math.round((BLADE_COUNTS[shape] ?? 82) + cluster.density * 46);
  const half = size * 0.5;
  const margin = safeMargin(size);
  const envR = half - margin;
  const phase = (cluster.seed % 97) * 0.065;
  const spreadScale =
    shape === 'needle' || shape === 'scale' || shape === 'frond'
      ? 0.09
      : shape === 'lanceolate' || shape === 'vine'
        ? 0.11
        : 0.18;
  for (let i = 0; i < count; i += 1) {
    const seg = shoots[i % shoots.length]!;
    const along = shape === 'frond' ? 0.02 + nextRand(rng) * 0.42 : 0.04 + nextRand(rng) * 0.94;
    const sx = seg.x0 + (seg.x1 - seg.x0) * along;
    const sy = seg.y0 + (seg.y1 - seg.y0) * along;
    const side = i % 2 === 0 ? 1 : -1;
    const spread = size * (0.015 + nextRand(rng) * spreadScale);
    const inCore = i % 7 === 0 && shape !== 'frond' && shape !== 'lanceolate';
    const rawX = inCore
      ? half + (nextRand(rng) - 0.5) * size * 0.38
      : sx - Math.sin(seg.angle) * side * spread + (nextRand(rng) - 0.5) * size * 0.07;
    const rawY = inCore
      ? half + (nextRand(rng) - 0.5) * size * 0.38
      : sy + Math.cos(seg.angle) * side * spread + (nextRand(rng) - 0.5) * size * 0.07;
    const rdx = rawX - half;
    const rdy = rawY - half;
    const rr = Math.hypot(rdx, rdy);
    let capX = rawX;
    let capY = rawY;
    if (rr >= 1e-4) {
      const theta = Math.atan2(rdy, rdx);
      const limit =
        envR * (0.82 + 0.18 * Math.sin(theta * 3 + phase) * Math.cos(theta * 2 - phase));
      if (rr > limit) {
        const s = limit / rr;
        capX = half + rdx * s;
        capY = half + rdy * s;
      }
    }
    const angle = sampleBladeAngle(
      shape,
      seg.angle,
      side,
      Math.atan2(capY - half, capX - half),
      rng,
    );
    const sizeVar = 0.78 + nextRand(rng) * 0.42;
    const length = baseLen * sizeVar;
    const width = baseWid * sizeVar;
    const fitted = fitBladeInsideMargin(capX, capY, angle, length, width, size, margin, rng);
    if (!fitted) continue;
    const tier = i / count;
    paintBladeRaster(
      c,
      cluster,
      ramp,
      accentRamp,
      fitted[0],
      fitted[1],
      angle,
      length,
      width,
      0.08 + tier * 0.86,
      clamp01(0.18 + tier * 0.78 + (nextRand(rng) - 0.5) * 0.22),
      (nextRand(rng) - 0.5) * 0.48,
      (nextRand(rng) - 0.5) * 0.48,
      margin,
    );
  }
};

const paintBerry = (
  c: LeafCanvas,
  bx: number,
  by: number,
  r: number,
  margin: number,
  ramp: readonly LinearTriple[],
): void => {
  const n = c.size;
  if (bx - r - 1 < margin || bx + r + 1 > n - 1 - margin) return;
  if (by - r - 1 < margin || by + r + 1 > n - 1 - margin) return;
  for (let y = Math.floor(by - r - 1); y <= Math.ceil(by + r + 1); y += 1) {
    for (let x = Math.floor(bx - r - 1); x <= Math.ceil(bx + r + 1); x += 1) {
      const dx = (x - bx) / r;
      const dy = (y - by) / r;
      const d2 = dx * dx + dy * dy;
      if (d2 > 1) continue;
      const nz = Math.sqrt(Math.max(0.05, 1 - d2));
      const rgb = sampleRamp(ramp, clamp01(0.28 + nz * 0.55 - dy * 0.25 - dx * 0.15));
      writeTexel(c, y * n + x, rgb, 0.98, 0.78 + 0.22 * nz, 0.36, dx * 0.72, -dy * 0.72, nz);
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
    const half = n * 0.5;
    const margin = safeMargin(n) + 4;
    for (let g = 0; g < 5; g += 1) {
      const a = (g / 5) * Math.PI * 2 + nextRand(rng) * 0.7;
      const rad = n * (0.08 + nextRand(rng) * 0.2);
      const gx = half + Math.cos(a) * rad;
      const gy = half + Math.sin(a) * rad;
      const berries = 2 + Math.floor(nextRand(rng) * 2);
      for (let b = 0; b < berries; b += 1) {
        const r = Math.max(2.3, n * (0.026 + nextRand(rng) * 0.01));
        paintBerry(
          c,
          gx + (nextRand(rng) - 0.5) * r * 2.4,
          gy + (nextRand(rng) - 0.5) * r * 2.4,
          r,
          margin,
          ramp,
        );
      }
    }
    return;
  }
  if (accent !== 'snow') return;
  const m = safeMargin(n);
  for (let y = m; y < n - m; y += 1) {
    const vNorm = y / n;
    for (let x = m; x < n - m; x += 1) {
      const idx = y * n + x;
      if (c.rgba[idx * 4 + 3] === 0) continue;
      const depth = c.zBuf[idx]!;
      const capBias = (1 - vNorm) * 0.35 + depth * 0.65;
      if (capBias < 0.74 + (nextRand(rng) - 0.5) * 0.08) continue;
      writeTexel(
        c,
        idx,
        sampleRamp(ramp, clamp01((capBias - 0.7) * 3.2)),
        Math.min(1, depth + 0.05),
        0.92,
        0.62,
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
export const bakeLeafCluster = (cluster: LeafCluster, size: SurfaceTilePx) => {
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
  for (let i = 0; i < n; i += 1) c.height[i] = c.height[i]! * cluster.relief;
  return {
    size,
    rgba: c.rgba,
    height: c.height,
    roughness: c.roughness,
    ao: c.ao,
    basinPotential: new Float32Array(n),
    normals: c.normals,
    metallic: cluster.metallic,
    reliefDepthM: cluster.relief,
    regions: new Array<string>(n).fill('leaf'),
    authored: { height: true, roughness: true },
  };
};
