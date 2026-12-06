import { clamp, lerp } from '@ashfox/internal-contracts';
import { createLazyValue } from '../../lazy';
import { createMulberry32 } from '../../math/rng';
import { linearChannelToSrgb, srgbChannelToLinear } from '../colorSpace';
import type { LinearTriple } from './contract';
import { computePixelCavityAo, writeSobelNormal } from './noise';

export type ShootSpecies = 'oak' | 'birch' | 'conifer' | 'boxwood';

export const SHOOT_QUADRANT_SIZE = 256;
export const SHOOT_QUADRANT_GUTTER = 2;
export const SHOOT_ATLAS_SIZE = 512;

export interface ShootRaster {
  readonly species: ShootSpecies;
  readonly size: number;
  readonly rLin: Float32Array;
  readonly gLin: Float32Array;
  readonly bLin: Float32Array;
  readonly height: Float32Array;
  readonly rough: Float32Array;
  readonly alpha: Uint8Array;
}

interface BotanicalShootAtlas {
  readonly width: number;
  readonly height: number;
  readonly quadrantSize: number;
  readonly gutterPx: number;
  readonly baseRgba: Uint8Array;
  readonly ormhRgba: Uint8Array;
  readonly normalRgba: Uint8Array;
  readonly quadrants: Readonly<Record<ShootSpecies, ShootRaster>>;
}

interface ShootPalette {
  readonly shade: LinearTriple;
  readonly mid: LinearTriple;
  readonly sun: LinearTriple;
  readonly accent: LinearTriple;
  readonly cavity: LinearTriple;
}

const toLinTriple = (srgb: readonly [number, number, number]): LinearTriple => [
  srgbChannelToLinear(clamp(srgb[0], 0, 1)),
  srgbChannelToLinear(clamp(srgb[1], 0, 1)),
  srgbChannelToLinear(clamp(srgb[2], 0, 1)),
];

const mixLin = (a: LinearTriple, b: LinearTriple, t: number): LinearTriple => [
  lerp(a[0], b[0], t),
  lerp(a[1], b[1], t),
  lerp(a[2], b[2], t),
];

type Rgb3 = readonly [number, number, number];
const makePalette = (s: Rgb3, m: Rgb3, u: Rgb3, a: Rgb3, c: Rgb3): ShootPalette => ({
  shade: toLinTriple(s),
  mid: toLinTriple(m),
  sun: toLinTriple(u),
  accent: toLinTriple(a),
  cavity: toLinTriple(c),
});

// prettier-ignore
const SHOOT_PALETTES: Readonly<Record<ShootSpecies, ShootPalette>> = {
  oak: makePalette([0.11, 0.25, 0.09], [0.21, 0.43, 0.14], [0.39, 0.62, 0.2], [0.48, 0.66, 0.21], [0.09, 0.2, 0.07]),
  birch: makePalette([0.22, 0.36, 0.09], [0.44, 0.64, 0.15], [0.7, 0.84, 0.23], [0.82, 0.88, 0.26], [0.16, 0.28, 0.07]),
  conifer: makePalette([0.06, 0.16, 0.11], [0.13, 0.31, 0.2], [0.24, 0.48, 0.3], [0.32, 0.57, 0.36], [0.05, 0.14, 0.1]),
  boxwood: makePalette([0.08, 0.21, 0.08], [0.16, 0.38, 0.14], [0.33, 0.58, 0.21], [0.38, 0.63, 0.24], [0.07, 0.18, 0.07]),
};

const createShootRaster = (species: ShootSpecies, size = SHOOT_QUADRANT_SIZE): ShootRaster => {
  const count = size * size;
  const cav = SHOOT_PALETTES[species].cavity;
  return {
    species,
    size,
    rLin: new Float32Array(count).fill(cav[0]),
    gLin: new Float32Array(count).fill(cav[1]),
    bLin: new Float32Array(count).fill(cav[2]),
    height: new Float32Array(count).fill(0.08),
    rough: new Float32Array(count).fill(0.84),
    alpha: new Uint8Array(count),
  };
};

type TwigSeg = readonly [number, number, number, number, number, number];

const drawTwigSegment = (
  cv: ShootRaster,
  seg: TwigSeg,
  colDark: LinearTriple,
  colLight: LinearTriple,
  zVal: number,
  roughVal = 0.82,
): void => {
  const [x0, y0, x1, y1, r0, r1] = seg;
  const s = cv.size;
  const pad = Math.max(r0, r1) + 2;
  const minX = Math.max(0, Math.floor(Math.min(x0, x1) - pad));
  const maxX = Math.min(s - 1, Math.ceil(Math.max(x0, x1) + pad));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1) - pad));
  const maxY = Math.min(s - 1, Math.ceil(Math.max(y0, y1) + pad));
  const [dx, dy] = [x1 - x0, y1 - y0];
  const lenSq = Math.max(1e-4, dx * dx + dy * dy);
  for (let py = minY; py <= maxY; py += 1) {
    for (let px = minX; px <= maxX; px += 1) {
      const t = clamp(((px - x0) * dx + (py - y0) * dy) / lenSq, 0, 1);
      const [cx, cy, rad] = [x0 + dx * t, y0 + dy * t, lerp(r0, r1, t)];
      const dist = Math.hypot(px - cx, py - cy);
      if (dist > rad) continue;
      const idx = py * s + px;
      const zHere = zVal + (1 - dist / Math.max(0.5, rad)) * 0.05;
      if (cv.alpha[idx] === 1 && zHere < cv.height[idx]!) continue;
      const shadeT = clamp(0.5 + ((px - cx) / Math.max(0.5, rad)) * 0.45, 0, 1);
      const c = mixLin(colDark, colLight, shadeT);
      cv.rLin[idx] = c[0];
      cv.gLin[idx] = c[1];
      cv.bLin[idx] = c[2];
      cv.height[idx] = clamp(zHere, 0.1, 0.98);
      cv.rough[idx] = roughVal;
      cv.alpha[idx] = 1;
    }
  }
};

const leafHalfWidth = (species: ShootSpecies, u: number): number => {
  if (species === 'oak') {
    const env = Math.sin(Math.pow(clamp(u, 0, 1), 0.74) * Math.PI);
    const lobes = 0.72 + 0.3 * Math.sin(u * Math.PI * 7.2 - 0.55);
    return env * lobes;
  }
  if (species === 'birch') {
    const baseEnv =
      u < 0.3 ? Math.pow(u / 0.3, 0.54) : Math.pow(Math.max(0, 1 - (u - 0.3) / 0.7), 0.86);
    return baseEnv * (0.88 + 0.13 * Math.sin(u * Math.PI * 19.0));
  }
  return Math.sin(clamp(u, 0, 1) * Math.PI) * 0.94;
};

interface LeafStamp {
  readonly species: ShootSpecies;
  readonly bx: number;
  readonly by: number;
  readonly ang: number;
  readonly lenPx: number;
  readonly widPx: number;
  readonly layerZ: number;
  readonly shade: LinearTriple;
  readonly mid: LinearTriple;
  readonly sun: LinearTriple;
}

const paintPetiolePixel = (cv: ShootRaster, st: LeafStamp, idx: number): void => {
  if (cv.alpha[idx] === 1 && st.layerZ < cv.height[idx]!) return;
  cv.rLin[idx] = st.mid[0] * 0.55;
  cv.gLin[idx] = st.mid[1] * 0.6;
  cv.bLin[idx] = st.mid[2] * 0.45;
  cv.height[idx] = clamp(st.layerZ, 0.12, 0.96);
  cv.rough[idx] = 0.72;
  cv.alpha[idx] = 1;
};

const paintBladePixel = (
  cv: ShootRaster,
  st: LeafStamp,
  idx: number,
  u: number,
  v: number,
  normV: number,
): void => {
  const cupZ = clamp(0.14 + st.layerZ * 0.68 + u * 0.12 + (1 - normV * normV) * 0.05, 0.12, 0.98);
  if (cv.alpha[idx] === 1 && cupZ < cv.height[idx]!) return;
  const midrib = Math.exp(-Math.pow(normV / 0.1, 2)) * (1 - 0.5 * u);
  const latVein =
    st.species === 'oak' || st.species === 'birch'
      ? Math.exp(-Math.pow((((((u * 5.2 - normV * 1.3) % 1) + 1) % 1) - 0.5) / 0.13, 2)) *
        (1 - normV * 0.5) *
        0.32
      : 0;
  const vein = clamp(midrib + latVein, 0, 1);
  const sunT = clamp(st.layerZ * 0.58 + u * 0.36 + (v > 0 ? 0.08 : -0.05), 0, 1);
  const base =
    sunT < 0.5 ? mixLin(st.shade, st.mid, sunT * 2) : mixLin(st.mid, st.sun, (sunT - 0.5) * 2);
  const edgeAo = 0.74 + 0.26 * (1 - normV * normV);
  cv.rLin[idx] = base[0] * edgeAo + vein * st.sun[0] * 0.18;
  cv.gLin[idx] = base[1] * edgeAo + vein * st.sun[1] * 0.2;
  cv.bLin[idx] = base[2] * edgeAo + vein * st.sun[2] * 0.12;
  cv.height[idx] = cupZ;
  cv.rough[idx] = clamp(lerp(0.62, 0.42, sunT) - vein * 0.05, 0.4, 0.68);
  cv.alpha[idx] = 1;
};

const stampLeafPixel = (
  cv: ShootRaster,
  st: LeafStamp,
  px: number,
  py: number,
  ca: number,
  sa: number,
): void => {
  const [rx, ry] = [px - st.bx, py - st.by];
  const u = (rx * ca + ry * sa) / st.lenPx;
  if (u < -0.05 || u > 1.02) return;
  const v = (-rx * sa + ry * ca) / st.widPx;
  const idx = py * cv.size + px;
  if (u < 0) {
    if (Math.abs(v) < 0.09) paintPetiolePixel(cv, st, idx);
    return;
  }
  const halfW = leafHalfWidth(st.species, u);
  const av = Math.abs(v);
  if (av <= halfW && halfW > 0.01) paintBladePixel(cv, st, idx, u, v, av / halfW);
};

const stampSpeciesLeaf = (cv: ShootRaster, st: LeafStamp): void => {
  const s = cv.size;
  const [ca, sa] = [Math.cos(st.ang), Math.sin(st.ang)];
  const pad = Math.ceil(st.lenPx + st.widPx + 3);
  const [x0, x1] = [Math.max(0, Math.floor(st.bx - pad)), Math.min(s - 1, Math.ceil(st.bx + pad))];
  const [y0, y1] = [Math.max(0, Math.floor(st.by - pad)), Math.min(s - 1, Math.ceil(st.by + pad))];
  for (let py = y0; py <= y1; py += 1) {
    for (let px = x0; px <= x1; px += 1) stampLeafPixel(cv, st, px, py, ca, sa);
  }
};

const drawFlatTwigs = (
  cv: ShootRaster,
  raw: readonly number[],
  bDark: LinearTriple,
  bLight: LinearTriple,
  zVal: number,
  stride = 6,
): void => {
  for (let i = 0; i < raw.length; i += stride) {
    drawTwigSegment(
      cv,
      [raw[i]!, raw[i + 1]!, raw[i + 2]!, raw[i + 3]!, raw[i + 4]!, raw[i + 5]!],
      bDark,
      bLight,
      zVal,
    );
  }
};

const stampNodeFan = (
  cv: ShootRaster,
  species: 'oak' | 'birch',
  pal: ShootPalette,
  node: readonly [number, number, number, number],
  lenBase: number,
  widRatio: number,
  cnt: number,
  pass: number,
  rng: () => number,
): void => {
  const [nx, ny, baseAng, sunBias] = node;
  for (let k = 0; k < cnt; k += 1) {
    const spread =
      species === 'oak'
        ? (k / (cnt - 1) - 0.5) * 1.55 + (rng() - 0.5) * 0.22
        : (rng() - 0.5) * 1.15;
    const lenPx = lenBase * (0.87 + rng() * 0.26);
    stampSpeciesLeaf(cv, {
      species,
      bx: nx + (rng() - 0.5) * 12,
      by: ny + (rng() - 0.5) * 12,
      ang: baseAng + spread,
      lenPx,
      widPx: lenPx * (widRatio + (species === 'oak' ? rng() * 0.08 : 0)),
      layerZ: (pass === 0 ? 0.12 : 0.54) + sunBias * 0.35 + rng() * 0.11,
      shade: pal.shade,
      mid: pal.mid,
      sun: rng() < 0.35 ? pal.accent : pal.sun,
    });
  }
};

const stampLeafNodes = (
  cv: ShootRaster,
  species: 'oak' | 'birch',
  pal: ShootPalette,
  nodes: readonly (readonly [number, number, number, number])[],
  lens: readonly [number, number],
  widRatio: number,
  fanCounts: readonly [number, number],
  rng: () => number,
): void => {
  for (let pass = 0; pass < 2; pass += 1) {
    for (const node of nodes) {
      stampNodeFan(cv, species, pal, node, lens[pass]!, widRatio, fanCounts[pass]!, pass, rng);
    }
  }
};

const buildOakShoot = (): ShootRaster => {
  const cv = createShootRaster('oak');
  const rng = createMulberry32(7105);
  // prettier-ignore
  const rawTwigs = [128,252,128,150,6.0,3.2, 128,200,68,118,3.8,1.8, 128,190,188,114,3.8,1.8, 128,150,128,66,3.2,1.5, 68,118,38,70,2.0,1.0, 188,114,218,68,2.0,1.0];
  drawFlatTwigs(cv, rawTwigs, toLinTriple([0.24, 0.17, 0.11]), toLinTriple([0.42, 0.31, 0.2]), 0.2);
  // prettier-ignore
  const rawNodes = [128,218,-0.5,0.45, 102,178,-0.68,0.6, 154,174,-0.32,0.6, 76,134,-0.78,0.75, 180,130,-0.22,0.75, 128,136,-0.5,0.72, 54,92,-0.84,0.88, 202,88,-0.16,0.88, 96,86,-0.62,0.92, 160,84,-0.38,0.92, 128,64,-0.5,1.0];
  const nodes: [number, number, number, number][] = [];
  for (let i = 0; i < rawNodes.length; i += 4) {
    nodes.push([rawNodes[i]!, rawNodes[i + 1]!, Math.PI * rawNodes[i + 2]!, rawNodes[i + 3]!]);
  }
  stampLeafNodes(cv, 'oak', SHOOT_PALETTES.oak, nodes, [58, 50], 0.46, [5, 4], rng);
  return cv;
};

const buildBirchShoot = (): ShootRaster => {
  const cv = createShootRaster('birch');
  const rng = createMulberry32(8219);
  // prettier-ignore
  const rawTwigs = [128,252,126,146,3.8,1.8, 127,198,68,120,2.3,1.1, 127,182,188,114,2.3,1.1, 126,146,98,58,1.8,0.9, 126,146,158,56,1.8,0.9, 68,120,34,68,1.3,0.7, 188,114,222,66,1.3,0.7];
  drawFlatTwigs(
    cv,
    rawTwigs,
    toLinTriple([0.22, 0.15, 0.11]),
    toLinTriple([0.4, 0.29, 0.21]),
    0.24,
  );
  // prettier-ignore
  const rawPts = [126,214, 98,168, 156,160, 70,124, 186,118, 114,118, 142,110, 48,88, 206,84, 94,74, 160,70, 126,54, 70,54, 184,52, 128,182, 82,146, 172,142];
  const nodes: [number, number, number, number][] = [];
  for (let i = 0; i < rawPts.length; i += 2) {
    const [nx, ny] = [rawPts[i]!, rawPts[i + 1]!];
    nodes.push([nx, ny, Math.atan2(ny - 246, nx - 128), 1 - ny / 256]);
  }
  stampLeafNodes(cv, 'birch', SHOOT_PALETTES.birch, nodes, [43, 37], 0.48, [4, 3], rng);
  return cv;
};

// prettier-ignore
const CONIFER_RAW = [
  128,252,128,18,5.4,1.7,-0.5, 128,224,42,138,3.4,1.2,-0.76, 128,224,214,138,3.4,1.2,-0.24,
  128,180,44,92,3.0,1.1,-0.74, 128,180,212,92,3.0,1.1,-0.26, 128,134,60,52,2.6,1.0,-0.7,
  128,134,196,52,2.6,1.0,-0.3, 128,88,84,28,2.2,0.9,-0.66, 128,88,172,28,2.2,0.9,-0.34,
  82,180,24,158,2.0,0.9,-0.88, 174,180,232,158,2.0,0.9,-0.12,
];

const paintConiferNeedles = (cv: ShootRaster, pal: ShootPalette, rng: () => number): void => {
  for (let b = 0; b < CONIFER_RAW.length; b += 7) {
    const [x0, y0, x1, y1, dir] = [
      CONIFER_RAW[b]!,
      CONIFER_RAW[b + 1]!,
      CONIFER_RAW[b + 2]!,
      CONIFER_RAW[b + 3]!,
      CONIFER_RAW[b + 6]! * Math.PI,
    ];
    const steps = Math.floor(Math.hypot(x1 - x0, y1 - y0) / 3.1);
    for (let i = 0; i <= steps; i += 1) {
      const t = i / Math.max(1, steps);
      const [sx, sy] = [lerp(x0, x1, t), lerp(y0, y1, t)];
      const needleLen = lerp(40, 22, t * 0.6) * (0.88 + rng() * 0.24);
      for (const side of [-1, 1, -0.52, 0.52, -0.2, 0.2] as const) {
        const nAng = dir + side * (0.64 + rng() * 0.2) + (rng() - 0.5) * 0.12;
        const zBase = (Math.abs(side) < 0.3 ? 0.72 : 0.36) + t * 0.22 + rng() * 0.08;
        drawTwigSegment(
          cv,
          [sx, sy, sx + Math.cos(nAng) * needleLen, sy + Math.sin(nAng) * needleLen, 1.95, 0.75],
          mixLin(pal.shade, pal.mid, clamp(zBase * 0.75, 0, 1)),
          mixLin(pal.mid, t > 0.7 ? pal.accent : pal.sun, clamp(zBase, 0, 1)),
          zBase,
          0.56,
        );
      }
    }
  }
};

const buildConiferBough = (): ShootRaster => {
  const cv = createShootRaster('conifer');
  const rng = createMulberry32(9323);
  const [bDark, bLight] = [toLinTriple([0.25, 0.15, 0.09]), toLinTriple([0.44, 0.27, 0.17])];
  drawFlatTwigs(cv, CONIFER_RAW, bDark, bLight, 0.26, 7);
  paintConiferNeedles(cv, SHOOT_PALETTES.conifer, rng);
  return cv;
};

const buildBoxwoodShoot = (): ShootRaster => {
  const cv = createShootRaster('boxwood');
  const rng = createMulberry32(6427);
  const pal = SHOOT_PALETTES.boxwood;
  const [bDark, bLight] = [toLinTriple([0.2, 0.14, 0.09]), toLinTriple([0.34, 0.25, 0.16])];
  for (let s = 0; s < 8; s += 1) {
    const bx = 30 + s * 28 + (rng() - 0.5) * 8;
    // prettier-ignore
    drawTwigSegment(cv, [bx, 252, bx + (bx - 128) * 0.22, 42 + rng() * 30, 2.4, 1.0], bDark, bLight, 0.2);
  }
  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = 0; i < 88; i += 1) {
      const [bx, by, lenPx] = [18 + rng() * 220, 32 + rng() * 212, 32 + rng() * 14];
      const ang = -Math.PI * 0.5 + ((bx - 128) / 128) * 0.45 + (rng() - 0.5) * 0.6;
      const layerZ = pass * 0.28 + (1 - by / 256) * 0.24 + rng() * 0.1;
      // prettier-ignore
      stampSpeciesLeaf(cv, { species: 'boxwood', bx, by, ang, lenPx, widPx: lenPx * 0.42, layerZ, shade: pal.shade, mid: pal.mid, sun: i % 5 === 0 ? pal.accent : pal.sun });
    }
  }
  return cv;
};

const clampIn = (v: number, s: number): number =>
  clamp(v, SHOOT_QUADRANT_GUTTER, s - 1 - SHOOT_QUADRANT_GUTTER);

interface PbrBuffers {
  readonly baseRgba: Uint8Array;
  readonly ormhRgba: Uint8Array;
  readonly normalRgba: Uint8Array;
}

const writeQuadrantPixel = (
  q: ShootRaster,
  qx: number,
  qy: number,
  x: number,
  y: number,
  nOut: Float32Array,
  bufs: PbrBuffers,
): void => {
  const s = q.size;
  const step = Math.max(1, Math.round(s / 64));
  const [sx, sy] = [clampIn(x, s), clampIn(y, s)];
  const [src, dst] = [sy * s + sx, ((qy + y) * SHOOT_ATLAS_SIZE + (qx + x)) * 4];
  const hAt = (hx: number, hy: number): number =>
    q.height[clamp(hy, 0, s - 1) * s + clamp(hx, 0, s - 1)]!;
  bufs.baseRgba[dst] = Math.round(linearChannelToSrgb(q.rLin[src]!) * 255);
  bufs.baseRgba[dst + 1] = Math.round(linearChannelToSrgb(q.gLin[src]!) * 255);
  bufs.baseRgba[dst + 2] = Math.round(linearChannelToSrgb(q.bLin[src]!) * 255);
  bufs.baseRgba[dst + 3] = q.alpha[src] ? 255 : 0;
  const c = hAt(sx, sy);
  const near = (hAt(sx - 1, sy) + hAt(sx + 1, sy) + hAt(sx, sy - 1) + hAt(sx, sy + 1)) * 0.25;
  // prettier-ignore
  const wide = (hAt(sx - step, sy - step) + hAt(sx + step, sy - step) + hAt(sx - step, sy + step) + hAt(sx + step, sy + step)) * 0.25;
  bufs.ormhRgba[dst] = Math.round(computePixelCavityAo(c, near, wide, 1.0) * 255);
  bufs.ormhRgba[dst + 1] = Math.round(clamp(q.rough[src]!, 0.04, 1) * 255);
  bufs.ormhRgba[dst + 2] = 0;
  bufs.ormhRgba[dst + 3] = Math.round(clamp(c, 0, 1) * 255);
  // prettier-ignore
  writeSobelNormal(nOut, 0, hAt(sx-1,sy-1), hAt(sx,sy-1), hAt(sx+1,sy-1), hAt(sx-1,sy), hAt(sx+1,sy), hAt(sx-1,sy+1), hAt(sx,sy+1), hAt(sx+1,sy+1), 0.025*s);
  bufs.normalRgba[dst] = Math.round((nOut[0]! * 0.5 + 0.5) * 255);
  bufs.normalRgba[dst + 1] = Math.round((nOut[1]! * 0.5 + 0.5) * 255);
  bufs.normalRgba[dst + 2] = Math.round((nOut[2]! * 0.5 + 0.5) * 255);
  bufs.normalRgba[dst + 3] = 255;
};

const writeQuadrantPbr = (q: ShootRaster, qx: number, qy: number, bufs: PbrBuffers): void => {
  const nOut = new Float32Array(3);
  for (let y = 0; y < q.size; y += 1) {
    for (let x = 0; x < q.size; x += 1) {
      writeQuadrantPixel(q, qx, qy, x, y, nOut, bufs);
    }
  }
};

const getShootAtlas = createLazyValue<BotanicalShootAtlas>(() => {
  const quadrants: Record<ShootSpecies, ShootRaster> = {
    oak: buildOakShoot(),
    birch: buildBirchShoot(),
    conifer: buildConiferBough(),
    boxwood: buildBoxwoodShoot(),
  };
  const byteLen = SHOOT_ATLAS_SIZE * SHOOT_ATLAS_SIZE * 4;
  const bufs: PbrBuffers = {
    baseRgba: new Uint8Array(byteLen),
    ormhRgba: new Uint8Array(byteLen),
    normalRgba: new Uint8Array(byteLen),
  };
  for (const [sp, qx, qy] of [
    ['oak', 0, 0],
    ['birch', SHOOT_QUADRANT_SIZE, 0],
    ['conifer', 0, SHOOT_QUADRANT_SIZE],
    ['boxwood', SHOOT_QUADRANT_SIZE, SHOOT_QUADRANT_SIZE],
  ] as const) {
    writeQuadrantPbr(quadrants[sp], qx, qy, bufs);
  }
  // prettier-ignore
  return { width: SHOOT_ATLAS_SIZE, height: SHOOT_ATLAS_SIZE, quadrantSize: SHOOT_QUADRANT_SIZE, gutterPx: SHOOT_QUADRANT_GUTTER, ...bufs, quadrants };
});

/** Returns the cached 512x512 (2x2 quadrants of 256x256 with 2px gutter) PBR Botanical Shoot Atlas. */
export const buildBotanicalShootAtlas = (): BotanicalShootAtlas => getShootAtlas();
