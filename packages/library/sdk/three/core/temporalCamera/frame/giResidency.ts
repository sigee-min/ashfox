/**
 * Voxel GI chunk decode residency, generation tracking, dirty budgets, and brick-key table.
 */
import {
  GI_MAX_BRICKS,
  VOXEL_GI_DEFAULT_ATLAS_LAYOUT,
  giBrickKey,
  type Phase2GiUniforms,
  type PreparedBricks,
  type Phase2VoxelGiAtlasLayout,
  type Phase2VoxelGiBrick,
  type Phase2VoxelGiChunkBricks,
  type Phase2VoxelGiChunkInput,
  type Phase2VoxelGiProducer,
} from './contracts';

interface InFlightGiDecode {
  readonly gen: number;
  readonly worldGen: number;
  readonly gi: Phase2VoxelGiProducer;
  readonly recovering?: boolean;
}

interface PendingGiBrick extends InFlightGiDecode {
  readonly key: string;
  readonly chunk: Phase2VoxelGiChunkInput;
  readonly brick: Phase2VoxelGiBrick;
}

interface BlockedGiChunk extends InFlightGiDecode {
  readonly chunk: Phase2VoxelGiChunkInput;
}

interface FailedGiDecode extends InFlightGiDecode {
  readonly error: unknown;
}

interface GiBrickSlotEntry {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly slot: number;
}

interface OwnedChunkBricks {
  readonly gi: Phase2VoxelGiProducer;
  readonly coords: (readonly [number, number, number])[];
}

const compareChunkInputs = (a: Phase2VoxelGiChunkInput, b: Phase2VoxelGiChunkInput): number =>
  a.cx - b.cx || a.cz - b.cz || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

const comparePendingBricks = (a: PendingGiBrick, b: PendingGiBrick): number =>
  a.brick.cx - b.brick.cx ||
  a.brick.cy - b.brick.cy ||
  a.brick.cz - b.brick.cz ||
  (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

type GiLayoutOverride = {
  -readonly [K in keyof Phase2VoxelGiAtlasLayout]?: Phase2VoxelGiAtlasLayout[K];
};

export class GiResidencyStore {
  private readonly chunkGen = new Map<string, number>();
  private readonly inFlight = new Map<string, InFlightGiDecode>();
  private readonly errors = new Map<string, FailedGiDecode>();
  private readonly waiters = new Set<() => void>();
  private readonly chunkBricks = new Map<string, OwnedChunkBricks>();
  private readonly brickSlots = new Map<string, GiBrickSlotEntry>();
  private readonly pendingBricks: PendingGiBrick[] = [];
  private readonly blockedChunks = new Map<string, BlockedGiChunk>();
  private blockedAt: number | undefined;
  private layoutOverride: GiLayoutOverride = {};
  private worldGen = 0;
  private nextGen = 0;
  replayedGi: Phase2VoxelGiProducer | undefined;

  hasPending(): boolean {
    return this.pendingBricks.length > 0;
  }

  wake(): void {
    if (this.waiters.size === 0) return;
    const list = [...this.waiters];
    this.waiters.clear();
    for (const wake of list) wake();
  }

  wait(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.waiters.add(resolve);
    });
  }

  private releaseBricks(owned: OwnedChunkBricks): boolean {
    let changed = false;
    for (const [bx, by, bz] of owned.coords) {
      owned.gi.evictBrick?.(bx, by, bz);
      this.brickSlots.delete(giBrickKey(bx, by, bz));
      changed = true;
    }
    return changed;
  }

  private pruneChunkGen(key: string): void {
    if (
      !this.inFlight.has(key) &&
      !this.errors.has(key) &&
      !this.blockedChunks.has(key) &&
      !this.pendingBricks.some((p) => p.key === key)
    ) {
      this.chunkGen.delete(key);
    }
  }

  reset(nextReplayed?: Phase2VoxelGiProducer): void {
    this.worldGen += 1;
    this.chunkGen.clear();
    this.inFlight.clear();
    this.errors.clear();
    this.pendingBricks.length = 0;
    this.blockedChunks.clear();
    this.blockedAt = undefined;
    for (const owned of this.chunkBricks.values()) this.releaseBricks(owned);
    this.chunkBricks.clear();
    this.brickSlots.clear();
    this.layoutOverride = {};
    this.replayedGi = nextReplayed;
    this.wake();
  }

  private isEntryCurrent(key: string, entry: InFlightGiDecode, gi: Phase2VoxelGiProducer): boolean {
    return (
      entry.gi === gi && entry.worldGen === this.worldGen && this.chunkGen.get(key) === entry.gen
    );
  }

  private isCapacityFull(gi: Phase2VoxelGiProducer): boolean {
    return this.blockedAt !== undefined && gi.activeBrickCount() >= this.blockedAt;
  }

  private blockItem(item: PendingGiBrick, fullAt?: number): void {
    if (fullAt !== undefined) this.blockedAt = fullAt;
    this.blockedChunks.set(item.key, {
      gen: item.gen,
      worldGen: item.worldGen,
      gi: item.gi,
      chunk: item.chunk,
    });
  }

  private countRecovering(gi: Phase2VoxelGiProducer): number {
    let count = 0;
    for (const [key, entry] of this.inFlight) {
      if (entry.recovering && this.isEntryCurrent(key, entry, gi)) count += 1;
    }
    return count;
  }

  private countPendingNew(): number {
    let count = 0;
    for (const item of this.pendingBricks) {
      if (!this.brickSlots.has(giBrickKey(item.brick.cx, item.brick.cy, item.brick.cz))) count += 1;
    }
    return count;
  }

  private recoverBlocked(
    gi: Phase2VoxelGiProducer,
    getActiveGi: () => Phase2VoxelGiProducer | undefined,
    onBrickDirty: () => void,
  ): void {
    if (this.blockedAt === undefined || this.blockedChunks.size === 0 || getActiveGi() !== gi) {
      return;
    }
    const available =
      this.blockedAt - gi.activeBrickCount() - this.countRecovering(gi) - this.countPendingNew();
    if (available <= 0) return;
    const ready = [...this.blockedChunks.values()]
      .filter((entry) => this.isEntryCurrent(entry.chunk.key, entry, gi))
      .sort((a, b) => compareChunkInputs(a.chunk, b.chunk));
    for (const entry of ready.slice(0, available)) {
      if (this.blockedChunks.get(entry.chunk.key) !== entry) continue;
      this.blockedChunks.delete(entry.chunk.key);
      this.startDecode(entry.chunk, entry.gen, gi, getActiveGi, onBrickDirty, true);
    }
  }

  private clearChunk(key: string): { changed: boolean } {
    this.chunkGen.delete(key);
    this.inFlight.delete(key);
    this.errors.delete(key);
    this.blockedChunks.delete(key);
    let changed = false;
    for (let i = this.pendingBricks.length - 1; i >= 0; i -= 1) {
      if (this.pendingBricks[i]!.key === key) {
        this.pendingBricks.splice(i, 1);
        changed = true;
      }
    }
    const owned = this.chunkBricks.get(key);
    if (owned) {
      if (this.releaseBricks(owned)) changed = true;
      this.chunkBricks.delete(key);
    }
    this.wake();
    return { changed };
  }

  private applyDecodedLayout(
    decoded: readonly Phase2VoxelGiBrick[] | Phase2VoxelGiChunkBricks,
    bricks: readonly Phase2VoxelGiBrick[],
  ): void {
    const dst = this.layoutOverride;
    if ('bricks' in decoded) {
      for (const k of [
        'cellScaleM',
        'origin',
        'brickCore',
        'brickHalo',
        'atlasCols',
        'atlasRows',
      ] as const) {
        if (decoded[k] !== undefined) (dst as Record<string, unknown>)[k] = decoded[k];
      }
    } else if (bricks[0]?.cellScaleM !== undefined) {
      dst.cellScaleM = bricks[0].cellScaleM;
    }
  }

  private startDecode(
    chunk: Phase2VoxelGiChunkInput,
    gen: number,
    gi: Phase2VoxelGiProducer,
    getActiveGi: () => Phase2VoxelGiProducer | undefined,
    onBrickDirty: () => void,
    recovering: boolean,
    prepared?: PreparedBricks,
  ): void {
    if (!gi.decodeChunk) {
      this.pruneChunkGen(chunk.key);
      return;
    }
    this.chunkGen.set(chunk.key, gen);
    const worldGen = this.worldGen;
    const entry: InFlightGiDecode = { gen, worldGen, gi, recovering };
    const isCurrent = (): boolean =>
      getActiveGi() === gi && this.isEntryCurrent(chunk.key, entry, gi);
    const fail = (error: unknown): void => {
      if (!isCurrent()) return;
      this.inFlight.delete(chunk.key);
      this.errors.set(chunk.key, { gen, worldGen, gi, error });
      this.recoverBlocked(gi, getActiveGi, onBrickDirty);
      this.wake();
    };
    const succeed = (
      decoded: readonly Phase2VoxelGiBrick[] | Phase2VoxelGiChunkBricks | null | undefined,
    ): void => {
      if (!isCurrent()) return;
      this.inFlight.delete(chunk.key);
      if (decoded) {
        const bricks = 'bricks' in decoded ? decoded.bricks : decoded;
        const queued = recovering
          ? bricks.filter((b) => !this.brickSlots.has(giBrickKey(b.cx, b.cy, b.cz)))
          : bricks;
        if (queued.length > 0) {
          this.applyDecodedLayout(decoded, bricks);
          for (const brick of queued) {
            this.pendingBricks.push({ key: chunk.key, gen, worldGen, gi, chunk, brick });
          }
          onBrickDirty();
        }
      }
      this.pruneChunkGen(chunk.key);
      this.recoverBlocked(gi, getActiveGi, onBrickDirty);
      this.wake();
    };
    if (prepared) return succeed(prepared.light);
    this.inFlight.set(chunk.key, entry);
    try {
      void gi.decodeChunk(chunk).then(succeed, fail);
    } catch (error) {
      fail(error);
    }
  }

  unload(
    key: string,
    gi: Phase2VoxelGiProducer | undefined,
    getActiveGi: () => Phase2VoxelGiProducer | undefined,
    onBrickDirty: () => void,
  ): boolean {
    const { changed } = this.clearChunk(key);
    if (gi) this.recoverBlocked(gi, getActiveGi, onBrickDirty);
    return changed;
  }

  commit(
    chunk: Phase2VoxelGiChunkInput,
    gi: Phase2VoxelGiProducer | undefined,
    getActiveGi: () => Phase2VoxelGiProducer | undefined,
    onBrickDirty: () => void,
    prepared?: PreparedBricks,
  ): boolean {
    const { changed } = this.clearChunk(chunk.key);
    if (!gi?.decodeChunk || !gi.uploadBrick) return changed;
    this.startDecode(chunk, (this.nextGen += 1), gi, getActiveGi, onBrickDirty, false, prepared);
    return changed;
  }

  replay(
    resident: readonly Phase2VoxelGiChunkInput[] | undefined,
    onChunk: (chunk: Phase2VoxelGiChunkInput) => void,
  ): void {
    if (!resident || resident.length === 0) return;
    const ordered = resident.length > 1 ? [...resident].sort(compareChunkInputs) : resident;
    for (const chunk of ordered) onChunk(chunk);
  }

  hasInFlight(gi: Phase2VoxelGiProducer): boolean {
    for (const [key, entry] of this.inFlight) {
      if (this.isEntryCurrent(key, entry, gi)) return true;
    }
    return false;
  }

  throwIfFailed(gi: Phase2VoxelGiProducer): void {
    let bestKey: string | undefined;
    let bestError: unknown;
    for (const [key, entry] of this.errors) {
      if (!this.isEntryCurrent(key, entry, gi)) continue;
      if (bestKey === undefined || key < bestKey) {
        bestKey = key;
        bestError = entry.error;
      }
    }
    if (bestKey !== undefined) throw bestError;
  }

  flush(gi: Phase2VoxelGiProducer, budget: number): boolean {
    if (this.pendingBricks.length === 0 || !gi.uploadBrick || budget <= 0) return false;
    let uploaded = 0;
    while (this.pendingBricks.length > 0 && uploaded < budget) {
      const item = this.pendingBricks.shift()!;
      if (!this.isEntryCurrent(item.key, item, gi)) continue;
      const coordKey = giBrickKey(item.brick.cx, item.brick.cy, item.brick.cz);
      const exists = this.brickSlots.has(coordKey);
      if (!exists && this.isCapacityFull(gi)) {
        this.blockItem(item);
        continue;
      }
      const slot = gi.uploadBrick(item.brick);
      if (slot < 0) {
        this.blockItem(item, gi.activeBrickCount());
        continue;
      }
      if (!exists) {
        let owned = this.chunkBricks.get(item.key);
        if (!owned) this.chunkBricks.set(item.key, (owned = { gi, coords: [] }));
        owned.coords.push([item.brick.cx, item.brick.cy, item.brick.cz]);
      }
      this.brickSlots.set(coordKey, {
        cx: item.brick.cx,
        cy: item.brick.cy,
        cz: item.brick.cz,
        slot,
      });
      this.pruneChunkGen(item.key);
      uploaded += 1;
    }
    if (uploaded > 0 && this.blockedChunks.size === 0) this.blockedAt = undefined;
    return uploaded > 0;
  }

  drainAll(gi: Phase2VoxelGiProducer): boolean {
    if (this.pendingBricks.length > 1) this.pendingBricks.sort(comparePendingBricks);
    return this.flush(gi, Infinity);
  }

  writeLayout(gi: Phase2VoxelGiProducer, uniforms: Phase2GiUniforms): void {
    const ext = gi.getAtlasLayout?.();
    const def = VOXEL_GI_DEFAULT_ATLAS_LAYOUT;
    const ov = this.layoutOverride;
    uniforms.uAshfoxGiGrid.value.set(
      ext?.brickCore ?? ov.brickCore ?? def.brickCore,
      ext?.brickHalo ?? ov.brickHalo ?? def.brickHalo,
      ext?.cellScaleM ?? ov.cellScaleM ?? def.cellScaleM,
      ext?.atlasCols ?? ov.atlasCols ?? def.atlasCols,
    );
    const origin = ext?.origin ?? ov.origin ?? def.origin;
    const keys = uniforms.uAshfoxGiBrickKeys.value;
    const entries = [...this.brickSlots.values()];
    if (entries.length > 1) entries.sort((a, b) => a.cx - b.cx || a.cy - b.cy || a.cz - b.cz);
    let count = 0;
    for (const entry of entries) {
      if (count >= GI_MAX_BRICKS) break;
      keys[count]!.set(entry.cx, entry.cy, entry.cz, entry.slot);
      count += 1;
    }
    uniforms.uAshfoxGiOrigin.value.set(origin[0], origin[1], origin[2], count);
  }
}
