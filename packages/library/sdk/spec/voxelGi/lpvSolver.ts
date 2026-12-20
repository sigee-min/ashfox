/**
 * Deterministic haloed-brick Light Propagation Volume (LPV) CPU reference solver.
 * Stores directional RGB as L1 spherical harmonics `(c0, cX, cY, cZ)` per channel,
 * matching the WebGL2 RGBA16F and native RGBAH/ARGBHalf ping-pong slice shaders.
 */

import {
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_BRICK_STRIDE,
  VOXEL_GI_CELL_COUNT,
  VOXEL_GI_NEUTRAL_SAMPLE,
  VOXEL_GI_TIERS,
  voxelGiBrickKey,
  voxelGiCellIndex,
  type VoxelGiSample,
  type VoxelGiTier,
} from './index';

export const LPV_SH_C0 = 0.28209479;
export const LPV_SH_C1 = 0.48860251;
export const LPV_COS_C0 = 0.88622693;
export const LPV_COS_C1 = 1.02332671;
/** Energy-conserving propagation weights (`direct + 4 * side = 0.75 <= 1`). */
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
  const minX = cx * span;
  const minY = cy * span;
  const minZ = cz * span;
  return {
    cx,
    cy,
    cz,
    cellScaleM,
    boundsMin: [minX, minY, minZ],
    boundsMax: [minX + span, minY + span, minZ + span],
    opacity: new Float32Array(VOXEL_GI_CELL_COUNT),
    transmittance: new Float32Array(VOXEL_GI_CELL_COUNT),
    skyVisibility: new Float32Array(VOXEL_GI_CELL_COUNT).fill(1),
    albedo: new Float32Array(VOXEL_GI_CELL_COUNT * 3),
    emissive: new Float32Array(VOXEL_GI_CELL_COUNT * 3),
    shR: new Float32Array(VOXEL_GI_CELL_COUNT * 4),
    shG: new Float32Array(VOXEL_GI_CELL_COUNT * 4),
    shB: new Float32Array(VOXEL_GI_CELL_COUNT * 4),
    tmpR: new Float32Array(VOXEL_GI_CELL_COUNT * 4),
    tmpG: new Float32Array(VOXEL_GI_CELL_COUNT * 4),
    tmpB: new Float32Array(VOXEL_GI_CELL_COUNT * 4),
    staticBounceExcluded,
    generation: 0,
    dirty: true,
    valid: true,
  };
};

/** Validates brick array lengths and numeric metadata (fail-closed). */
export const validateVoxelGiBrick = (brick: VoxelGiBrick): string | null => {
  if (!Number.isFinite(brick.cellScaleM) || brick.cellScaleM <= 0) {
    return 'Brick cellScaleM must be positive finite';
  }
  if (brick.opacity.length !== VOXEL_GI_CELL_COUNT) return 'Invalid opacity length';
  if (brick.transmittance.length !== VOXEL_GI_CELL_COUNT) return 'Invalid transmittance length';
  if (brick.skyVisibility.length !== VOXEL_GI_CELL_COUNT) return 'Invalid skyVisibility length';
  if (brick.albedo.length !== VOXEL_GI_CELL_COUNT * 3) return 'Invalid albedo length';
  if (brick.emissive.length !== VOXEL_GI_CELL_COUNT * 3) return 'Invalid emissive length';
  if (
    brick.shR.length !== VOXEL_GI_CELL_COUNT * 4 ||
    brick.shG.length !== VOXEL_GI_CELL_COUNT * 4 ||
    brick.shB.length !== VOXEL_GI_CELL_COUNT * 4
  ) {
    return 'Invalid SH buffer length';
  }
  return null;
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

const isOpaqueCell = (brick: VoxelGiBrick, idx: number): boolean =>
  brick.opacity[idx]! * (1 - brick.transmittance[idx]!) >= 0.99;

const cellPassThrough = (brick: VoxelGiBrick, idx: number): number => {
  const block = brick.opacity[idx]! * (1 - brick.transmittance[idx]!);
  return Math.max(0, Math.min(1, 1 - block));
};

const DIRS6: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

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
  brick.shR.fill(0);
  brick.shG.fill(0);
  brick.shB.fill(0);
  if (!brick.valid) return;
  const sLen = Math.hypot(sunDir[0], sunDir[1], sunDir[2]);
  const sx = sLen > 1e-5 ? sunDir[0] / sLen : 0;
  const sy = sLen > 1e-5 ? sunDir[1] / sLen : 1;
  const sz = sLen > 1e-5 ? sunDir[2] / sLen : 0;
  const stride = VOXEL_GI_BRICK_STRIDE;

  for (let pz = 0; pz < stride; pz += 1) {
    for (let px = 0; px < stride; px += 1) {
      for (let py = 0; py < stride; py += 1) {
        const idx = voxelGiCellIndex(px, py, pz);
        const off4 = idx * 4;
        const off3 = idx * 3;
        const emR = brick.emissive[off3]! * emissiveScale;
        const emG = brick.emissive[off3 + 1]! * emissiveScale;
        const emB = brick.emissive[off3 + 2]! * emissiveScale;
        if (emR > 0 || emG > 0 || emB > 0) {
          addShIso(brick.shR, off4, emR);
          addShIso(brick.shG, off4, emG);
          addShIso(brick.shB, off4, emB);
        }
        if (isOpaqueCell(brick, idx)) continue;
        const skyVis = brick.skyVisibility[idx]!;
        if (skyVis <= 0) continue;
        // Inject secondary sun bounce strictly from lit opaque neighbours (no direct sun double count).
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

/** Executes one ping-pong propagation pass from `src` into `dst` (keeps injected energy in dst). */
export const propagateLpvStep = (
  brick: VoxelGiBrick,
  srcR: Float32Array,
  srcG: Float32Array,
  srcB: Float32Array,
  dstR: Float32Array,
  dstG: Float32Array,
  dstB: Float32Array,
): void => {
  dstR.set(srcR);
  dstG.set(srcG);
  dstB.set(srcB);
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
    brick.shR.fill(0);
    brick.shG.fill(0);
    brick.shB.fill(0);
    brick.dirty = false;
    return;
  }
  const iters = VOXEL_GI_TIERS[tier].propagationIterations;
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

/**
 * Evaluates directional indirect RGB irradiance at cell `(px, py, pz)` for surface normal `n`.
 * Applies cosine-lobe SH projection clamped to non-negative linear radiance.
 */
export const evalBrickIndirect = (
  brick: VoxelGiBrick | null | undefined,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  staticBounceAlreadyApplied = false,
): VoxelGiSample => {
  if (!brick || !brick.valid) return VOXEL_GI_NEUTRAL_SAMPLE;
  const stride = VOXEL_GI_BRICK_STRIDE;
  if (px < 0 || px >= stride || py < 0 || py >= stride || pz < 0 || pz >= stride) {
    return VOXEL_GI_NEUTRAL_SAMPLE;
  }
  const idx = voxelGiCellIndex(px, py, pz);
  const skyVisibility = brick.skyVisibility[idx]!;
  // Prevent double-counting when caller already applied static bounce from the same brick.
  if (staticBounceAlreadyApplied && !brick.staticBounceExcluded) {
    return { r: 0, g: 0, b: 0, skyVisibility, valid: true };
  }
  const nLen = Math.hypot(nx, ny, nz);
  const unx = nLen > 1e-5 ? nx / nLen : 0;
  const uny = nLen > 1e-5 ? ny / nLen : 1;
  const unz = nLen > 1e-5 ? nz / nLen : 0;
  const off = idx * 4;
  const evalCh = (buf: Float32Array): number => {
    const v =
      buf[off]! * LPV_COS_C0 +
      (buf[off + 1]! * unx + buf[off + 2]! * uny + buf[off + 3]! * unz) * LPV_COS_C1;
    return v > 0 ? v : 0;
  };
  return {
    r: evalCh(brick.shR),
    g: evalCh(brick.shG),
    b: evalCh(brick.shB),
    skyVisibility,
    valid: true,
  };
};

const copyShBorder = (
  a: VoxelGiBrick,
  aIdx: number,
  b: VoxelGiBrick,
  bIdx: number,
  blend: boolean,
): void => {
  const ao = aIdx * 4;
  const bo = bIdx * 4;
  for (let c = 0; c < 4; c += 1) {
    const av = blend ? 0.5 * (a.shR[ao + c]! + b.shR[bo + c]!) : b.shR[bo + c]!;
    const gv = blend ? 0.5 * (a.shG[ao + c]! + b.shG[bo + c]!) : b.shG[bo + c]!;
    const bv = blend ? 0.5 * (a.shB[ao + c]! + b.shB[bo + c]!) : b.shB[bo + c]!;
    a.shR[ao + c] = av;
    a.shG[ao + c] = gv;
    a.shB[ao + c] = bv;
  }
};

/**
 * Exchanges 1-voxel halo SH data across adjacent bricks along +/-X, +/-Y, +/-Z so chunk borders
 * (including negative-to-positive coordinates like `cx=-1` <-> `cx=0`) stay seamless.
 */
export const exchangeBrickBorders = (pool: ReadonlyMap<string, VoxelGiBrick>): void => {
  const core = VOXEL_GI_BRICK_CORE;
  const halo = VOXEL_GI_BRICK_HALO;
  const last = halo + core - 1;
  const max = VOXEL_GI_BRICK_STRIDE - 1;
  for (const brick of pool.values()) {
    if (!brick.valid) continue;
    const nx = pool.get(voxelGiBrickKey(brick.cx + 1, brick.cy, brick.cz));
    if (nx && nx.valid) {
      for (let py = 0; py < VOXEL_GI_BRICK_STRIDE; py += 1) {
        for (let pz = 0; pz < VOXEL_GI_BRICK_STRIDE; pz += 1) {
          copyShBorder(
            brick,
            voxelGiCellIndex(max, py, pz),
            nx,
            voxelGiCellIndex(halo, py, pz),
            false,
          );
          copyShBorder(
            nx,
            voxelGiCellIndex(0, py, pz),
            brick,
            voxelGiCellIndex(last, py, pz),
            false,
          );
          // Blend shared seam face symmetrically for zero discontinuity.
          copyShBorder(
            brick,
            voxelGiCellIndex(last, py, pz),
            nx,
            voxelGiCellIndex(halo, py, pz),
            true,
          );
          copyShBorder(
            nx,
            voxelGiCellIndex(halo, py, pz),
            brick,
            voxelGiCellIndex(last, py, pz),
            false,
          );
        }
      }
    }
    const nz = pool.get(voxelGiBrickKey(brick.cx, brick.cy, brick.cz + 1));
    if (nz && nz.valid) {
      for (let py = 0; py < VOXEL_GI_BRICK_STRIDE; py += 1) {
        for (let px = 0; px < VOXEL_GI_BRICK_STRIDE; px += 1) {
          copyShBorder(
            brick,
            voxelGiCellIndex(px, py, max),
            nz,
            voxelGiCellIndex(px, py, halo),
            false,
          );
          copyShBorder(
            nz,
            voxelGiCellIndex(px, py, 0),
            brick,
            voxelGiCellIndex(px, py, last),
            false,
          );
          copyShBorder(
            brick,
            voxelGiCellIndex(px, py, last),
            nz,
            voxelGiCellIndex(px, py, halo),
            true,
          );
          copyShBorder(
            nz,
            voxelGiCellIndex(px, py, halo),
            brick,
            voxelGiCellIndex(px, py, last),
            false,
          );
        }
      }
    }
  }
};

/** Bounded brick pool supporting negative coords, dirty budgets, border exchange and eviction. */
export class VoxelGiBrickPool {
  readonly bricks = new Map<string, VoxelGiBrick>();
  private readonly dirtyQueue: string[] = [];

  set(brick: VoxelGiBrick): void {
    const key = voxelGiBrickKey(brick.cx, brick.cy, brick.cz);
    this.bricks.set(key, brick);
    brick.dirty = true;
    if (!this.dirtyQueue.includes(key)) this.dirtyQueue.push(key);
  }

  get(cx: number, cy: number, cz: number): VoxelGiBrick | undefined {
    return this.bricks.get(voxelGiBrickKey(cx, cy, cz));
  }

  /** Evicts a brick immediately, clearing SH buffers and scrubbing neighbour halo faces. */
  evict(cx: number, cy: number, cz: number): boolean {
    const key = voxelGiBrickKey(cx, cy, cz);
    const brick = this.bricks.get(key);
    if (!brick) return false;
    brick.valid = false;
    brick.shR.fill(0);
    brick.shG.fill(0);
    brick.shB.fill(0);
    brick.emissive.fill(0);
    this.bricks.delete(key);
    const qIdx = this.dirtyQueue.indexOf(key);
    if (qIdx >= 0) this.dirtyQueue.splice(qIdx, 1);
    const max = VOXEL_GI_BRICK_STRIDE - 1;
    const clearPlane = (nb: VoxelGiBrick | undefined, axis: 'x' | 'z', coord: number): void => {
      if (!nb || !nb.valid) return;
      for (let py = 0; py < VOXEL_GI_BRICK_STRIDE; py += 1) {
        for (let t = 0; t < VOXEL_GI_BRICK_STRIDE; t += 1) {
          const idx =
            axis === 'x' ? voxelGiCellIndex(coord, py, t) : voxelGiCellIndex(t, py, coord);
          const off = idx * 4;
          nb.shR.fill(0, off, off + 4);
          nb.shG.fill(0, off, off + 4);
          nb.shB.fill(0, off, off + 4);
        }
      }
      nb.dirty = true;
      const nKey = voxelGiBrickKey(nb.cx, nb.cy, nb.cz);
      if (!this.dirtyQueue.includes(nKey)) this.dirtyQueue.push(nKey);
    };
    clearPlane(this.get(cx + 1, cy, cz), 'x', 0);
    clearPlane(this.get(cx - 1, cy, cz), 'x', max);
    clearPlane(this.get(cx, cy, cz + 1), 'z', 0);
    clearPlane(this.get(cx, cy, cz - 1), 'z', max);
    return true;
  }

  /** Updates up to `VOXEL_GI_TIERS[tier].dirtyBricksPerFrame` dirty bricks and exchanges borders. */
  step(
    tier: VoxelGiTier,
    sunDir: readonly [number, number, number],
    sunRgb: readonly [number, number, number],
    emissiveScale = 1,
  ): number {
    const budget = VOXEL_GI_TIERS[tier].dirtyBricksPerFrame;
    let updated = 0;
    while (updated < budget && this.dirtyQueue.length > 0) {
      const key = this.dirtyQueue.shift()!;
      const brick = this.bricks.get(key);
      if (!brick || !brick.valid) continue;
      solveVoxelGiBrick(brick, tier, sunDir, sunRgb, emissiveScale);
      updated += 1;
    }
    if (updated > 0) exchangeBrickBorders(this.bricks);
    return updated;
  }

  pendingDirtyCount(): number {
    return this.dirtyQueue.length;
  }

  dispose(): void {
    this.bricks.clear();
    this.dirtyQueue.length = 0;
  }
}
