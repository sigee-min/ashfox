import { fnv1a32 } from '@ashfox/internal-contracts';
import type { GrainTone } from '../../../project/program/syntax/contract';
import { forEachRect, inBounds, ORTHO_OFFSETS, wrapIndex } from '../../rasterKernel';

// ── Coherent noise & hashing ─────────────────────────────────────────────────────────────────

const UINT32 = 0x100000000;
const HALF_UINT32 = UINT32 / 2;
export const GRAIN_SKIP = 255;

const GRAIN_QUANT: readonly (readonly [number, number, number])[] = [
  [0, 0.29, 0.72],
  [0, 0.35, 0.75],
  [1, 0.28, 0.72],
  [2, 0.25, 0.65],
  [2, 0.29, 0.68],
];

const hash3 = (x: number, y: number, z: number, seed: number, stream: number): number => {
  let value =
    Math.imul(x | 0, 0x45d9f3b) ^
    Math.imul(y | 0, 0x119de1f3) ^
    Math.imul(z | 0, 0x3449f5) ^
    Math.imul(seed | 0, 0x27d4eb2d) ^
    Math.imul(stream | 0, 0x165667b1);
  value ^= value >>> 16;
  value = Math.imul(value, 0x45d9f3b);
  value ^= value >>> 13;
  return (value ^ (value >>> 16)) >>> 0;
};

const lerpInt = (left: number, right: number, offset: number, scale: number): number =>
  Math.floor((left * (scale - offset) + right * offset) / scale);

export const coherentValue = (
  [px, py, pz]: readonly [number, number, number],
  [sx, sy, sz]: readonly [number, number, number],
  seed: number,
  stream: number,
): number => {
  const [cx, cy, cz] = [Math.floor(px / sx), Math.floor(py / sy), Math.floor(pz / sz)];
  const [fx, fy, fz] = [wrapIndex(px, sx), wrapIndex(py, sy), wrapIndex(pz, sz)];
  const h = (dx: number, dy: number, dz: number) => hash3(cx + dx, cy + dy, cz + dz, seed, stream);
  const plane = (dz: number) =>
    lerpInt(
      lerpInt(h(0, 0, dz), h(1, 0, dz), fx, sx),
      lerpInt(h(0, 1, dz), h(1, 1, dz), fx, sx),
      fy,
      sy,
    );
  return lerpInt(plane(0), plane(1), fz, sz) >>> 0;
};

export const hashText = (value: string): number => fnv1a32(value);

// ── Deterministic grain tone synthesis ───────────────────────────────────────────────────────

interface GrainSurface {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly direction?: string;
  readonly pointAt: (x: number, y: number) => readonly [number, number, number];
}

const relaxGrainCell = (
  current: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  preserveBoundary: boolean,
): number => {
  const val = current[y * width + x]!;
  if (
    val === GRAIN_SKIP ||
    (preserveBoundary && (x === 0 || y === 0 || x === width - 1 || y === height - 1))
  )
    return val;
  let [min, max, count] = [4, 0, 0];
  for (const [dx, dy] of ORTHO_OFFSETS) {
    const [nx, ny] = [x + dx, y + dy];
    if (!inBounds(nx, ny, width, height)) continue;
    const nv = current[ny * width + nx]!;
    if (nv === GRAIN_SKIP) continue;
    min = Math.min(min, nv);
    max = Math.max(max, nv);
    count += 1;
  }
  if (count === 0) return val;
  const [low, high] = [max - 1, min + 1];
  return low <= high ? Math.max(low, Math.min(high, val)) : Math.round((low + high) / 2);
};

export const computeClusteredGrain = (
  region: GrainSurface,
  gridWidth: number,
  seed: number,
  anchorAt: (idx: number) => number | undefined,
  { cell, midCell }: Extract<GrainTone, { kind: 'cluster' }>,
): Uint8Array<ArrayBufferLike> | null => {
  const { width, height } = region;
  const raw = new Uint8Array(width * height).fill(GRAIN_SKIP);
  let firstAnchor: number | undefined;
  forEachRect(region.x, region.y, width, height, gridWidth, (x, y, idx) => {
    const anchor = anchorAt(idx);
    if (anchor === undefined) return;
    firstAnchor ??= anchor;
    const sample = coherentValue(
      region.pointAt(x, y),
      anchor === 2 ? midCell : cell,
      seed,
      anchor === 2 ? 211 : 307,
    );
    const score = HALF_UINT32 + ((sample - HALF_UINT32) * (anchor === 2 ? 3 : 5)) / 2;
    const norm = Math.max(0, Math.min(UINT32 - 1, score)) / UINT32;
    const [offset, t0, t1] = GRAIN_QUANT[anchor]!;
    raw[y * width + x] = norm < t0 ? offset : norm < t1 ? offset + 1 : offset + 2;
  });
  if (firstAnchor === undefined) return null;
  let current: Uint8Array<ArrayBufferLike> = raw;
  if (firstAnchor === 2) {
    const preserveBoundary = region.direction !== undefined;
    let next: Uint8Array<ArrayBufferLike> = new Uint8Array(raw.length);
    for (let pass = 0; pass < 3; pass += 1) {
      forEachRect(0, 0, width, height, width, (x, y, idx) => {
        next[idx] = relaxGrainCell(current, width, height, x, y, preserveBoundary);
      });
      [current, next] = [next, current];
    }
  }
  return current;
};

/** Sum of squared triangular weights, so every blur radius keeps the same spread. */
const triangleEnergy = (radius: number): number => {
  let sum = 0;
  for (let i = -radius; i <= radius; i += 1) sum += (radius + 1 - Math.abs(i)) ** 2;
  return sum;
};

const blurredNoise = (
  [px, py, pz]: readonly [number, number, number],
  { radius: [rx, ry, rz], salt }: Extract<GrainTone, { kind: 'blur' }>,
  seed: number,
): number => {
  let sum = 0;
  for (let i = -rx; i <= rx; i += 1)
    for (let j = -ry; j <= ry; j += 1)
      for (let k = -rz; k <= rz; k += 1)
        sum +=
          (rx + 1 - Math.abs(i)) *
          (ry + 1 - Math.abs(j)) *
          (rz + 1 - Math.abs(k)) *
          (hash3(px + i, py + j, pz + k, seed, salt) / UINT32 - 0.5);
  return sum / Math.sqrt(triangleEnergy(rx) * triangleEnergy(ry) * triangleEnergy(rz));
};

/** The ramp step one texel takes under a blur or band tone. */
export const toneDeltaAt = (
  region: GrainSurface,
  x: number,
  y: number,
  seed: number,
  tone: Exclude<GrainTone, { kind: 'cluster' }>,
): number => {
  if (tone.kind === 'blur') {
    const value = blurredNoise(region.pointAt(x, y), tone, seed);
    return value < -tone.cut ? -1 : value > tone.cut ? 1 : 0;
  }
  if (tone.checker && ((x + y) & 1) === 1) return 0;
  const norm = coherentValue(region.pointAt(x, y), tone.cell, seed, tone.salt) / UINT32;
  return norm < tone.cut ? -1 : norm > 1 - tone.cut ? 1 : 0;
};
