import { filterRelief } from './relief';
import { clamp01 } from '@ashfox/internal-contracts';
import type { SurfaceTilePx } from '../../../../library/sdk/spec/surface';
import { hash2d } from '../../math/noise';
import { linearToSrgbByte } from '../colorSpace';
import type { LinearTriple, ProceduralSurface, ProceduralTileFn, TexelSample } from './contract';

export const fract = (x: number): number => x - Math.floor(x);

export const clampRange = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

export const mixRgb = (a: LinearTriple, b: LinearTriple, t: number): LinearTriple => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

export const wrapIdx = (value: number, mod: number): number => {
  if (value >= 0) {
    if (value < mod) return value + 0;
    const r = value - mod;
    return r < mod ? r : value % mod;
  }
  if (value >= -mod) {
    const r = value + mod;
    return r === mod ? 0 : r;
  }
  return ((value % mod) + mod) % mod;
};

const c4Orbit = (
  x: number,
  y: number,
  rx: number,
  ry: number,
): readonly [number, number, number] => {
  let bx = x;
  let by = y;
  let k = 0;
  if (ry < bx || (ry === bx && x < by)) {
    bx = ry;
    by = x;
    k = 1;
  }
  if (rx < bx || (rx === bx && ry < by)) {
    bx = rx;
    by = ry;
    k = 2;
  }
  if (y < bx || (y === bx && rx < by)) {
    bx = y;
    by = rx;
    k = 3;
  }
  return [bx, by, k];
};

export const vertexHash = (
  ix: number,
  iy: number,
  px: number,
  py: number,
  seed: number,
  c4: boolean,
): number => {
  if (!c4 || px !== py) return hash2d(ix, iy, seed);
  const x = ix >= 0 && ix < px ? ix : wrapIdx(ix, px);
  const y = iy >= 0 && iy < px ? iy : wrapIdx(iy, px);
  const [bx, by] = c4Orbit(x, y, x === 0 ? 0 : px - x, y === 0 ? 0 : px - y);
  return hash2d(bx, by, seed);
};

interface TileNoiseRowSlot {
  px: number;
  py: number;
  seed: number;
  c4: boolean;
  v: number;
  sy: number;
  row0: Float64Array;
  row1: Float64Array;
}

const TILE_NOISE_SLOTS = 64;
const tileNoisePool: TileNoiseRowSlot[] = Array.from({ length: TILE_NOISE_SLOTS }, () => ({
  px: -1,
  py: -1,
  seed: 0,
  c4: false,
  v: NaN,
  sy: 0,
  row0: new Float64Array(65),
  row1: new Float64Array(65),
}));

const tileNoiseBucket = (px: number, py: number, seed: number, c4: boolean): number =>
  (Math.imul(px ^ (py << 9) ^ (c4 ? 0x5555 : 0), 0x9e3779b1) ^ Math.imul(seed, 0x85ebca6b)) >>> 26;

const fillTileNoiseRows = (
  slot: TileNoiseRowSlot,
  v: number,
  px: number,
  py: number,
  seed: number,
  c4: boolean,
): void => {
  const fy = (v - Math.floor(v)) * py;
  const y0 = Math.floor(fy);
  const ty = fy - y0;
  slot.sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const iy0 = y0 >= py ? 0 : y0;
  const iy1 = iy0 + 1 >= py ? 0 : iy0 + 1;
  const nx = Math.ceil(px);
  if (slot.row0.length <= nx) {
    slot.row0 = new Float64Array(nx + 1);
    slot.row1 = new Float64Array(nx + 1);
  }
  const r0 = slot.row0;
  const r1 = slot.row1;
  for (let ix = 0; ix < nx; ix += 1) {
    r0[ix] = vertexHash(ix, iy0, px, py, seed, c4);
    r1[ix] = vertexHash(ix, iy1, px, py, seed, c4);
  }
  r0[nx] = r0[0]!;
  r1[nx] = r1[0]!;
  slot.px = px;
  slot.py = py;
  slot.seed = seed;
  slot.c4 = c4;
  slot.v = v;
};

/** Fast toroidal value noise in `[0, 1]` with row caching and optional C4 symmetry. */
export const tileNoiseInt = (
  u: number,
  v: number,
  px: number,
  py: number,
  seed: number,
  c4 = false,
): number => {
  const bucket = tileNoiseBucket(px, py, seed, c4);
  let slot = tileNoisePool[bucket]!;
  if (slot.px !== px || slot.py !== py || slot.seed !== seed || slot.c4 !== c4 || slot.v !== v) {
    const alt = tileNoisePool[bucket ^ 1]!;
    if (alt.px === px && alt.py === py && alt.seed === seed && alt.c4 === c4 && alt.v === v) {
      slot = alt;
    } else {
      if (slot.v === v) slot = alt;
      fillTileNoiseRows(slot, v, px, py, seed, c4);
    }
  }
  const fx = (u >= 0 && u < 1 ? u : u - Math.floor(u)) * px;
  const x0 = fx | 0;
  const tx = fx - x0;
  const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const ix0 = x0 >= px ? 0 : x0;
  const r0 = slot.row0;
  const r1 = slot.row1;
  const a = r0[ix0]!;
  const ab = a + (r0[ix0 + 1]! - a) * sx;
  const c = r1[ix0]!;
  const cd = c + (r1[ix0 + 1]! - c) * sx;
  return ab + (cd - ab) * slot.sy;
};

/** Seamless periodic multi-octave fBM in `[0, 1]` (exact C4 symmetry when `c4` is true). */
export const periodicFbm2 = (
  u: number,
  v: number,
  basePeriodX: number,
  basePeriodY: number,
  octaves: number,
  seed: number,
  c4 = false,
): number => {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let px = c4 ? Math.max(1, Math.round(basePeriodX)) : basePeriodX;
  let py = c4 ? Math.max(1, Math.round(basePeriodY)) : basePeriodY;
  for (let o = 0; o < octaves; o += 1) {
    sum += tileNoiseInt(u, v, px, py, seed + o * 101, c4) * amp;
    norm += amp;
    amp *= 0.5;
    px *= 2;
    py *= 2;
  }
  return sum / norm;
};

/** Precomputed toroidal Voronoi cell grid (bounded cache). */
interface VoronoiGrid {
  readonly cellsX: number;
  readonly cellsY: number;
  readonly jitter: number;
  readonly seed: number;
  readonly c4: boolean;
  readonly dxOff: Float64Array;
  readonly dyOff: Float64Array;
  readonly h1: Float64Array;
  readonly h2: Float64Array;
}

interface VoronoiOut {
  f1: number;
  edge: number;
  cellHash: number;
  cellHash2: number;
}

export const createVoronoiOut = (): VoronoiOut => ({
  f1: 0,
  edge: 0,
  cellHash: 0,
  cellHash2: 0,
});

const MAX_VORONOI_CACHE = 4;
const voronoiCache: VoronoiGrid[] = [];
let lastVoronoiGrid: VoronoiGrid | undefined;

const writeC4VoronoiCell = (
  idx: number,
  ix: number,
  iy: number,
  cellsX: number,
  jitter: number,
  seed: number,
  dxOff: Float64Array,
  dyOff: Float64Array,
  h1: Float64Array,
  h2: Float64Array,
): void => {
  const rx0 = cellsX - 1 - ix;
  const ry0 = cellsX - 1 - iy;
  const [cx, cy, k] = c4Orbit(ix, iy, rx0, ry0);
  const invTurn = (4 - k) & 3;
  const fixed = ix === rx0 && iy === ry0;
  const jx = fixed ? 0 : (hash2d(cx, cy, seed) - 0.5) * jitter;
  const jy = fixed ? 0 : (hash2d(cx, cy, seed + 79) - 0.5) * jitter;
  const rx = [jx, -jy, -jx, jy][invTurn]!;
  const ry = [jy, jx, -jy, -jx][invTurn]!;
  dxOff[idx] = 0.5 + rx;
  dyOff[idx] = 0.5 + ry;
  h1[idx] = hash2d(cx, cy, seed + 193);
  h2[idx] = hash2d(cx, cy, seed + 311);
};

const populateVoronoiCells = (
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
  sym: boolean,
  dxOff: Float64Array,
  dyOff: Float64Array,
  h1: Float64Array,
  h2: Float64Array,
): void => {
  for (let iy = 0; iy < cellsY; iy += 1) {
    const row = iy * cellsX;
    for (let ix = 0; ix < cellsX; ix += 1) {
      const idx = row + ix;
      if (sym) {
        writeC4VoronoiCell(idx, ix, iy, cellsX, jitter, seed, dxOff, dyOff, h1, h2);
        continue;
      }
      dxOff[idx] = 0.5 + (hash2d(ix, iy, seed) - 0.5) * jitter;
      dyOff[idx] = 0.5 + (hash2d(ix, iy, seed + 79) - 0.5) * jitter;
      h1[idx] = hash2d(ix, iy, seed + 193);
      h2[idx] = hash2d(ix, iy, seed + 311);
    }
  }
};

const voronoiGridMatches = (
  entry: VoronoiGrid,
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
  sym: boolean,
): boolean =>
  entry.cellsX === cellsX &&
  entry.cellsY === cellsY &&
  entry.jitter === jitter &&
  entry.seed === seed &&
  entry.c4 === sym;

export const getVoronoiGrid = (
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
  c4 = false,
): VoronoiGrid => {
  const sym = c4 && cellsX === cellsY;
  if (lastVoronoiGrid && voronoiGridMatches(lastVoronoiGrid, cellsX, cellsY, jitter, seed, sym)) {
    return lastVoronoiGrid;
  }
  const hit = voronoiCache.find((e) => voronoiGridMatches(e, cellsX, cellsY, jitter, seed, sym));
  if (hit) {
    lastVoronoiGrid = hit;
    return hit;
  }
  const total = cellsX * cellsY;
  const dxOff = new Float64Array(total);
  const dyOff = new Float64Array(total);
  const h1 = new Float64Array(total);
  const h2 = new Float64Array(total);
  populateVoronoiCells(cellsX, cellsY, jitter, seed, sym, dxOff, dyOff, h1, h2);
  const grid: VoronoiGrid = { cellsX, cellsY, jitter, seed, c4: sym, dxOff, dyOff, h1, h2 };
  if (total <= 4096) {
    if (voronoiCache.length >= MAX_VORONOI_CACHE) voronoiCache.shift();
    voronoiCache.push(grid);
  }
  lastVoronoiGrid = grid;
  return grid;
};

const writeVoronoiOut = (
  grid: VoronoiGrid,
  out: VoronoiOut,
  f1Sq: number,
  f2Sq: number,
  bestIdx: number,
  withF1: boolean,
): void => {
  const f1 = Math.sqrt(f1Sq);
  const f2 = Math.sqrt(f2Sq);
  out.f1 = withF1 ? f1 : 0;
  out.edge = f2 - f1;
  out.cellHash = grid.h1[bestIdx]!;
  out.cellHash2 = grid.h2[bestIdx]!;
};

const evalVoronoiWrap = (
  gx: number,
  gy: number,
  cx: number,
  cy: number,
  grid: VoronoiGrid,
  out: VoronoiOut,
  withF1: boolean,
): void => {
  const { cellsX, cellsY, dxOff, dyOff } = grid;
  let f1Sq = 81;
  let f2Sq = 81;
  let bestIdx = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy + oy;
    const iy = ry < 0 ? ry + cellsY : ry >= cellsY ? ry - cellsY : ry;
    const row = iy * cellsX;
    const dyBase = ry - gy;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx + ox;
      const ix = rx < 0 ? rx + cellsX : rx >= cellsX ? rx - cellsX : rx;
      const idx = row + ix;
      const dx = rx + dxOff[idx]! - gx;
      const dy = dyBase + dyOff[idx]!;
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        f2Sq = f1Sq;
        f1Sq = d2;
        bestIdx = idx;
      } else if (d2 < f2Sq) {
        f2Sq = d2;
      }
    }
  }
  writeVoronoiOut(grid, out, f1Sq, f2Sq, bestIdx, withF1);
};

/** Zero-allocation toroidal Voronoi query using a precomputed `VoronoiGrid`. */
export const evalVoronoiGrid = (
  u: number,
  v: number,
  grid: VoronoiGrid,
  out: VoronoiOut,
  withF1 = false,
): void => {
  const { cellsX, cellsY, dxOff, dyOff } = grid;
  const gx = (u >= 0 && u < 1 ? u : u - Math.floor(u)) * cellsX;
  const gy = (v >= 0 && v < 1 ? v : v - Math.floor(v)) * cellsY;
  const cx = gx | 0;
  const cy = gy | 0;
  if (cx <= 0 || cx + 1 >= cellsX || cy <= 0 || cy + 1 >= cellsY) {
    evalVoronoiWrap(gx, gy, cx, cy, grid, out, withF1);
    return;
  }
  let f1Sq = 81;
  let f2Sq = 81;
  let bestIdx = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy + oy;
    const row = ry * cellsX;
    const dyBase = ry - gy;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx + ox;
      const idx = row + rx;
      const dx = rx + dxOff[idx]! - gx;
      const dy = dyBase + dyOff[idx]!;
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        f2Sq = f1Sq;
        f1Sq = d2;
        bestIdx = idx;
      } else if (d2 < f2Sq) {
        f2Sq = d2;
      }
    }
  }
  writeVoronoiOut(grid, out, f1Sq, f2Sq, bestIdx, withF1);
};

const buildBandWraps = (radii: Int32Array, size: number) => {
  const count = radii.length;
  const plus = new Int32Array(count * size);
  const minus = new Int32Array(count * size);
  for (let b = 0; b < count; b += 1) {
    const rw = radii[b]!;
    const base = b * size;
    for (let i = 0; i < size; i += 1) {
      const ip = i + rw;
      const im = i - rw;
      plus[base + i] = ip >= size ? ip - size : ip;
      minus[base + i] = im < 0 ? im + size : im;
    }
  }
  return { plus, minus };
};

/** Writes one OpenGL +Y tangent-space Sobel normal from a 3x3 height neighborhood. */
export const writeSobelNormal = (
  out: Float32Array,
  idx: number,
  hUL: number,
  hU: number,
  hUR: number,
  hL: number,
  hR: number,
  hDL: number,
  hD: number,
  hDR: number,
  scale: number,
): void => {
  const nx = (-(hUR + 2 * hR + hDR - hUL - 2 * hL - hDL) / 8) * scale;
  const ny = ((hDL + 2 * hD + hDR - hUL - 2 * hU - hUR) / 8) * scale;
  const len = Math.hypot(nx, ny, 1);
  out[idx * 3] = nx / len;
  out[idx * 3 + 1] = ny / len;
  out[idx * 3 + 2] = 1 / len;
};

const CAVITY_REF_SIZE = 128;
const CAVITY_REF_RADII = [1, 4, 8] as const;
const CAVITY_512_RADII = [4, 12, 24, 48] as const;
const CAVITY_AO_FLOOR = 0.35;

/** Distinct integer sample radii scaled from 128 px `[1, 4, 8]`, deduplicated to prevent double counting. */
const scaledCavityRadii = (size: number): readonly number[] => {
  if (size === 512) return CAVITY_512_RADII;
  const radii: number[] = [];
  for (const ref of CAVITY_REF_RADII) {
    const r = Math.max(1, Math.round((ref * size) / CAVITY_REF_SIZE));
    if (radii[radii.length - 1] !== r) radii.push(r);
  }
  return radii;
};

const horizonSin = (dz: number, distSq: number): number =>
  dz > 0 ? dz / Math.sqrt(distSq + dz * dz) : 0;

/**
 * Periodic, isotropic, relief-aware multiscale cavity AO from a binary32 `[0, 1]` height field.
 * Running max horizon per symmetric axis pair avoids double-counting one wall across scales,
 * while zero relief and flat or linearly sloped surfaces stay identically neutral at 1.
 */
const bakeMultiscaleCavityAo = (
  height: Float32Array,
  size: number,
  reliefDepthM: number,
  aoStrength: number,
): Float32Array => {
  const ao = new Float32Array(size * size);
  if (
    size <= 0 ||
    !Number.isFinite(reliefDepthM) ||
    reliefDepthM <= 0 ||
    !Number.isFinite(aoStrength) ||
    aoStrength <= 0
  ) {
    ao.fill(1);
    return ao;
  }
  const invSize = 1 / size;
  const radii = scaledCavityRadii(size);
  const bandCount = radii.length;
  const rWraps = new Int32Array(bandCount);
  const dWraps = new Int32Array(bandCount);
  const axialSqs = new Float64Array(bandCount);
  const diagSqs = new Float64Array(bandCount);
  const invAxials = new Float64Array(bandCount);
  const invDiags = new Float64Array(bandCount);
  for (let b = 0; b < bandCount; b += 1) {
    const r = radii[b]!;
    const d = Math.max(1, Math.round(r * Math.SQRT1_2));
    const axial = r * invSize;
    const diag = d * Math.SQRT2 * invSize;
    rWraps[b] = r % size;
    dWraps[b] = d % size;
    axialSqs[b] = axial * axial;
    diagSqs[b] = diag * diag;
    invAxials[b] = 1 / axial;
    invDiags[b] = 1 / diag;
  }
  const rTab = buildBandWraps(rWraps, size);
  const dTab = buildBandWraps(dWraps, size);
  const halfRelief = reliefDepthM * 0.5;
  const rowPRs = new Int32Array(bandCount);
  const rowMRs = new Int32Array(bandCount);
  const rowPDs = new Int32Array(bandCount);
  const rowMDs = new Int32Array(bandCount);
  for (let y = 0; y < size; y += 1) {
    const rowC = y * size;
    for (let b = 0; b < bandCount; b += 1) {
      const off = b * size + y;
      rowPRs[b] = rTab.plus[off]! * size;
      rowMRs[b] = rTab.minus[off]! * size;
      rowPDs[b] = dTab.plus[off]! * size;
      rowMDs[b] = dTab.minus[off]! * size;
    }
    for (let x = 0; x < size; x += 1) {
      const cScaled = height[rowC + x]! * reliefDepthM;
      let sE = 0;
      let dzE = 0;
      let sqE = 0;
      let sN = 0;
      let dzN = 0;
      let sqN = 0;
      let sNE = 0;
      let dzNE = 0;
      let sqNE = 0;
      let sNW = 0;
      let dzNW = 0;
      let sqNW = 0;
      for (let b = 0; b < bandCount; b += 1) {
        const off = b * size + x;
        const xPR = rTab.plus[off]!;
        const xMR = rTab.minus[off]!;
        const xPD = dTab.plus[off]!;
        const xMD = dTab.minus[off]!;
        const yPR = rowPRs[b]!;
        const yMR = rowMRs[b]!;
        const yPD = rowPDs[b]!;
        const yMD = rowMDs[b]!;
        const invAxial = invAxials[b]!;
        const invDiag = invDiags[b]!;
        const aSq = axialSqs[b]!;
        const dSq = diagSqs[b]!;
        let dz = (height[rowC + xPR]! + height[rowC + xMR]!) * halfRelief - cScaled;
        if (dz * invAxial > sE) {
          sE = dz * invAxial;
          dzE = dz;
          sqE = aSq;
        }
        dz = (height[yPR + x]! + height[yMR + x]!) * halfRelief - cScaled;
        if (dz * invAxial > sN) {
          sN = dz * invAxial;
          dzN = dz;
          sqN = aSq;
        }
        dz = (height[yPD + xPD]! + height[yMD + xMD]!) * halfRelief - cScaled;
        if (dz * invDiag > sNE) {
          sNE = dz * invDiag;
          dzNE = dz;
          sqNE = dSq;
        }
        dz = (height[yPD + xMD]! + height[yMD + xPD]!) * halfRelief - cScaled;
        if (dz * invDiag > sNW) {
          sNW = dz * invDiag;
          dzNW = dz;
          sqNW = dSq;
        }
      }
      const occ =
        (horizonSin(dzE, sqE) +
          horizonSin(dzN, sqN) +
          horizonSin(dzNE, sqNE) +
          horizonSin(dzNW, sqNW)) *
        0.25;
      ao[rowC + x] = clampRange(1 - occ * aoStrength, CAVITY_AO_FLOOR, 1);
    }
  }
  return ao;
};

/** Depth below the mean crown plane, normalized to the deepest low. Flat tiles retain no water. */
export const bakeBasinPotential = (height: Float32Array, depthM: number): Float32Array => {
  const out = new Float32Array(height.length);
  if (depthM <= 0) return out;
  let sum = 0;
  let low = 1;
  for (const h of height) {
    sum += h;
    low = Math.min(low, h);
  }
  const plane = sum / height.length;
  // One height code is the smallest resolved depression in ORMH.
  const range = Math.max(plane - low, 1 / 255);
  for (let i = 0; i < height.length; i++) out[i] = Math.max(0, plane - height[i]!) / range;
  return out;
};

/** Bakes a continuous procedural texel sampler into RGBA8 sRGB, height, cavity AO, basin potential, and roughness. */
export const bakeProceduralSurface = (
  size: SurfaceTilePx,
  metallic: number,
  defaultRegion: string,
  reliefDepthM: number,
  sample: ProceduralTileFn,
  aoStrength = 1.0,
): ProceduralSurface => {
  const count = size * size;
  const rgba = new Uint8Array(count * 4);
  const height = new Float32Array(count);
  const roughness = new Float32Array(count);
  const regions = new Array<string>(count);
  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x += 1) {
      const px: TexelSample = sample((x + 0.5) / size, v, size);
      const i = y * size + x;
      rgba[i * 4] = linearToSrgbByte(px.rgb[0]);
      rgba[i * 4 + 1] = linearToSrgbByte(px.rgb[1]);
      rgba[i * 4 + 2] = linearToSrgbByte(px.rgb[2]);
      rgba[i * 4 + 3] = px.alpha === undefined ? 255 : Math.round(clamp01(px.alpha) * 255);
      height[i] = clamp01(px.height);
      roughness[i] = clamp01(px.roughness);
      regions[i] = px.region ?? defaultRegion;
    }
  }
  const ao = bakeMultiscaleCavityAo(height, size, reliefDepthM, aoStrength);
  filterRelief(height, size);
  const basinPotential = bakeBasinPotential(height, reliefDepthM);
  for (let i = 0; i < count; i += 1) height[i] = height[i]! * reliefDepthM;
  return {
    size,
    rgba,
    height,
    ao,
    basinPotential,
    roughness,
    metallic,
    reliefDepthM,
    regions,
    authored: { height: true, roughness: true },
  };
};
