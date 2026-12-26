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
import {
  makeNearest3DTex,
  type Phase2RayUniforms,
  type Phase2VoxelGiChunkInput,
  type VoxelRayEye,
  type VoxelRayGridDiagnostics,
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

/** Read the ray section only for its owning tile. */
export const decodeVoxelRayChunk = async (
  input: Phase2VoxelGiChunkInput,
): Promise<VoxelRayChunkPayload | null> => {
  const rayPath = input.rayBinPath;
  if (!rayPath) return null;
  const bytes = await input.readBytes(rayPath);
  if (!bytes || bytes.byteLength === 0) {
    throw new Error(`Voxel ray payload missing for chunk (${input.cx}, ${input.cz})`);
  }
  return decodeVoxelRayPayload(bytes, { cx: input.cx, cz: input.cz });
};

type Brick3 = readonly [number, number, number];

/** A loaded tile: the bricks it states, and the box of bricks it speaks for, both ends in it. */
interface RayChunk {
  readonly bricks: readonly VoxelRayBrick[];
  readonly occupied: ReadonlySet<string>;
  readonly lo: Brick3;
  readonly hi: Brick3;
}

const RAY_BRICK_PAYLOAD_BYTES = VOXEL_RAY_CELL_COUNT * 8;
const DIRTY_INDIR = 1;
const DIRTY_ALL = 7;

/**
 * Bounded 3D sparse brick residency manager for 1 m voxel DDA tracing.
 * Maintains strict distinction between missing, loaded-empty, and occupied bricks.
 *
 * Which bricks have a place follows from the loaded tiles and the eye alone, never from the
 * order they arrived in: of the bricks inside the window, those nearest the eye's brick, ties by
 * y, z and x, up to the places of the tier. A brick outside the window takes none.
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
  private readonly entries = new Map<
    string,
    { readonly brick: VoxelRayBrick; readonly slot: number }
  >();
  private readonly chunks = new Map<string, RayChunk>();
  private readonly freeSlots: number[] = [];
  private readonly originBrick: [number, number, number] = [0, 0, 0];
  private eyeBrick: Brick3 | undefined;
  /** Chosen bricks still to be written, nearest first from `waitingHead` on. */
  private waiting: VoxelRayBrick[] = [];
  private waitingHead = 0;
  private stale = false;
  private emptyCount = 0;
  private outsideBricks = 0;
  private unplacedBricks = 0;
  private lastFrameWrites = 0;
  private frameTexMask = 0;
  private textureUploadBytes = 0;
  private lastTexUploadBytes = 0;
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

  private writeIndirCell(bx: number, by: number, bz: number, slot: number, state: 1 | 2): void {
    const idx = this.indirIdx(bx, by, bz);
    if (idx < 0) return;
    this.indirectionData[idx] = slot & 255;
    this.indirectionData[idx + 1] = (slot >>> 8) & 255;
    this.indirectionData[idx + 2] = 0;
    this.indirectionData[idx + 3] = state === 1 ? 128 : 255;
  }

  private writePoolBrick(slot: number, brick: VoxelRayBrick): void {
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
        const srcOff = (lz * VOXEL_RAY_BRICK_SIZE + ly) * rowBytes;
        this.geomData.set(brick.albedoOcc.subarray(srcOff, srcOff + rowBytes), dstOff);
        this.emissiveData.set(brick.emissiveRad.subarray(srcOff, srcOff + rowBytes), dstOff);
      }
    }
  }

  /**
   * The window stands at the eye's brick, kept inside the bricks of the loaded tiles; on an axis
   * they do not fill, and without an eye, it stands in their middle.
   */
  private placeWindow(): void {
    for (const axis of [0, 1, 2] as const) {
      let lo = Infinity;
      let hi = -Infinity;
      for (const chunk of this.chunks.values()) {
        lo = Math.min(lo, chunk.lo[axis]);
        hi = Math.max(hi, chunk.hi[axis]);
      }
      const size = this.cfg.indirectionBricks[axis];
      const eye = this.eyeBrick?.[axis];
      this.originBrick[axis] =
        eye === undefined || hi - lo < size
          ? Math.floor((lo + hi - size + 1) / 2)
          : Math.min(Math.max(eye - size / 2, lo), hi + 1 - size);
    }
  }

  /** The bricks inside the window, those nearest the eye first. */
  private ranked(): VoxelRayBrick[] {
    const [ex, ey, ez] =
      this.eyeBrick ?? this.originBrick.map((o, i) => o + (this.cfg.indirectionBricks[i]! >> 1));
    const away = (b: VoxelRayBrick) => (b.bx - ex!) ** 2 + (b.by - ey!) ** 2 + (b.bz - ez!) ** 2;
    const inside: VoxelRayBrick[] = [];
    let stated = 0;
    for (const { bricks } of this.chunks.values()) {
      stated += bricks.length;
      for (const b of bricks) if (this.indirIdx(b.bx, b.by, b.bz) >= 0) inside.push(b);
    }
    this.outsideBricks = stated - inside.length;
    this.unplacedBricks = Math.max(0, inside.length - this.cfg.maxBricks);
    return inside.sort((a, b) => away(a) - away(b) || a.by - b.by || a.bz - b.bz || a.bx - b.bx);
  }

  private markEmptyCells({ lo, hi, occupied }: RayChunk): void {
    const bottom = this.originBrick[1];
    const top = bottom + this.cfg.indirectionBricks[1] - 1;
    for (let bz = lo[2]; bz <= hi[2]; bz += 1) {
      for (let by = Math.max(lo[1], bottom); by <= Math.min(hi[1], top); by += 1) {
        for (let bx = lo[0]; bx <= hi[0]; bx += 1) {
          if (occupied.has(voxelGiBrickKey(bx, by, bz)) || this.indirIdx(bx, by, bz) < 0) continue;
          this.writeIndirCell(bx, by, bz, 0, 1);
          this.emptyCount += 1;
        }
      }
    }
  }

  /** Gives the places of the leavers free, queues the newcomers and states every cell anew. */
  private select(): void {
    this.stale = false;
    if (this.chunks.size > 0) this.placeWindow();
    const chosen = this.ranked().slice(0, this.cfg.maxBricks);
    const held = new Map(this.entries);
    this.entries.clear();
    this.waiting = [];
    this.waitingHead = 0;
    for (const brick of chosen) {
      const key = voxelGiBrickKey(brick.bx, brick.by, brick.bz);
      const entry = held.get(key);
      if (entry?.brick !== brick) {
        this.waiting.push(brick);
        continue;
      }
      this.entries.set(key, entry);
      held.delete(key);
    }
    for (const { slot } of held.values()) this.freeSlots.push(slot);
    this.indirectionData.fill(0);
    this.emptyCount = 0;
    for (const chunk of this.chunks.values()) this.markEmptyCells(chunk);
    for (const { brick, slot } of this.entries.values()) {
      this.writeIndirCell(brick.bx, brick.by, brick.bz, slot, 2);
    }
    this.markTexDirty(DIRTY_INDIR);
  }

  private pendingCount(): number {
    return this.waiting.length - this.waitingHead;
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

  private write(budget: number): number {
    const count = Math.min(budget, this.pendingCount());
    for (let i = 0; i < count; i += 1) {
      const brick = this.waiting[this.waitingHead++]!;
      const slot = this.freeSlots.pop()!;
      this.entries.set(voxelGiBrickKey(brick.bx, brick.by, brick.bz), { brick, slot });
      this.writePoolBrick(slot, brick);
      this.writeIndirCell(brick.bx, brick.by, brick.bz, slot, 2);
    }
    if (count > 0) this.markTexDirty(DIRTY_ALL);
    return count;
  }

  /** Takes the decoded bricks of a tile; they get their places at the next `flush`. */
  commitChunk(
    owner: string,
    payload: VoxelRayChunkPayload,
    chunkSpanM: number,
    originX: number,
    originZ: number,
  ): void {
    if (this.disposed || !this.cfg.enabled) return;
    const minBx = Math.floor(originX / VOXEL_RAY_BRICK_SIZE);
    const minBz = Math.floor(originZ / VOXEL_RAY_BRICK_SIZE);
    const span = Math.max(1, Math.round(chunkSpanM / VOXEL_RAY_BRICK_SIZE)) - 1;
    this.chunks.set(owner, {
      bricks: payload.bricks,
      occupied: new Set(payload.bricks.map((b) => voxelGiBrickKey(b.bx, b.by, b.bz))),
      lo: [minBx, payload.minBy, minBz],
      hi: [minBx + span, payload.maxBy, minBz + span],
    });
    this.stale = true;
  }

  private follow({ x, y, z }: VoxelRayEye): void {
    const bx = Math.floor(x / VOXEL_RAY_BRICK_SIZE);
    const by = Math.floor(y / VOXEL_RAY_BRICK_SIZE);
    const bz = Math.floor(z / VOXEL_RAY_BRICK_SIZE);
    const at = this.eyeBrick;
    if (at && bx === at[0] && by === at[1] && bz === at[2]) return;
    this.eyeBrick = [bx, by, bz];
    this.stale = true;
  }

  /**
   * One frame of the grid, before its draw: follows the eye, chooses anew when the tiles or the
   * eye's brick changed, and writes chosen bricks within the budget of the tier. Until written a
   * brick is missing. Returns how many it wrote.
   */
  flush(eye?: VoxelRayEye): number {
    if (this.disposed || !this.cfg.enabled) return 0;
    this.frameTexMask = 0;
    this.lastTexUploadBytes = 0;
    if (eye) this.follow(eye);
    if (this.stale) this.select();
    const written = this.write(this.cfg.dirtyBricksPerFrame);
    this.lastFrameWrites = written;
    this.uploadCount += written;
    this.peakDirtyBatch = Math.max(this.peakDirtyBatch, written);
    return written;
  }

  unloadChunk(owner: string): boolean {
    if (!this.chunks.delete(owner)) return false;
    this.stale = true;
    return true;
  }

  /** Marks all resident 3D textures dirty for full replay after WebGL context restoration. */
  markRestored(): void {
    if (this.disposed) return;
    this.frameTexMask = 0;
    this.markTexDirty(DIRTY_ALL);
  }

  syncUniforms(u: Phase2RayUniforms): void {
    const active = !this.disposed && this.cfg.enabled && this.chunks.size > 0;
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
      emptyBricks: this.emptyCount,
      pendingBricks,
      outsideBricks: this.outsideBricks,
      unplacedBricks: this.unplacedBricks,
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
    this.chunks.clear();
    this.waiting = [];
    this.waitingHead = 0;
    this.freeSlots.length = 0;
    this.indirectionTex.dispose();
    this.geomTex.dispose();
    this.emissiveTex.dispose();
  }
}
