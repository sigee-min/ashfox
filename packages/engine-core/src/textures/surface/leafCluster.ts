import { clamp01, clampByte } from '@ashfox/internal-contracts';
import type { RecordEntry } from '../../project/stdlib/records';
import type { BlockTilePx } from '../../settings';
import { parseHexRgbBytes } from '../color';
import { visitNearest } from '../procedural/cutout';
import { sampleLeafBlade, type LeafShapeKind } from './leafShapes';

type LeafCluster = RecordEntry<'leaf_cluster'>['value'];
type RgbBytes = readonly [number, number, number];

interface LeafCanvas {
  readonly size: number;
  readonly rgba: Uint8Array;
  readonly height: Float32Array;
  readonly ao: Float32Array;
  readonly roughness: Float32Array;
  readonly normals: Float32Array;
  readonly zBuf: Float32Array;
}

interface PlacedBlade {
  readonly cx: number;
  readonly cy: number;
  readonly angle: number;
  readonly length: number;
  readonly width: number;
  readonly depth: number;
  readonly shade: number;
  readonly tiltX: number;
  readonly tiltY: number;
}

interface ShootSeg {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly angle: number;
}

const nextRand = (state: { s: number }): number => {
  state.s = (state.s + 0x6d2b79f5) | 0;
  let t = Math.imul(state.s ^ (state.s >>> 15), 1 | state.s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const sampleRamp = (ramp: readonly RgbBytes[], t: number): RgbBytes => {
  const clamped = clamp01(t);
  const pos = clamped * (ramp.length - 1);
  const lo = Math.min(Math.floor(pos), ramp.length - 2);
  const f = pos - lo;
  const a = ramp[lo]!;
  const b = ramp[lo + 1]!;
  return [
    clampByte(a[0] + (b[0] - a[0]) * f),
    clampByte(a[1] + (b[1] - a[1]) * f),
    clampByte(a[2] + (b[2] - a[2]) * f),
  ];
};

const createCanvas = (size: number): LeafCanvas => {
  const n = size * size;
  const normals = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) normals[i * 3 + 2] = 1;
  return {
    size,
    rgba: new Uint8Array(n * 4),
    height: new Float32Array(n),
    ao: new Float32Array(n).fill(1),
    roughness: new Float32Array(n).fill(0.82),
    normals,
    zBuf: new Float32Array(n).fill(-1),
  };
};

const writeTexel = (
  c: LeafCanvas,
  idx: number,
  rgb: RgbBytes,
  depth: number,
  ao: number,
  rough: number,
  nx: number,
  ny: number,
  nz: number,
): void => {
  const len = Math.hypot(nx, ny, nz) || 1;
  c.rgba[idx * 4] = rgb[0];
  c.rgba[idx * 4 + 1] = rgb[1];
  c.rgba[idx * 4 + 2] = rgb[2];
  c.rgba[idx * 4 + 3] = 255;
  c.zBuf[idx] = depth;
  c.height[idx] = depth;
  c.ao[idx] = clamp01(ao);
  c.roughness[idx] = clamp01(rough);
  c.normals[idx * 3] = nx / len;
  c.normals[idx * 3 + 1] = ny / len;
  c.normals[idx * 3 + 2] = Math.max(0.35, nz / len);
};

const paintTwig = (
  c: LeafCanvas,
  seg: ShootSeg,
  radius: number,
  color: RgbBytes,
  depth: number,
): void => {
  const dx = seg.x1 - seg.x0;
  const dy = seg.y1 - seg.y0;
  const lenSq = Math.max(1e-4, dx * dx + dy * dy);
  const pad = Math.max(4, Math.round(c.size * 0.04));
  const minX = Math.max(pad, Math.floor(Math.min(seg.x0, seg.x1) - radius - 1));
  const maxX = Math.min(c.size - 1 - pad, Math.ceil(Math.max(seg.x0, seg.x1) + radius + 1));
  const minY = Math.max(pad, Math.floor(Math.min(seg.y0, seg.y1) - radius - 1));
  const maxY = Math.min(c.size - 1 - pad, Math.ceil(Math.max(seg.y0, seg.y1) + radius + 1));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const t = clamp01(((x - seg.x0) * dx + (y - seg.y0) * dy) / lenSq);
      const px = seg.x0 + dx * t;
      const py = seg.y0 + dy * t;
      const dist = Math.hypot(x - px, y - py);
      const rLocal = radius * (1 - 0.45 * t);
      if (dist > rLocal) continue;
      const idx = y * c.size + x;
      if (c.zBuf[idx]! > depth) continue;
      const shade = 0.72 + 0.28 * (1 - dist / Math.max(0.5, rLocal));
      const rgb: RgbBytes = [
        clampByte(color[0] * shade),
        clampByte(color[1] * shade),
        clampByte(color[2] * shade),
      ];
      writeTexel(c, idx, rgb, depth, 0.56 + 0.14 * t, 0.92, (x - px) * 0.32, -(y - py) * 0.32, 0.9);
    }
  }
};

/** Generates an asymmetric branching twig skeleton that stays BEHIND foreground leaf layers. */
const buildBranchShoots = (
  size: number,
  shape: LeafShapeKind,
  rng: { s: number },
): readonly ShootSeg[] => {
  const half = size * 0.5;
  const mainAngle =
    shape === 'lanceolate' || shape === 'vine'
      ? Math.PI * 0.5 + (nextRand(rng) - 0.5) * 0.25
      : -Math.PI * 0.25 + (nextRand(rng) - 0.5) * 1.4;
  const ca = Math.cos(mainAngle);
  const sa = Math.sin(mainAngle);
  const reach = size * 0.35;
  const x0 = half - ca * reach;
  const y0 = half - sa * reach;
  const x1 = half + ca * reach;
  const y1 = half + sa * reach;
  const segs: ShootSeg[] = [{ x0, y0, x1, y1, angle: mainAngle }];
  const laterals = shape === 'frond' ? 3 : 5;
  for (let i = 0; i < laterals; i += 1) {
    const t = 0.16 + (i / Math.max(1, laterals - 1)) * 0.68;
    const bx = x0 + (x1 - x0) * t;
    const by = y0 + (y1 - y0) * t;
    const side = i % 2 === 0 ? 1 : -1;
    const ang = mainAngle + side * (0.68 + nextRand(rng) * 0.38);
    const len = size * (0.24 + nextRand(rng) * 0.13);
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
  const twigRgb = parseHexRgbBytes(cluster.twig_color ?? '#433324')!;
  const rad = Math.max(0.8, c.size * 0.0085);
  // Keep twigs subtle and recessed inside the foliage core so blunt stick tips never poke out.
  for (let i = 0; i < shoots.length; i += 1) {
    const s = shoots[i]!;
    const trimmed: ShootSeg = {
      x0: s.x0 + (s.x1 - s.x0) * 0.14,
      y0: s.y0 + (s.y1 - s.y0) * 0.14,
      x1: s.x0 + (s.x1 - s.x0) * 0.78,
      y1: s.y0 + (s.y1 - s.y0) * 0.78,
      angle: s.angle,
    };
    paintTwig(c, trimmed, i === 0 ? rad * 1.15 : rad * 0.8, twigRgb, 0.02 + i * 0.005);
  }
};

const bladeDimensions = (
  shape: LeafShapeKind,
  size: number,
  scale: number,
): readonly [number, number] => {
  const base = size * 0.3 * scale;
  if (shape === 'ovate') return [base * 1.02, base * 0.68];
  if (shape === 'lanceolate' || shape === 'vine') return [base * 1.56, base * 0.56];
  if (shape === 'needle') return [base * 1.44, base * 0.68];
  if (shape === 'scale') return [base * 1.48, base * 0.74];
  if (shape === 'frond' || shape === 'bipinnate') return [base * 1.52, base * 0.74];
  if (shape === 'blossom' || shape === 'palmate' || shape === 'fan')
    return [base * 1.0, base * 1.0];
  return [base * 1.12, base * 0.78];
};

const bladeAngleFor = (shape: LeafShapeKind, shootAngle: number, rng: { s: number }): number => {
  if (shape === 'lanceolate' || shape === 'vine') {
    return Math.PI * 0.5 + (nextRand(rng) - 0.5) * 0.58;
  }
  if (shape === 'scale') return -Math.PI * 0.5 + (nextRand(rng) - 0.5) * 0.75;
  if (shape === 'bipinnate') {
    const side = nextRand(rng) < 0.5 ? 0 : Math.PI;
    return side + (nextRand(rng) - 0.5) * 0.65;
  }
  return shootAngle + (nextRand(rng) - 0.5) * 1.35;
};

const bladeCountFor = (cluster: LeafCluster): number => {
  const base =
    cluster.shape === 'lanceolate' || cluster.shape === 'vine'
      ? 78
      : cluster.shape === 'ovate'
        ? 68
        : cluster.shape === 'needle' || cluster.shape === 'scale'
          ? 74
          : 52;
  return Math.round(base + cluster.density * 36);
};

const generateBlades = (
  cluster: LeafCluster,
  shoots: readonly ShootSeg[],
  size: number,
  rng: { s: number },
): PlacedBlade[] => {
  const [baseLen, baseWid] = bladeDimensions(cluster.shape, size, cluster.leaf_scale);
  const count = bladeCountFor(cluster);
  const half = size * 0.5;
  const blades: PlacedBlade[] = [];
  for (let i = 0; i < count; i += 1) {
    const seg = shoots[i % shoots.length]!;
    const along = 0.04 + nextRand(rng) * 0.96;
    const sx = seg.x0 + (seg.x1 - seg.x0) * along;
    const sy = seg.y0 + (seg.y1 - seg.y0) * along;
    const side = i % 2 === 0 ? 1 : -1;
    const spread = size * (0.02 + nextRand(rng) * 0.16);
    const perpX = -Math.sin(seg.angle);
    const perpY = Math.cos(seg.angle);
    // Keep 20% of leaves clustered densely across the inner core so there are never hollow hubs.
    const inCore = i % 5 === 0;
    const cx = inCore
      ? half + (nextRand(rng) - 0.5) * size * 0.34
      : sx + perpX * side * spread + (nextRand(rng) - 0.5) * size * 0.08;
    const cy = inCore
      ? half + (nextRand(rng) - 0.5) * size * 0.34
      : sy + perpY * side * spread + (nextRand(rng) - 0.5) * size * 0.08;
    const radialAngle = Math.atan2(cy - half, cx - half);
    const baseAngle = nextRand(rng) < 0.5 ? seg.angle + side * 0.55 : radialAngle;
    const angle = bladeAngleFor(cluster.shape, baseAngle, rng);
    const sizeVar = 0.74 + nextRand(rng) * 0.48;
    const tier = i / count;
    const depth = 0.06 + tier * 0.88;
    blades.push({
      cx,
      cy,
      angle,
      length: baseLen * sizeVar,
      width: baseWid * sizeVar,
      depth,
      shade: clamp01(0.16 + tier * 0.76 + (nextRand(rng) - 0.5) * 0.22),
      tiltX: (nextRand(rng) - 0.5) * 0.45,
      tiltY: (nextRand(rng) - 0.5) * 0.45,
    });
  }
  return blades;
};

const paintBladePixel = (
  c: LeafCanvas,
  x: number,
  y: number,
  blade: PlacedBlade,
  cos: number,
  sin: number,
  cluster: LeafCluster,
  ramp: readonly RgbBytes[],
  accentRamp: readonly RgbBytes[],
): void => {
  const dx = x - blade.cx;
  const dy = y - blade.cy;
  const u = (dx * cos + dy * sin) / blade.length + 0.14;
  const v = (-dx * sin + dy * cos) / (blade.width * 0.5);
  const hit = sampleLeafBlade(cluster.shape, u, v);
  if (!hit.inside) return;
  const idx = y * c.size + x;
  const prevZ = c.zBuf[idx]!;
  const localDepth = clamp01(blade.depth + hit.edge * 0.055 + hit.vein * 0.025);
  if (prevZ >= localDepth) return;
  const overlapDark = prevZ >= 0 ? 0.94 : 1;
  const blossomCore = cluster.shape === 'blossom' && hit.edge > 0.74 && accentRamp.length >= 3;
  const rampT = clamp01(blade.shade * 0.76 + hit.along * 0.18 + hit.vein * 0.14);
  const baseRgb = blossomCore ? accentRamp[2]! : sampleRamp(ramp, rampT);
  const rgb: RgbBytes = [
    clampByte(baseRgb[0] * overlapDark),
    clampByte(baseRgb[1] * overlapDark),
    clampByte(baseRgb[2] * overlapDark),
  ];
  const ao = clamp01(0.56 + 0.4 * localDepth - (prevZ >= 0 ? 0.06 : 0));
  const rough = clamp01(
    cluster.roughness.base + cluster.roughness.from_height * localDepth + hit.vein * 0.04,
  );
  const cupX = hit.cross * 0.36;
  const cupY = (hit.along - 0.5) * 0.18 + hit.vein * 0.18;
  const nx = blade.tiltX + cupX * -sin + cupY * cos;
  const ny = -(blade.tiltY + cupX * cos + cupY * sin);
  writeTexel(c, idx, rgb, localDepth, ao, rough, nx, ny, 0.88);
};

const paintBlade = (
  c: LeafCanvas,
  blade: PlacedBlade,
  cluster: LeafCluster,
  ramp: readonly RgbBytes[],
  accentRamp: readonly RgbBytes[],
): void => {
  const cos = Math.cos(blade.angle);
  const sin = Math.sin(blade.angle);
  const reach = Math.hypot(blade.length, blade.width) + 2;
  const margin = Math.max(3, Math.round(c.size * 0.032));
  const minX = Math.max(margin, Math.floor(blade.cx - reach));
  const maxX = Math.min(c.size - 1 - margin, Math.ceil(blade.cx + reach));
  const minY = Math.max(margin, Math.floor(blade.cy - reach));
  const maxY = Math.min(c.size - 1 - margin, Math.ceil(blade.cy + reach));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      paintBladePixel(c, x, y, blade, cos, sin, cluster, ramp, accentRamp);
    }
  }
};

const paintSingleBerry = (
  c: LeafCanvas,
  bx: number,
  by: number,
  r: number,
  margin: number,
  ramp: readonly RgbBytes[],
): void => {
  const minX = Math.max(margin, Math.floor(bx - r - 1));
  const maxX = Math.min(c.size - 1 - margin, Math.ceil(bx + r + 1));
  const minY = Math.max(margin, Math.floor(by - r - 1));
  const maxY = Math.min(c.size - 1 - margin, Math.ceil(by + r + 1));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dx = (x - bx) / r;
      const dy = (y - by) / r;
      const d2 = dx * dx + dy * dy;
      if (d2 > 1) continue;
      const nz = Math.sqrt(Math.max(0.05, 1 - d2));
      const lit = clamp01(0.28 + nz * 0.55 - dy * 0.25 - dx * 0.15);
      const rgb = sampleRamp(ramp, lit);
      writeTexel(c, y * c.size + x, rgb, 0.98, 0.78 + 0.22 * nz, 0.36, dx * 0.72, -dy * 0.72, nz);
    }
  }
};

const paintBerryAccents = (c: LeafCanvas, ramp: readonly RgbBytes[], rng: { s: number }): void => {
  if (ramp.length < 2) return;
  const clusters = 5;
  const half = c.size * 0.5;
  const margin = Math.max(4, Math.round(c.size * 0.04));
  for (let g = 0; g < clusters; g += 1) {
    const a = (g / clusters) * Math.PI * 2 + nextRand(rng) * 0.7;
    const rad = c.size * (0.1 + nextRand(rng) * 0.22);
    const gx = half + Math.cos(a) * rad;
    const gy = half + Math.sin(a) * rad;
    const berries = 2 + Math.floor(nextRand(rng) * 2);
    for (let b = 0; b < berries; b += 1) {
      const r = Math.max(2.2, c.size * (0.028 + nextRand(rng) * 0.012));
      const bx = gx + (nextRand(rng) - 0.5) * r * 2.4;
      const by = gy + (nextRand(rng) - 0.5) * r * 2.4;
      paintSingleBerry(c, bx, by, r, margin, ramp);
    }
  }
};

const paintSnowAccents = (c: LeafCanvas, ramp: readonly RgbBytes[], rng: { s: number }): void => {
  if (ramp.length < 2) return;
  const n = c.size;
  for (let y = 3; y < n - 3; y += 1) {
    const vNorm = y / n;
    for (let x = 3; x < n - 3; x += 1) {
      const idx = y * n + x;
      if (c.rgba[idx * 4 + 3] === 0) continue;
      const depth = c.zBuf[idx]!;
      const capBias = (1 - vNorm) * 0.35 + depth * 0.65;
      if (capBias < 0.74 + (nextRand(rng) - 0.5) * 0.08) continue;
      const rgb = sampleRamp(ramp, clamp01((capBias - 0.7) * 3.2));
      writeTexel(c, idx, rgb, Math.min(1, depth + 0.05), 0.92, 0.62, 0, 0.25, 0.96);
    }
  }
};

const dilateLeafChannels = (c: LeafCanvas): void => {
  const any = visitNearest(
    c.size,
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
};

/**
 * Deterministically bakes a species-specific 128px (or requested BlockTilePx) botanical leaf
 * cluster texture with albedo, binary cutout alpha, analytic tangent-space normals, cavity AO,
 * and per-texel roughness. All channels are dilated across transparent pixels for clean mips.
 */
export const bakeLeafCluster = (cluster: LeafCluster, size: BlockTilePx) => {
  const rng = { s: (cluster.seed | 0) ^ 0x4b1d92f3 };
  const ramp = cluster.ramp.map((hex) => parseHexRgbBytes(hex)!);
  const accentRamp = cluster.accent_ramp.map((hex) => parseHexRgbBytes(hex)!);
  const c = createCanvas(size);
  const shoots = buildBranchShoots(size, cluster.shape, rng);
  paintTwigs(c, cluster, shoots);
  const blades = generateBlades(cluster, shoots, size, rng);
  for (const blade of blades) paintBlade(c, blade, cluster, ramp, accentRamp);
  if (cluster.accent === 'berry') paintBerryAccents(c, accentRamp, rng);
  else if (cluster.accent === 'snow') paintSnowAccents(c, accentRamp, rng);
  dilateLeafChannels(c);
  for (let i = 0; i < c.height.length; i += 1) c.height[i] = c.height[i]! * cluster.relief;
  return {
    size,
    rgba: c.rgba,
    height: c.height,
    roughness: c.roughness,
    ao: c.ao,
    normals: c.normals,
    metallic: cluster.metallic,
    reliefDepthM: cluster.relief,
    regions: new Array<string>(size * size).fill('leaf'),
    authored: { height: true, roughness: true },
  };
};
