import { STOCK_QUALITY } from '../quality';
/**
 * Deterministic haloed-brick Light Propagation Volume (LPV) CPU reference solver.
 * Stores directional RGB as L1 spherical harmonics `(c0, cX, cY, cZ)` per channel,
 * matching the WebGL2 RGBA16F and native RGBAH/ARGBHalf ping-pong slice shaders.
 */

import {
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_STRIDE,
  VOXEL_GI_CELL_COUNT,
  VOXEL_GI_DIRS6,
  voxelGiCellIndex,
  type VoxelGiTier,
} from './constants';

export const LPV_SH_C0 = 0.28209479;
export const LPV_SH_C1 = 0.48860251;
export const LPV_COS_C0 = 0.88622693;
/** Energy-conserving propagation weights (self + distributed flux strictly contracts < 1). */
export const LPV_SELF_RETAIN = 0.58;
export const LPV_DIRECT_WEIGHT = 0.25;
export const LPV_SIDE_WEIGHT = 0.125;
export const LPV_BOUNCE_REFLECT = 0.65;

export interface VoxelGiBrick {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly cellScaleM: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly opacity: Float32Array;
  readonly transmittance: Float32Array;
  readonly skyVisibility: Float32Array;
  /** Linear albedo RGB per cell (length = cellCount * 3). */
  readonly albedo: Float32Array;
  /** Linear emissive RGB per cell (length = cellCount * 3). */
  readonly emissive: Float32Array;
  /** Directional L1 SH RGB buffers (length = cellCount * 4 each). */
  readonly shR: Float32Array;
  readonly shG: Float32Array;
  readonly shB: Float32Array;
  /** Scratch ping-pong buffers (allocated once per brick, zero per-frame alloc). */
  readonly tmpR: Float32Array;
  readonly tmpG: Float32Array;
  readonly tmpB: Float32Array;
  /** Flags whether baked static bounce is already applied elsewhere (prevents double counting). */
  readonly staticBounceExcluded: boolean;
  generation: number;
  dirty: boolean;
  valid: boolean;
}

const f32 = (n: number): Float32Array => new Float32Array(n);

export const createVoxelGiBrick = (
  cx: number,
  cy: number,
  cz: number,
  cellScaleM: number,
  staticBounceExcluded = true,
): VoxelGiBrick => {
  if (!Number.isInteger(cx) || !Number.isInteger(cy) || !Number.isInteger(cz)) {
    throw new RangeError('VoxelGiBrick coordinates must be integers');
  }
  if (!Number.isFinite(cellScaleM) || cellScaleM <= 0) {
    throw new RangeError(`VoxelGiBrick cellScaleM must be positive finite, got ${cellScaleM}`);
  }
  const span = VOXEL_GI_BRICK_CORE * cellScaleM;
  const [minX, minY, minZ] = [cx * span, cy * span, cz * span];
  const n = VOXEL_GI_CELL_COUNT;
  return {
    cx,
    cy,
    cz,
    cellScaleM,
    boundsMin: [minX, minY, minZ],
    boundsMax: [minX + span, minY + span, minZ + span],
    opacity: f32(n),
    transmittance: f32(n),
    skyVisibility: f32(n).fill(1),
    albedo: f32(n * 3),
    emissive: f32(n * 3),
    shR: f32(n * 4),
    shG: f32(n * 4),
    shB: f32(n * 4),
    tmpR: f32(n * 4),
    tmpG: f32(n * 4),
    tmpB: f32(n * 4),
    staticBounceExcluded,
    generation: 0,
    dirty: true,
    valid: true,
  };
};

const addShDir = (
  buf: Float32Array,
  off: number,
  energy: number,
  dx: number,
  dy: number,
  dz: number,
): void => {
  buf[off] = buf[off]! + energy * LPV_SH_C0;
  buf[off + 1] = buf[off + 1]! + energy * LPV_SH_C1 * dx;
  buf[off + 2] = buf[off + 2]! + energy * LPV_SH_C1 * dy;
  buf[off + 3] = buf[off + 3]! + energy * LPV_SH_C1 * dz;
};

const addShIso = (buf: Float32Array, off: number, energy: number): void => {
  buf[off] = buf[off]! + energy * LPV_SH_C0;
};

const clearBrickSh = (brick: VoxelGiBrick): void => {
  brick.shR.fill(0);
  brick.shG.fill(0);
  brick.shB.fill(0);
};

const isOpaqueCell = (brick: VoxelGiBrick, idx: number): boolean =>
  brick.opacity[idx]! * (1 - brick.transmittance[idx]!) >= 0.99;

const cellPassThrough = (brick: VoxelGiBrick, idx: number): number => {
  const block = brick.opacity[idx]! * (1 - brick.transmittance[idx]!);
  return Math.max(0, Math.min(1, 1 - block));
};

const DIRS6 = VOXEL_GI_DIRS6;

const injectCellBounce = (
  brick: VoxelGiBrick,
  px: number,
  py: number,
  pz: number,
  off4: number,
  skyVis: number,
  sx: number,
  sy: number,
  sz: number,
  sunRgb: readonly [number, number, number],
): void => {
  const stride = VOXEL_GI_BRICK_STRIDE;
  for (let d = 0; d < 6; d += 1) {
    const [dx, dy, dz] = DIRS6[d]!;
    const nx = px + dx;
    const ny = py + dy;
    const nz = pz + dz;
    if (nx < 0 || nx >= stride || ny < 0 || ny >= stride || nz < 0 || nz >= stride) continue;
    const nIdx = voxelGiCellIndex(nx, ny, nz);
    if (!isOpaqueCell(brick, nIdx)) continue;
    // Surface normal points from opaque neighbour back into this air cell (-dx, -dy, -dz).
    const nDotL = Math.max(0, -(dx * sx + dy * sy + dz * sz));
    if (nDotL <= 0) continue;
    const nOff3 = nIdx * 3;
    const k = nDotL * skyVis * LPV_BOUNCE_REFLECT;
    addShDir(brick.shR, off4, sunRgb[0] * brick.albedo[nOff3]! * k, -dx, -dy, -dz);
    addShDir(brick.shG, off4, sunRgb[1] * brick.albedo[nOff3 + 1]! * k, -dx, -dy, -dz);
    addShDir(brick.shB, off4, sunRgb[2] * brick.albedo[nOff3 + 2]! * k, -dx, -dy, -dz);
  }
};

/**
 * Injects sun bounce and #3034 emissive flux into `brick.shR/G/B`.
 * Direct sun light itself is NOT double-counted: only bounced indirect energy from lit surfaces
 * and emissive sources enters the LPV volume.
 */
export const injectLpvBrick = (
  brick: VoxelGiBrick,
  sunDir: readonly [number, number, number],
  sunRgb: readonly [number, number, number],
  emissiveScale = 1,
): void => {
  clearBrickSh(brick);
  if (!brick.valid) return;
  const sLen = Math.hypot(sunDir[0], sunDir[1], sunDir[2]);
  const [sx, sy, sz] =
    sLen > 1e-5 ? [sunDir[0] / sLen, sunDir[1] / sLen, sunDir[2] / sLen] : [0, 1, 0];
  const stride = VOXEL_GI_BRICK_STRIDE;
  for (let pz = 0; pz < stride; pz += 1) {
    for (let px = 0; px < stride; px += 1) {
      for (let py = 0; py < stride; py += 1) {
        const idx = voxelGiCellIndex(px, py, pz);
        const [off4, off3] = [idx * 4, idx * 3];
        const emR = brick.emissive[off3]! * emissiveScale;
        const emG = brick.emissive[off3 + 1]! * emissiveScale;
        const emB = brick.emissive[off3 + 2]! * emissiveScale;
        if (emR > 0 || emG > 0 || emB > 0) {
          addShIso(brick.shR, off4, emR);
          addShIso(brick.shG, off4, emG);
          addShIso(brick.shB, off4, emB);
        }
        if (!isOpaqueCell(brick, idx) && brick.skyVisibility[idx]! > 0) {
          injectCellBounce(brick, px, py, pz, off4, brick.skyVisibility[idx]!, sx, sy, sz, sunRgb);
        }
      }
    }
  }
};

const evalFlux = (buf: Float32Array, off: number, dx: number, dy: number, dz: number): number => {
  const val =
    buf[off]! * LPV_SH_C0 +
    (buf[off + 1]! * dx + buf[off + 2]! * dy + buf[off + 3]! * dz) * LPV_SH_C1;
  return val > 0 ? val : 0;
};

const propagateAxis = (
  brick: VoxelGiBrick,
  srcR: Float32Array,
  srcG: Float32Array,
  srcB: Float32Array,
  dstR: Float32Array,
  dstG: Float32Array,
  dstB: Float32Array,
  px: number,
  py: number,
  pz: number,
  d: number,
): void => {
  const stride = VOXEL_GI_BRICK_STRIDE;
  const [dx, dy, dz] = DIRS6[d]!;
  const nx = px + dx;
  const ny = py + dy;
  const nz = pz + dz;
  if (nx < 0 || nx >= stride || ny < 0 || ny >= stride || nz < 0 || nz >= stride) return;
  const srcIdx = voxelGiCellIndex(px, py, pz);
  const dstIdx = voxelGiCellIndex(nx, ny, nz);
  const sOff = srcIdx * 4;
  const fR = evalFlux(srcR, sOff, dx, dy, dz);
  const fG = evalFlux(srcG, sOff, dx, dy, dz);
  const fB = evalFlux(srcB, sOff, dx, dy, dz);
  if (fR <= 1e-6 && fG <= 1e-6 && fB <= 1e-6) return;

  const pass = cellPassThrough(brick, dstIdx);
  if (pass <= 0.01) {
    // Opaque occluding cell: zero transmission (no leak) + colored diffuse bounce back into air cell.
    if (isOpaqueCell(brick, srcIdx)) return;
    const aOff = dstIdx * 3;
    const br = fR * brick.albedo[aOff]! * LPV_BOUNCE_REFLECT * LPV_DIRECT_WEIGHT;
    const bg = fG * brick.albedo[aOff + 1]! * LPV_BOUNCE_REFLECT * LPV_DIRECT_WEIGHT;
    const bb = fB * brick.albedo[aOff + 2]! * LPV_BOUNCE_REFLECT * LPV_DIRECT_WEIGHT;
    addShDir(dstR, sOff, br, -dx, -dy, -dz);
    addShDir(dstG, sOff, bg, -dx, -dy, -dz);
    addShDir(dstB, sOff, bb, -dx, -dy, -dz);
    return;
  }

  const dOff = dstIdx * 4;
  const wDirect = LPV_DIRECT_WEIGHT * pass;
  addShDir(dstR, dOff, fR * wDirect, dx, dy, dz);
  addShDir(dstG, dOff, fG * wDirect, dx, dy, dz);
  addShDir(dstB, dOff, fB * wDirect, dx, dy, dz);

  // Side-lobe re-projection to the 4 orthogonal faces of the receiving cell.
  const wSide = LPV_SIDE_WEIGHT * pass;
  for (let sd = 0; sd < 6; sd += 1) {
    const [sx, sy, sz] = DIRS6[sd]!;
    if (sx * dx + sy * dy + sz * dz !== 0) continue;
    addShDir(dstR, dOff, fR * wSide, sx, sy, sz);
    addShDir(dstG, dOff, fG * wSide, sx, sy, sz);
    addShDir(dstB, dOff, fB * wSide, sx, sy, sz);
  }
};

/** Executes one energy-conserving ping-pong propagation pass from `src` into `dst`. */
export const propagateLpvStep = (
  brick: VoxelGiBrick,
  srcR: Float32Array,
  srcG: Float32Array,
  srcB: Float32Array,
  dstR: Float32Array,
  dstG: Float32Array,
  dstB: Float32Array,
): void => {
  for (let i = 0; i < srcR.length; i += 1) {
    dstR[i] = srcR[i]! * LPV_SELF_RETAIN;
    dstG[i] = srcG[i]! * LPV_SELF_RETAIN;
    dstB[i] = srcB[i]! * LPV_SELF_RETAIN;
  }
  const stride = VOXEL_GI_BRICK_STRIDE;
  for (let pz = 0; pz < stride; pz += 1) {
    for (let px = 0; px < stride; px += 1) {
      for (let py = 0; py < stride; py += 1) {
        for (let d = 0; d < 6; d += 1) {
          propagateAxis(brick, srcR, srcG, srcB, dstR, dstG, dstB, px, py, pz, d);
        }
      }
    }
  }
};

/** Runs `iterations` (2/3/4 by tier) ping-pong LPV passes on a single brick. */
export const solveVoxelGiBrick = (
  brick: VoxelGiBrick,
  tier: VoxelGiTier,
  sunDir: readonly [number, number, number],
  sunRgb: readonly [number, number, number],
  emissiveScale = 1,
): void => {
  if (!brick.valid) {
    clearBrickSh(brick);
    brick.dirty = false;
    return;
  }
  const iters = STOCK_QUALITY[tier].gi.propagationIterations;
  injectLpvBrick(brick, sunDir, sunRgb, emissiveScale);
  for (let i = 0; i < iters; i += 1) {
    propagateLpvStep(brick, brick.shR, brick.shG, brick.shB, brick.tmpR, brick.tmpG, brick.tmpB);
    brick.shR.set(brick.tmpR);
    brick.shG.set(brick.tmpG);
    brick.shB.set(brick.tmpB);
  }
  brick.generation += 1;
  brick.dirty = false;
};
