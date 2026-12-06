import { clamp, lerp } from '@ashfox/internal-contracts';
import { createMulberry32 } from '../../math/rng';
import { srgbChannelToLinear } from '../colorSpace';
import type { LinearTriple, TexelSample } from './contract';

type LeafTileKind = 'broad' | 'birch' | 'needle';

interface LeafPalette {
  readonly region: string;
  readonly seed: number;
  readonly gridN: number;
  readonly alphaCut: number;
  readonly cavity: readonly [number, number, number];
  readonly shade: readonly [number, number, number];
  readonly mid: readonly [number, number, number];
  readonly sun: readonly [number, number, number];
  readonly lenRange: readonly [number, number];
  readonly widthRatio: number;
  readonly powExp: number;
  readonly taper: number;
}

const LEAF_PALETTES: Readonly<Record<LeafTileKind, LeafPalette>> = {
  broad: {
    region: 'prop_leaf_broad',
    seed: 2411,
    gridN: 18,
    alphaCut: 0.54,
    cavity: [0.1, 0.19, 0.09],
    shade: [0.22, 0.4, 0.16],
    mid: [0.42, 0.68, 0.25],
    sun: [0.68, 0.88, 0.36],
    lenRange: [0.092, 0.136],
    widthRatio: 0.6,
    powExp: 0.72,
    taper: 0.18,
  },
  birch: {
    region: 'prop_leaf_birch',
    seed: 2467,
    gridN: 19,
    alphaCut: 0.47,
    cavity: [0.11, 0.2, 0.09],
    shade: [0.28, 0.46, 0.16],
    mid: [0.54, 0.76, 0.26],
    sun: [0.78, 0.9, 0.38],
    lenRange: [0.09, 0.135],
    widthRatio: 0.68,
    powExp: 0.58,
    taper: 0.34,
  },
  needle: {
    region: 'prop_leaf_needle',
    seed: 2503,
    gridN: 18,
    alphaCut: 0.42,
    cavity: [0.08, 0.17, 0.11],
    shade: [0.16, 0.34, 0.2],
    mid: [0.32, 0.54, 0.28],
    sun: [0.54, 0.74, 0.36],
    lenRange: [0.088, 0.128],
    widthRatio: 0.21,
    powExp: 0.45,
    taper: 0.55,
  },
};

interface TileRaster {
  readonly size: number;
  readonly rLin: Float32Array;
  readonly gLin: Float32Array;
  readonly bLin: Float32Array;
  readonly height: Float32Array;
  readonly rough: Float32Array;
  readonly alpha: Uint8Array;
  readonly region: string;
}

const TILE_CACHE = new Map<string, TileRaster>();

const modInt = (v: number, n: number): number => ((v % n) + n) % n;

const srgbTripleToLinear = (rgb: readonly [number, number, number]): LinearTriple => [
  srgbChannelToLinear(clamp(rgb[0], 0, 1)),
  srgbChannelToLinear(clamp(rgb[1], 0, 1)),
  srgbChannelToLinear(clamp(rgb[2], 0, 1)),
];

const mixSrgbToLinear = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
  gain: number,
): LinearTriple =>
  srgbTripleToLinear([
    lerp(a[0], b[0], t) * gain,
    lerp(a[1], b[1], t) * gain,
    lerp(a[2], b[2], t) * gain,
  ]);

const leafColorAt = (
  pal: LeafPalette,
  layerT: number,
  edgeDist: number,
  vein: number,
  warmth: number,
): LinearTriple => {
  const shadeT = clamp(layerT * 0.85 + warmth * 0.15, 0, 1);
  const ao = 0.78 + 0.22 * edgeDist;
  const gain = ao + vein * 0.16;
  return shadeT < 0.5
    ? mixSrgbToLinear(pal.shade, pal.mid, shadeT * 2, gain)
    : mixSrgbToLinear(pal.mid, pal.sun, (shadeT - 0.5) * 2, gain);
};

interface LeafStampParams {
  readonly cx: number;
  readonly cy: number;
  readonly angle: number;
  readonly len: number;
  readonly halfW: number;
  readonly layerT: number;
  readonly tiltU: number;
  readonly tiltV: number;
  readonly warmth: number;
}

const paintLeafTexel = (
  raster: TileRaster,
  pal: LeafPalette,
  stamp: LeafStampParams,
  px: number,
  py: number,
  lu: number,
  normV: number,
): void => {
  const edgeDist = clamp(1 - Math.abs(normV), 0, 1);
  const vein =
    pal.gridN === 18 && pal.taper < 0.3
      ? Math.exp(-Math.pow(normV / 0.18, 2)) * (1 - 0.45 * lu)
      : Math.exp(-Math.pow(normV / 0.22, 2)) * (1 - 0.5 * lu);
  const h = clamp(
    0.16 + stamp.layerT * 0.76 + (lu - 0.5) * stamp.tiltU + normV * stamp.tiltV + edgeDist * 0.08,
    0.1,
    0.98,
  );
  const idx = modInt(py, raster.size) * raster.size + modInt(px, raster.size);
  if (h < raster.height[idx]! - 0.05) return;
  const [rl, gl, bl] = leafColorAt(pal, stamp.layerT, edgeDist, vein, stamp.warmth);
  raster.rLin[idx] = rl;
  raster.gLin[idx] = gl;
  raster.bLin[idx] = bl;
  raster.height[idx] = h;
  raster.rough[idx] = clamp(lerp(0.72, 0.48, stamp.layerT) - vein * 0.06, 0.48, 0.72);
  if (h >= pal.alphaCut) raster.alpha[idx] = 1;
};

const stampLeafBlade = (raster: TileRaster, pal: LeafPalette, stamp: LeafStampParams): void => {
  const s = raster.size;
  const [ca, sa] = [Math.cos(stamp.angle), Math.sin(stamp.angle)];
  const lenPx = stamp.len * s;
  const radPx = Math.ceil(lenPx + stamp.halfW * s + 2);
  const cpx = Math.round(stamp.cx * s);
  const cpy = Math.round(stamp.cy * s);
  const invLen = 1 / Math.max(1e-4, lenPx);
  for (let dy = -radPx; dy <= radPx; dy += 1) {
    for (let dx = -radPx; dx <= radPx; dx += 1) {
      const lu = (dx * ca + dy * sa) * invLen + 0.5;
      if (lu <= 0 || lu >= 1) continue;
      const profile = Math.sin(Math.pow(lu, pal.powExp) * Math.PI) * (1 - pal.taper * lu);
      const hwPx = stamp.halfW * s * profile;
      if (hwPx < 0.35) continue;
      const dv = -dx * sa + dy * ca;
      if (Math.abs(dv) > hwPx) continue;
      paintLeafTexel(raster, pal, stamp, cpx + dx, cpy + dy, lu, dv / hwPx);
    }
  }
};

const stampNeedleFascicle = (
  raster: TileRaster,
  pal: LeafPalette,
  stamp: LeafStampParams,
  rng: () => number,
): void => {
  const needles = 12;
  for (let n = 0; n < needles; n += 1) {
    const spread = (n / needles - 0.5) * 2.35 + (rng() - 0.5) * 0.2;
    const ang = stamp.angle + spread;
    const len = stamp.len * (0.78 + 0.36 * rng());
    const [ca, sa] = [Math.cos(ang), Math.sin(ang)];
    stampLeafBlade(raster, pal, {
      ...stamp,
      cx: stamp.cx + ca * len * 0.35,
      cy: stamp.cy + sa * len * 0.35,
      angle: ang,
      len,
      halfW: len * pal.widthRatio * 0.5,
      layerT: clamp(stamp.layerT + (n / needles - 0.5) * 0.08, 0, 1),
    });
  }
};

const buildShuffledCells = (gridN: number, rng: () => number): number[] => {
  const order = Array.from({ length: gridN * gridN }, (_, i) => i);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  return order;
};

const createEmptyRaster = (size: number, pal: LeafPalette): TileRaster => {
  const count = size * size;
  const [cr, cg, cb] = srgbTripleToLinear(pal.cavity);
  const rLin = new Float32Array(count).fill(cr);
  const gLin = new Float32Array(count).fill(cg);
  const bLin = new Float32Array(count).fill(cb);
  const height = new Float32Array(count).fill(0.08);
  const rough = new Float32Array(count).fill(0.86);
  const alpha = new Uint8Array(count);
  return { size, rLin, gLin, bLin, height, rough, alpha, region: pal.region };
};

const buildLeafTileRaster = (kind: LeafTileKind, size: number): TileRaster => {
  const key = `${kind}:${size}`;
  const hit = TILE_CACHE.get(key);
  if (hit) return hit;
  const pal = LEAF_PALETTES[kind];
  const raster = createEmptyRaster(size, pal);
  const rng = createMulberry32(pal.seed);
  const order = buildShuffledCells(pal.gridN, rng);
  const total = order.length;
  for (let i = 0; i < total; i += 1) {
    const cell = order[i]!;
    const gx = cell % pal.gridN;
    const gy = Math.floor(cell / pal.gridN);
    const len = lerp(pal.lenRange[0], pal.lenRange[1], rng());
    const stamp: LeafStampParams = {
      cx: (gx + 0.5 + (rng() - 0.5) * 0.85) / pal.gridN,
      cy: (gy + 0.5 + (rng() - 0.5) * 0.85) / pal.gridN,
      angle: rng() * Math.PI * 2,
      len,
      halfW: len * pal.widthRatio * 0.5,
      layerT: i / Math.max(1, total - 1),
      tiltU: (rng() - 0.5) * 0.16,
      tiltV: (rng() - 0.5) * 0.14,
      warmth: rng(),
    };
    if (kind === 'needle') stampNeedleFascicle(raster, pal, stamp, rng);
    else stampLeafBlade(raster, pal, stamp);
  }
  TILE_CACHE.set(key, raster);
  return raster;
};

/** Samples a tile-periodic depth-sorted shingled botanical leaf PBR tile. */
export const sampleBotanicalLeafTile = (
  kind: LeafTileKind,
  u: number,
  v: number,
  size = 128,
): TexelSample => {
  const raster = buildLeafTileRaster(kind, size);
  const px = modInt(Math.floor((((u % 1) + 1) % 1) * raster.size), raster.size);
  const py = modInt(Math.floor((((v % 1) + 1) % 1) * raster.size), raster.size);
  const idx = py * raster.size + px;
  return {
    rgb: [raster.rLin[idx]!, raster.gLin[idx]!, raster.bLin[idx]!],
    height: raster.height[idx]!,
    roughness: raster.rough[idx]!,
    alpha: raster.alpha[idx]!,
    region: raster.region,
  };
};
