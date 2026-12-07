import { clamp } from '@ashfox/internal-contracts';
import { linearChannelToSrgb } from '../colorSpace';
import type { LinearTriple } from './contract';
import { computePixelCavityAo, writeSobelNormal } from './noise';

export const SHOOT_QUADRANT_SIZE = 256;
export const SHOOT_QUADRANT_GUTTER = 2;
export const SHOOT_ATLAS_SIZE = 512;

export type ShootSpecies = 'oak' | 'birch' | 'conifer' | 'boxwood';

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

export interface ShootPbrBuffers {
  readonly baseRgba: Uint8Array;
  readonly ormhRgba: Uint8Array;
  readonly normalRgba: Uint8Array;
}

const NEIGHBORS_8: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

const NEIGHBORS_4: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

// Sub-cutoff alpha skirt (98/255 = 0.384 < 0.5): invisible at mip0, preserves silhouette at mip1+.
const MIP_COVERAGE_SKIRT_ALPHA = 98;
const DILATION_PASSES = 8;

const sampleDilatedNeighbor = (
  cv: ShootRaster,
  filled: Uint8Array,
  x: number,
  y: number,
  dst: number,
): boolean => {
  const s = cv.size;
  let [rS, gS, bS, hS, roS, cnt] = [0, 0, 0, 0, 0, 0];
  for (const [dx, dy] of NEIGHBORS_8) {
    const [nx, ny] = [x + dx, y + dy];
    if (nx < 0 || nx >= s || ny < 0 || ny >= s) continue;
    const ni = ny * s + nx;
    if (filled[ni] === 0) continue;
    rS += cv.rLin[ni]!;
    gS += cv.gLin[ni]!;
    bS += cv.bLin[ni]!;
    hS += cv.height[ni]!;
    roS += cv.rough[ni]!;
    cnt += 1;
  }
  if (cnt === 0) return false;
  cv.rLin[dst] = rS / cnt;
  cv.gLin[dst] = gS / cnt;
  cv.bLin[dst] = bS / cnt;
  cv.height[dst] = hS / cnt;
  cv.rough[dst] = roS / cnt;
  return true;
};

const runDilationPass = (cv: ShootRaster, filled: Uint8Array, nextFilled: Uint8Array): void => {
  const s = cv.size;
  nextFilled.set(filled);
  for (let y = 0; y < s; y += 1) {
    for (let x = 0; x < s; x += 1) {
      const i = y * s + x;
      if (filled[i] !== 0) continue;
      if (sampleDilatedNeighbor(cv, filled, x, y, i)) nextFilled[i] = 1;
    }
  }
  filled.set(nextFilled);
};

const hasOpaqueNeighbor4 = (alpha: Uint8Array, x: number, y: number, s: number): boolean => {
  for (const [dx, dy] of NEIGHBORS_4) {
    const [nx, ny] = [x + dx, y + dy];
    if (nx >= 0 && nx < s && ny >= 0 && ny < s && alpha[ny * s + nx] === 255) return true;
  }
  return false;
};

/**
 * Dilates opaque leaf RGB/height/roughness into transparent texels (zero dark mip fringing)
 * and adds a sub-cutoff edge alpha skirt so mip1+ retains dense canopy coverage.
 */
export const finalizeShootRaster = (cv: ShootRaster, fallbackRgb: LinearTriple): void => {
  const s = cv.size;
  const count = s * s;
  const filled = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    if (cv.alpha[i]! > 0) {
      cv.alpha[i] = 255;
      filled[i] = 1;
    }
  }
  const nextFilled = new Uint8Array(count);
  for (let p = 0; p < DILATION_PASSES; p += 1) runDilationPass(cv, filled, nextFilled);
  for (let i = 0; i < count; i += 1) {
    if (filled[i] !== 0) continue;
    cv.rLin[i] = fallbackRgb[0];
    cv.gLin[i] = fallbackRgb[1];
    cv.bLin[i] = fallbackRgb[2];
  }
  const origAlpha = cv.alpha.slice();
  const margin = SHOOT_QUADRANT_GUTTER + 1;
  for (let y = margin; y < s - margin; y += 1) {
    for (let x = margin; x < s - margin; x += 1) {
      const i = y * s + x;
      if (origAlpha[i] === 0 && hasOpaqueNeighbor4(origAlpha, x, y, s)) {
        cv.alpha[i] = MIP_COVERAGE_SKIRT_ALPHA;
      }
    }
  }
};

const clampIn = (v: number, s: number): number =>
  clamp(v, SHOOT_QUADRANT_GUTTER, s - 1 - SHOOT_QUADRANT_GUTTER);

const writeQuadrantPixel = (
  q: ShootRaster,
  qx: number,
  qy: number,
  x: number,
  y: number,
  nOut: Float32Array,
  bufs: ShootPbrBuffers,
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
  bufs.baseRgba[dst + 3] = q.alpha[src]!;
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

/** Writes one finalized 256x256 species quadrant (with 2px clamped gutter) into the 512x512 atlas. */
export const writeShootQuadrantPbr = (
  q: ShootRaster,
  qx: number,
  qy: number,
  bufs: ShootPbrBuffers,
): void => {
  const nOut = new Float32Array(3);
  for (let y = 0; y < q.size; y += 1) {
    for (let x = 0; x < q.size; x += 1) {
      writeQuadrantPixel(q, qx, qy, x, y, nOut, bufs);
    }
  }
};
