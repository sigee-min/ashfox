/**
 * Preallocated WebGL2 3D indirection + 1 m pure-voxel brick atlas residency store (#3275).
 * Separates missing bricks (alpha=0), loaded empty bricks (alpha=128), and occupied bricks (alpha=255).
 * Zero per-frame allocations; safe across negative coordinates, eviction, re-entry, and GL restore.
 */
import * as THREE from 'three';
import {
  VOXEL_RAY_BRICK_SIZE,
  VOXEL_RAY_CELL_COUNT,
  VOXEL_RAY_TIERS,
  decodeVoxelRayPayload,
  voxelGiBrickKey,
  type VoxelRayBrick,
  type VoxelRayChunkPayload,
  type VoxelRayTier,
  type VoxelRayTierConfig,
} from '../../../spec/voxelGi';
import { worldChunkFile } from '../../../spec/worldManifest';
import {
  makeNearest3DTex,
  type Phase2RayUniforms,
  type Phase2VoxelGiChunkInput,
} from '../temporalCamera/frame/contracts';

const TIER_FALLBACK_ORDER: readonly VoxelRayTier[] = ['ultra', 'high', 'balanced', 'mobile'];

interface GlCapsLike {
  readonly MAX_3D_TEXTURE_SIZE?: number;
  getParameter?: (pname: number) => unknown;
}

/** Selects the highest ray-grid tier supported by device `MAX_3D_TEXTURE_SIZE`. */
export const selectVoxelRayTierConfig = (
  gl: GlCapsLike | null | undefined,
  isWebGL2: boolean,
  requested: VoxelRayTier,
): { readonly tier: VoxelRayTier; readonly cfg: VoxelRayTierConfig } => {
  if (!isWebGL2 || requested === 'mobile') {
    return { tier: 'mobile', cfg: VOXEL_RAY_TIERS.mobile };
  }
  const max3d = gl?.getParameter
    ? Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE ?? 0x8073) ?? 0)
    : 256;
  const start = Math.max(0, TIER_FALLBACK_ORDER.indexOf(requested));
  for (let i = start; i < TIER_FALLBACK_ORDER.length; i += 1) {
    const tier = TIER_FALLBACK_ORDER[i]!;
    const cfg = VOXEL_RAY_TIERS[tier];
    if (!cfg.enabled) return { tier, cfg };
    const needTex = Math.max(
      cfg.indirectionBricks[0],
      cfg.indirectionBricks[1],
      cfg.indirectionBricks[2],
      cfg.poolBricks[0] * VOXEL_RAY_BRICK_SIZE,
      cfg.poolBricks[1] * VOXEL_RAY_BRICK_SIZE,
      cfg.poolBricks[2] * VOXEL_RAY_BRICK_SIZE,
    );
    if (Number.isFinite(max3d) && max3d >= needTex) return { tier, cfg };
  }
  return { tier: 'mobile', cfg: VOXEL_RAY_TIERS.mobile };
};

/** Fail-closed decoder for `chunks/c_{cx}_{cz}.ray.bin` (`ARAY` v1). */
export const decodeVoxelRayChunk = async (
  input: Phase2VoxelGiChunkInput,
): Promise<VoxelRayChunkPayload | null> => {
  const rayPath = input.rayBinPath;
  if (!rayPath) return null;
  const expectedPath = worldChunkFile(input.cx, input.cz, 'ray');
  if (rayPath !== expectedPath) {
    throw new Error(`Voxel ray payload path mismatch: ${rayPath} != ${expectedPath}`);
  }
  const bytes = await input.readBytes(rayPath);
  if (!bytes || bytes.byteLength === 0) {
    throw new Error(`Voxel ray payload missing for chunk (${input.cx}, ${input.cz})`);
  }
  return decodeVoxelRayPayload(bytes, { cx: input.cx, cz: input.cz });
};

interface RaySlotEntry {
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly slot: number;
  owner: string;
}

interface PendingRayBrick {
  readonly owner: string;
  readonly gen: number;
  readonly brick: VoxelRayBrick;
}

interface OwnedRayChunk {
  readonly cx: number;
  readonly cz: number;
  readonly minBy: number;
  readonly maxBy: number;
  readonly minBx: number;
  readonly maxBx: number;
  readonly minBz: number;
  readonly maxBz: number;
  readonly occupiedKeys: string[];
  pendingCount: number;
}

const RAY_BRICK_PAYLOAD_BYTES = VOXEL_RAY_CELL_COUNT * 8;
const DIRTY_INDIR = 1;
const DIRTY_POOL = 6;
const DIRTY_ALL = 7;

export interface VoxelRayGridDiagnostics {
  readonly tier: VoxelRayTier;
  readonly enabled: boolean;
  readonly maxSteps: number;
  readonly maxReachM: number;
  readonly giRays: number;
  readonly areaShadowRays: number;
  readonly maxBricks: number;
  readonly activeBricks: number;
  readonly emptyBricks: number;
  readonly pendingBricks: number;
  readonly droppedPendingBricks: number;
  readonly pendingBytes: number;
  readonly residentBytes: number;
  readonly dirtyBricksPerFrame: number;
  readonly lastFrameWrites: number;
  readonly textureUploadBytes: number;
  readonly lastTextureUploadBytes: number;
  readonly originBrick: readonly [number, number, number];
  readonly uploadCount: number;
  readonly peakDirtyBatch: number;
}

/**
 * Bounded 3D sparse brick residency manager for 1 m voxel DDA tracing.
 * Maintains strict distinction between missing, loaded-empty, and occupied bricks.
 */
export class VoxelRayGridResidency {
  readonly tier: VoxelRayTier;
  readonly cfg: VoxelRayTierConfig;
  readonly indirectionData: Uint8Array;
  readonly geomData: Uint8Array;
  readonly emissiveData: Uint8Array;
  readonly indirectionTex: THREE.Data3DTexture;
  readonly geomTex: THREE.Data3DTexture;
  readonly emissiveTex: THREE.Data3DTexture;
  private readonly entries = new Map<string, RaySlotEntry>();
  private readonly emptyBricks = new Set<string>();
  private readonly chunkOwners = new Map<string, OwnedRayChunk>();
  private readonly ownerGen = new Map<string, number>();
  private readonly pending: (PendingRayBrick | undefined)[] = [];
  private readonly freeSlots: number[] = [];
  private readonly originBrick: [number, number, number] = [0, 0, 0];
  private pendingHead = 0;
  private genCounter = 0;
  private hasOrigin = false;
  private frameWrites = 0;
  private lastFrameWrites = 0;
  private frameTexMask = 0;
  private textureUploadBytes = 0;
  private lastTexUploadBytes = 0;
  private droppedPendingBricks = 0;
  private uploadCount = 0;
  private peakDirtyBatch = 0;
  private disposed = false;

  constructor(tier: VoxelRayTier, cfg: VoxelRayTierConfig) {
    this.tier = tier;
    this.cfg = cfg;
    const [ix, iy, iz] = cfg.indirectionBricks;
    const [px, py, pz] = cfg.poolBricks;
    const indirLen = Math.max(1, ix * iy * iz) * 4;
    const poolW = Math.max(1, px * VOXEL_RAY_BRICK_SIZE);
    const poolH = Math.max(1, py * VOXEL_RAY_BRICK_SIZE);
    const poolD = Math.max(1, pz * VOXEL_RAY_BRICK_SIZE);
    const poolLen = poolW * poolH * poolD * 4;
    this.indirectionData = new Uint8Array(indirLen);
    this.geomData = new Uint8Array(poolLen);
    this.emissiveData = new Uint8Array(poolLen);
    this.indirectionTex = makeNearest3DTex(
      this.indirectionData,
      Math.max(1, ix),
      Math.max(1, iy),
      Math.max(1, iz),
    );
    this.geomTex = makeNearest3DTex(this.geomData, poolW, poolH, poolD);
    this.emissiveTex = makeNearest3DTex(this.emissiveData, poolW, poolH, poolD);
    for (let i = cfg.maxBricks - 1; i >= 0; i -= 1) this.freeSlots.push(i);
  }

  private indirIdx(bx: number, by: number, bz: number): number {
    const [ix, iy, iz] = this.cfg.indirectionBricks;
    const rx = bx - this.originBrick[0];
    const ry = by - this.originBrick[1];
    const rz = bz - this.originBrick[2];
    if (rx < 0 || ry < 0 || rz < 0 || rx >= ix || ry >= iy || rz >= iz) return -1;
    return ((rz * iy + ry) * ix + rx) * 4;
  }

  private writeIndirCell(bx: number, by: number, bz: number, slot: number, state: 0 | 1 | 2): void {
    const idx = this.indirIdx(bx, by, bz);
    if (idx < 0) return;
    if (state === 0) {
      this.indirectionData[idx] = 0;
      this.indirectionData[idx + 1] = 0;
      this.indirectionData[idx + 2] = 0;
      this.indirectionData[idx + 3] = 0;
    } else if (state === 1) {
      this.indirectionData[idx] = 0;
      this.indirectionData[idx + 1] = 0;
      this.indirectionData[idx + 2] = 0;
      this.indirectionData[idx + 3] = 128;
    } else {
      this.indirectionData[idx] = slot & 255;
      this.indirectionData[idx + 1] = (slot >>> 8) & 255;
      this.indirectionData[idx + 2] = 0;
      this.indirectionData[idx + 3] = 255;
    }
  }

  private writePoolBrick(slot: number, brick: VoxelRayBrick | null): void {
    const [pxCount, pyCount] = this.cfg.poolBricks;
    const poolW = pxCount * VOXEL_RAY_BRICK_SIZE;
    const poolH = pyCount * VOXEL_RAY_BRICK_SIZE;
    const px = slot % pxCount;
    const tmp = Math.floor(slot / pxCount);
    const py = tmp % pyCount;
    const pz = Math.floor(tmp / pyCount);
    const x0 = px * VOXEL_RAY_BRICK_SIZE;
    const y0 = py * VOXEL_RAY_BRICK_SIZE;
    const z0 = pz * VOXEL_RAY_BRICK_SIZE;
    const rowBytes = VOXEL_RAY_BRICK_SIZE * 4;
    for (let lz = 0; lz < VOXEL_RAY_BRICK_SIZE; lz += 1) {
      const dstZ = (z0 + lz) * poolH;
      for (let ly = 0; ly < VOXEL_RAY_BRICK_SIZE; ly += 1) {
        const dstOff = ((dstZ + y0 + ly) * poolW + x0) * 4;
        if (!brick) {
          this.geomData.fill(0, dstOff, dstOff + rowBytes);
          this.emissiveData.fill(0, dstOff, dstOff + rowBytes);
          continue;
        }
        const srcOff = (lz * VOXEL_RAY_BRICK_SIZE + ly) * rowBytes;
        this.geomData.set(brick.albedoOcc.subarray(srcOff, srcOff + rowBytes), dstOff);
        this.emissiveData.set(brick.emissiveRad.subarray(srcOff, srcOff + rowBytes), dstOff);
      }
    }
  }

  private rebuildIndirection(): void {
    this.indirectionData.fill(0);
    for (const key of this.emptyBricks) {
      const [bx, by, bz] = key.split(':').map(Number);
      this.writeIndirCell(bx!, by!, bz!, 0, 1);
    }
    for (const entry of this.entries.values()) {
      this.writeIndirCell(entry.bx, entry.by, entry.bz, entry.slot, 2);
    }
    this.indirectionTex.needsUpdate = true;
  }

  private liveBounds(
    minBx = Infinity,
    maxBx = -Infinity,
    minBy = Infinity,
    maxBy = -Infinity,
    minBz = Infinity,
    maxBz = -Infinity,
  ): readonly [number, number, number, number, number, number] | null {
    for (const c of this.chunkOwners.values()) {
      minBx = Math.min(minBx, c.minBx);
      maxBx = Math.max(maxBx, c.maxBx);
      minBy = Math.min(minBy, c.minBy);
      maxBy = Math.max(maxBy, c.maxBy);
      minBz = Math.min(minBz, c.minBz);
      maxBz = Math.max(maxBz, c.maxBz);
    }
    for (const e of this.entries.values()) {
      minBx = Math.min(minBx, e.bx);
      maxBx = Math.max(maxBx, e.bx);
      minBy = Math.min(minBy, e.by);
      maxBy = Math.max(maxBy, e.by);
      minBz = Math.min(minBz, e.bz);
      maxBz = Math.max(maxBz, e.bz);
    }
    return Number.isFinite(minBx) ? [minBx, maxBx, minBy, maxBy, minBz, maxBz] : null;
  }

  private recenterForBounds(
    minBx?: number,
    maxBx?: number,
    minBy?: number,
    maxBy?: number,
    minBz?: number,
    maxBz?: number,
  ): boolean {
    const bounds = this.liveBounds(minBx, maxBx, minBy, maxBy, minBz, maxBz);
    if (!bounds) {
      this.hasOrigin = false;
      return false;
    }
    const [loX, hiX, loY, hiY, loZ, hiZ] = bounds;
    if (this.hasOrigin && this.fitsWindow(loX, loY, loZ) && this.fitsWindow(hiX, hiY, hiZ)) {
      return false;
    }
    const [ix, iy, iz] = this.cfg.indirectionBricks;
    const nextX = Math.floor((loX + hiX - ix + 1) * 0.5);
    const nextY = Math.floor((loY + hiY - iy + 1) * 0.5);
    const nextZ = Math.floor((loZ + hiZ - iz + 1) * 0.5);
    if (
      this.hasOrigin &&
      nextX === this.originBrick[0] &&
      nextY === this.originBrick[1] &&
      nextZ === this.originBrick[2]
    ) {
      return false;
    }
    this.originBrick[0] = nextX;
    this.originBrick[1] = nextY;
    this.originBrick[2] = nextZ;
    this.hasOrigin = true;
    this.rebuildIndirection();
    return true;
  }

  private fitsWindow(bx: number, by: number, bz: number): boolean {
    return this.indirIdx(bx, by, bz) >= 0;
  }

  private pendingCount(): number {
    return this.pending.length - this.pendingHead;
  }

  private remainingBudget(): number {
    return Math.max(0, this.cfg.dirtyBricksPerFrame - this.frameWrites);
  }

  private markTexDirty(mask: number): void {
    const fresh = mask & ~this.frameTexMask;
    if (fresh === 0) return;
    this.frameTexMask |= fresh;
    let bytes = 0;
    if (fresh & DIRTY_INDIR) {
      this.indirectionTex.needsUpdate = true;
      bytes += this.indirectionData.byteLength;
    }
    if (fresh & 2) {
      this.geomTex.needsUpdate = true;
      bytes += this.geomData.byteLength;
    }
    if (fresh & 4) {
      this.emissiveTex.needsUpdate = true;
      bytes += this.emissiveData.byteLength;
    }
    this.lastTexUploadBytes += bytes;
    this.textureUploadBytes += bytes;
  }

  private recordWrites(count: number): void {
    if (count <= 0) return;
    this.frameWrites += count;
    this.lastFrameWrites += count;
    this.uploadCount += count;
    if (this.frameWrites > this.peakDirtyBatch) this.peakDirtyBatch = this.frameWrites;
  }

  private uploadBrick(owner: string, owned: OwnedRayChunk, brick: VoxelRayBrick): boolean {
    const k = voxelGiBrickKey(brick.bx, brick.by, brick.bz);
    let entry = this.entries.get(k);
    if (!entry) {
      const slot = this.freeSlots.pop();
      if (slot === undefined) return false;
      entry = { bx: brick.bx, by: brick.by, bz: brick.bz, slot, owner };
      this.entries.set(k, entry);
    } else {
      entry.owner = owner;
    }
    this.emptyBricks.delete(k);
    this.writePoolBrick(entry.slot, brick);
    this.writeIndirCell(brick.bx, brick.by, brick.bz, entry.slot, 2);
    owned.occupiedKeys.push(k);
    return true;
  }

  private drainPending(budget: number): number {
    let drained = 0;
    while (
      drained < budget &&
      this.pendingHead < this.pending.length &&
      this.freeSlots.length > 0
    ) {
      const item = this.pending[this.pendingHead];
      this.pending[this.pendingHead] = undefined;
      this.pendingHead += 1;
      if (!item || this.ownerGen.get(item.owner) !== item.gen) continue;
      const owned = this.chunkOwners.get(item.owner);
      if (!owned) continue;
      owned.pendingCount -= 1;
      if (this.uploadBrick(item.owner, owned, item.brick)) drained += 1;
    }
    if (this.pendingHead >= this.pending.length) {
      this.pending.length = 0;
      this.pendingHead = 0;
    }
    if (drained > 0) {
      this.recordWrites(drained);
      this.markTexDirty(DIRTY_ALL);
    }
    return drained;
  }

  private compactPending(excludedOwner: string): void {
    let write = 0;
    for (let read = this.pendingHead; read < this.pending.length; read += 1) {
      const item = this.pending[read];
      if (!item || item.owner === excludedOwner) continue;
      if (this.ownerGen.get(item.owner) !== item.gen) continue;
      this.pending[write] = item;
      write += 1;
    }
    this.pending.length = write;
    this.pendingHead = 0;
  }

  private markEmptyCells(owned: OwnedRayChunk, occupiedSet: ReadonlySet<string>): boolean {
    let changed = false;
    for (let bz = owned.minBz; bz <= owned.maxBz; bz += 1) {
      for (let by = owned.minBy; by <= owned.maxBy; by += 1) {
        for (let bx = owned.minBx; bx <= owned.maxBx; bx += 1) {
          const k = voxelGiBrickKey(bx, by, bz);
          if (occupiedSet.has(k)) continue;
          this.emptyBricks.add(k);
          this.writeIndirCell(bx, by, bz, 0, 1);
          changed = true;
        }
      }
    }
    return changed;
  }

  private stageBrick(
    owner: string,
    gen: number,
    owned: OwnedRayChunk,
    brick: VoxelRayBrick,
    uploaded: number,
  ): boolean {
    this.emptyBricks.delete(voxelGiBrickKey(brick.bx, brick.by, brick.bz));
    if (
      this.pendingCount() === 0 &&
      uploaded < this.remainingBudget() &&
      this.freeSlots.length > 0 &&
      this.uploadBrick(owner, owned, brick)
    ) {
      return true;
    }
    if (this.pendingCount() < this.cfg.maxBricks) {
      this.pending.push({ owner, gen, brick });
      owned.pendingCount += 1;
    } else {
      this.droppedPendingBricks += 1;
    }
    return false;
  }

  /**
   * Commits a decoded chunk payload inside the current frame's aggregate write budget.
   * Empty loaded bricks are marked immediately; deferred occupied bricks stay alpha=0 (unresolved)
   * until a later frame's `flush()` uploads them when budget and pool slots allow.
   */
  commitChunk(
    owner: string,
    payload: VoxelRayChunkPayload,
    chunkSpanM: number,
    originX: number,
    originZ: number,
  ): number {
    if (this.disposed || !this.cfg.enabled) return 0;
    this.removeChunk(owner, false);
    const minBx = Math.floor(originX / VOXEL_RAY_BRICK_SIZE);
    const maxBx = minBx + Math.max(1, Math.round(chunkSpanM / VOXEL_RAY_BRICK_SIZE)) - 1;
    const minBz = Math.floor(originZ / VOXEL_RAY_BRICK_SIZE);
    const maxBz = minBz + Math.max(1, Math.round(chunkSpanM / VOXEL_RAY_BRICK_SIZE)) - 1;
    const gen = (this.genCounter += 1);
    this.ownerGen.set(owner, gen);
    const occupiedSet = new Set<string>();
    for (const b of payload.bricks) occupiedSet.add(voxelGiBrickKey(b.bx, b.by, b.bz));

    let dirtyMask = 0;
    if (this.recenterForBounds(minBx, maxBx, payload.minBy, payload.maxBy, minBz, maxBz)) {
      dirtyMask |= DIRTY_INDIR;
    }

    const owned: OwnedRayChunk = {
      cx: payload.cx,
      cz: payload.cz,
      minBy: payload.minBy,
      maxBy: payload.maxBy,
      minBx,
      maxBx,
      minBz,
      maxBz,
      occupiedKeys: [],
      pendingCount: 0,
    };
    this.chunkOwners.set(owner, owned);
    if (this.markEmptyCells(owned, occupiedSet)) dirtyMask |= DIRTY_INDIR;

    let uploaded = 0;
    for (const brick of payload.bricks) {
      if (this.stageBrick(owner, gen, owned, brick, uploaded)) uploaded += 1;
    }

    if (uploaded > 0) {
      this.recordWrites(uploaded);
      dirtyMask |= DIRTY_INDIR | DIRTY_POOL;
    }
    if (dirtyMask !== 0) this.markTexDirty(dirtyMask);
    if (this.pendingCount() > 0 && this.remainingBudget() > 0 && this.freeSlots.length > 0) {
      uploaded += this.drainPending(this.remainingBudget());
    }
    return uploaded;
  }

  /** Starts a fresh per-frame write window and drains deferred occupied bricks within tier budget. */
  flush(budget?: number): number {
    if (this.disposed || !this.cfg.enabled) return 0;
    this.frameWrites = 0;
    this.lastFrameWrites = 0;
    this.frameTexMask = 0;
    this.lastTexUploadBytes = 0;
    if (this.pendingHead >= this.pending.length || this.freeSlots.length === 0) return 0;
    const cap =
      budget === undefined
        ? this.cfg.dirtyBricksPerFrame
        : Math.min(Math.max(0, Math.trunc(budget)), this.cfg.dirtyBricksPerFrame);
    if (cap <= 0) return 0;
    return this.drainPending(cap);
  }

  private removeChunk(owner: string, recenter: boolean): boolean {
    const owned = this.chunkOwners.get(owner);
    if (!owned) return false;
    this.chunkOwners.delete(owner);
    this.ownerGen.delete(owner);
    if (owned.pendingCount > 0) this.compactPending(owner);
    let dirtyMask = 0;
    for (let bz = owned.minBz; bz <= owned.maxBz; bz += 1) {
      for (let by = owned.minBy; by <= owned.maxBy; by += 1) {
        for (let bx = owned.minBx; bx <= owned.maxBx; bx += 1) {
          if (this.emptyBricks.delete(voxelGiBrickKey(bx, by, bz))) {
            this.writeIndirCell(bx, by, bz, 0, 0);
            dirtyMask |= DIRTY_INDIR;
          }
        }
      }
    }
    for (const k of owned.occupiedKeys) {
      const entry = this.entries.get(k);
      if (!entry || entry.owner !== owner) continue;
      this.entries.delete(k);
      this.freeSlots.push(entry.slot);
      this.writePoolBrick(entry.slot, null);
      this.writeIndirCell(entry.bx, entry.by, entry.bz, 0, 0);
      dirtyMask |= DIRTY_ALL;
    }
    if (recenter) {
      if (this.chunkOwners.size === 0) this.hasOrigin = false;
      else if (this.recenterForBounds()) dirtyMask |= DIRTY_INDIR;
    }
    if (dirtyMask !== 0) this.markTexDirty(dirtyMask);
    return true;
  }

  unloadChunk(owner: string): boolean {
    return this.removeChunk(owner, true);
  }

  /** Marks all resident 3D textures dirty for full replay after WebGL context restoration. */
  markRestored(): void {
    if (this.disposed) return;
    this.frameTexMask = 0;
    this.markTexDirty(DIRTY_ALL);
  }

  syncUniforms(u: Phase2RayUniforms): void {
    const active = !this.disposed && this.cfg.enabled && this.chunkOwners.size > 0;
    u.uAshfoxRayIndirection3D.value = this.indirectionTex;
    u.uAshfoxRayGeom3D.value = this.geomTex;
    u.uAshfoxRayEmissive3D.value = this.emissiveTex;
    u.uAshfoxRayOriginBrick.value.set(
      this.originBrick[0],
      this.originBrick[1],
      this.originBrick[2],
    );
    u.uAshfoxRayIndirSize.value.set(
      Math.max(1, this.cfg.indirectionBricks[0]),
      Math.max(1, this.cfg.indirectionBricks[1]),
      Math.max(1, this.cfg.indirectionBricks[2]),
    );
    u.uAshfoxRayPoolBricks.value.set(
      Math.max(1, this.cfg.poolBricks[0]),
      Math.max(1, this.cfg.poolBricks[1]),
      Math.max(1, this.cfg.poolBricks[2]),
    );
    u.uAshfoxRayReady.value = active ? 1 : 0;
    u.uAshfoxRayMaxSteps.value = this.cfg.maxSteps;
    u.uAshfoxRayMaxReach.value = this.cfg.maxReachM;
    u.uAshfoxRayGiRays.value = this.cfg.giRays;
    u.uAshfoxRayShadowRays.value = this.cfg.areaShadowRays;
  }

  getDiagnostics(): VoxelRayGridDiagnostics {
    const pendingBricks = this.pendingCount();
    return {
      tier: this.tier,
      enabled: this.cfg.enabled,
      maxSteps: this.cfg.maxSteps,
      maxReachM: this.cfg.maxReachM,
      giRays: this.cfg.giRays,
      areaShadowRays: this.cfg.areaShadowRays,
      maxBricks: this.cfg.maxBricks,
      activeBricks: this.entries.size,
      emptyBricks: this.emptyBricks.size,
      pendingBricks,
      droppedPendingBricks: this.droppedPendingBricks,
      pendingBytes: pendingBricks * RAY_BRICK_PAYLOAD_BYTES,
      residentBytes: this.cfg.residentBytes,
      dirtyBricksPerFrame: this.cfg.dirtyBricksPerFrame,
      lastFrameWrites: this.lastFrameWrites,
      textureUploadBytes: this.textureUploadBytes,
      lastTextureUploadBytes: this.lastTexUploadBytes,
      originBrick: [...this.originBrick],
      uploadCount: this.uploadCount,
      peakDirtyBatch: this.peakDirtyBatch,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.entries.clear();
    this.emptyBricks.clear();
    this.chunkOwners.clear();
    this.ownerGen.clear();
    this.pending.length = 0;
    this.pendingHead = 0;
    this.freeSlots.length = 0;
    this.indirectionTex.dispose();
    this.geomTex.dispose();
    this.emissiveTex.dispose();
  }
}
