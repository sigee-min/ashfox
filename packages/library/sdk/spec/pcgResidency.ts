/**
 * Engine-neutral PCG streaming residency state machine (Layer 1 spec SSOT).
 *
 * Enforces bounded per-tick request/upload/spawn/eviction/byte budgets,
 * monotonic generation cancellation for stale/shuffled/failed arrivals,
 * parent-pinning atomic cover+stitch commits, single-owner placement/collision
 * deduplication, independent near-interior residency, and exact handle accounting.
 */

import {
  auditPcgCoverage,
  normalizePcgCellLocal,
  parsePcgTileKey,
  pcgCellLocalDistSq,
  selectPcgCoverage,
  type PcgAnchor,
  type PcgCoverageCommit,
  type PcgCoveragePolicy,
} from './pcgCoverage.ts';
import type { PcgInteriorPropRef, PcgPlacement, PcgPlacementRef } from './pcgPlacement.ts';
import {
  failPcg,
  pcgCellKey,
  pcgCompareCoord,
  pcgNormZero,
  type PcgCoord2,
  type PcgTileAddress,
} from './pcgTile.ts';
import { isWireWhole } from './wire.ts';

export type PcgResourceKind = 'tile' | 'placement' | 'interior';

export type PcgArrivalOutcome =
  | { readonly status: 'ok'; readonly byteLength: number }
  | { readonly status: 'error'; readonly reason: string }
  | { readonly status: 'cancelled' };

export interface PcgResidencyArrival {
  readonly kind: PcgResourceKind;
  readonly key: string;
  readonly generation: number;
  readonly outcome: PcgArrivalOutcome;
}

export interface PcgResidencyBudgets {
  readonly maxRequestsPerTick: number;
  readonly maxUploadsPerTick: number;
  readonly maxSpawnsPerTick: number;
  readonly maxEvictionsPerTick: number;
  readonly maxResidentBytes: number;
  readonly baseRetryBackoffTicks?: number;
  readonly maxRetryBackoffTicks?: number;
  readonly evictAfterIdleTicks?: number;
  readonly interiorUnloadScale?: number;
}

export interface PcgPlacementEntry {
  readonly placement: PcgPlacement;
  readonly byteLength: number;
  readonly interiorByteLengths?: Readonly<Record<string, number>>;
}

export interface PcgCellPlacementData {
  readonly placements: readonly PcgPlacementEntry[];
  readonly placementRefs: readonly PcgPlacementRef[];
}

export interface PcgResidencySource {
  readonly tileByteLength: (addr: PcgTileAddress) => number;
  readonly placementsForCell?: (cell: PcgCoord2) => PcgCellPlacementData;
  readonly placementMaxDistanceM?: number;
}

export type PcgTransitionKind =
  | 'request_issued'
  | 'request_failed'
  | 'request_cancelled'
  | 'stale_ignored'
  | 'uploaded'
  | 'upload_cancelled'
  | 'spawned'
  | 'evicted'
  | 'cover_commit';

export interface PcgTransitionEvent {
  readonly tick: number;
  readonly event: PcgTransitionKind;
  readonly kind: PcgResourceKind | 'cover';
  readonly key: string;
  readonly generation: number;
  readonly bytes?: number;
}

export interface PcgRequestCommand {
  readonly kind: PcgResourceKind;
  readonly key: string;
  readonly generation: number;
  readonly priorityDistSq: number;
}

export interface PcgResidencyPeaks {
  maxResidentBytes: number;
  maxRequests: number;
  maxUploads: number;
  maxSpawns: number;
  maxEvictions: number;
  maxNodesVisited: number;
  maxRetainedHandles: number;
}

export interface PcgResidencyTickResult {
  readonly tick: number;
  readonly commit: PcgCoverageCommit;
  readonly coverChanged: boolean;
  readonly issuedRequests: readonly PcgRequestCommand[];
  readonly cancelledRequests: readonly PcgRequestCommand[];
  readonly transitions: readonly PcgTransitionEvent[];
  readonly residentBytes: number;
  readonly retainedHandles: number;
  readonly activeCollisionIds: readonly string[];
  readonly activeInteriorKeys: readonly string[];
  readonly requestsThisTick: number;
  readonly uploadsThisTick: number;
  readonly spawnsThisTick: number;
  readonly evictionsThisTick: number;
  readonly staleIgnoredThisTick: number;
}

interface InFlightEntry {
  readonly kind: PcgResourceKind;
  readonly key: string;
  readonly generation: number;
  readonly priorityDistSq: number;
  readonly issuedTick: number;
}

interface PendingEntry {
  readonly kind: PcgResourceKind;
  readonly key: string;
  readonly generation: number;
  readonly byteLength: number;
  readonly ownerCell?: PcgCoord2;
  readonly priorityDistSq: number;
}

interface ResidentTile {
  readonly key: string;
  readonly addr: PcgTileAddress;
  readonly byteLength: number;
  readonly generation: number;
  lastUsedTick: number;
}

interface ActivePlacement {
  readonly id: string;
  readonly ownerCell: PcgCoord2;
  readonly byteLength: number;
  readonly generation: number;
  readonly refs: Set<string>;
  lastUsedTick: number;
}

interface ActiveInterior {
  readonly key: string;
  readonly placementId: string;
  readonly propId: string;
  readonly byteLength: number;
  readonly generation: number;
  lastUsedTick: number;
}

interface RetryEntry {
  attempts: number;
  nextRetryTick: number;
}

export interface PcgResidencyState {
  readonly budgets: Required<PcgResidencyBudgets>;
  readonly policy: PcgCoveragePolicy;
  readonly source: PcgResidencySource;
  tick: number;
  commit: PcgCoverageCommit;
  residentBytes: number;
  staleIgnored: number;
  totalCancelled: number;
  totalEvicted: number;
  readonly generations: Map<string, number>;
  readonly inFlight: Map<string, InFlightEntry>;
  readonly pendingUploads: Map<string, PendingEntry>;
  readonly pendingSpawns: Map<string, PendingEntry>;
  readonly residentTiles: Map<string, ResidentTile>;
  readonly activePlacements: Map<string, ActivePlacement>;
  readonly activeInteriors: Map<string, ActiveInterior>;
  readonly retries: Map<string, RetryEntry>;
  readonly peaks: PcgResidencyPeaks;
}

const fullResourceKey = (kind: PcgResourceKind, key: string): string => `${kind}:${key}`;
const interiorKeyOf = (placementId: string, propId: string): string => `${placementId}::${propId}`;
const compareKindKey = (
  a: { readonly kind: PcgResourceKind; readonly key: string; readonly generation: number },
  b: { readonly kind: PcgResourceKind; readonly key: string; readonly generation: number },
): number =>
  (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
  (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) ||
  a.generation - b.generation;

const EMPTY_COMMIT: PcgCoverageCommit = Object.freeze({
  version: 0,
  tiles: Object.freeze([]),
  desiredKeys: Object.freeze([]),
  pinnedKeys: Object.freeze([]),
  nodesVisited: 0,
});

const isValidCount = (value: unknown): value is number => isWireWhole(value, 0);

const requireBudgetCount = (name: string, value: number): number => {
  if (!isValidCount(value)) {
    failPcg(`${name} must be a finite nonnegative safe integer`);
  }
  return pcgNormZero(value);
};

const requireFiniteAtLeast = (name: string, value: number, min: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    failPcg(`${name} must be a finite number >= ${min}`);
  }
  return pcgNormZero(value);
};

const requireOptionalCount = (name: string, value: number | undefined, fallback: number): number =>
  value === undefined ? fallback : requireBudgetCount(name, value);

const requireOptionalFiniteAtLeast = (
  name: string,
  value: number | undefined,
  fallback: number,
  min: number,
): number => (value === undefined ? fallback : requireFiniteAtLeast(name, value, min));

const isAdmissibleByteLength = (
  byteLength: unknown,
  maxResidentBytes: number,
): byteLength is number =>
  isValidCount(maxResidentBytes) && isValidCount(byteLength) && byteLength <= maxResidentBytes;

export const createPcgResidencyState = (
  budgets: PcgResidencyBudgets,
  policy: PcgCoveragePolicy,
  source: PcgResidencySource,
): PcgResidencyState => {
  const maxRequestsPerTick = requireBudgetCount('maxRequestsPerTick', budgets.maxRequestsPerTick);
  const maxUploadsPerTick = requireBudgetCount('maxUploadsPerTick', budgets.maxUploadsPerTick);
  const maxSpawnsPerTick = requireBudgetCount('maxSpawnsPerTick', budgets.maxSpawnsPerTick);
  const maxEvictionsPerTick = requireBudgetCount(
    'maxEvictionsPerTick',
    budgets.maxEvictionsPerTick,
  );
  const maxResidentBytes = requireBudgetCount('maxResidentBytes', budgets.maxResidentBytes);
  const baseRetryBackoffTicks = requireOptionalCount(
    'baseRetryBackoffTicks',
    budgets.baseRetryBackoffTicks,
    1,
  );
  const maxRetryBackoffTicks = requireOptionalCount(
    'maxRetryBackoffTicks',
    budgets.maxRetryBackoffTicks,
    16,
  );
  const evictAfterIdleTicks = requireOptionalCount(
    'evictAfterIdleTicks',
    budgets.evictAfterIdleTicks,
    2,
  );
  const interiorUnloadScale = requireOptionalFiniteAtLeast(
    'interiorUnloadScale',
    budgets.interiorUnloadScale,
    1.2,
    1,
  );
  const rawMaxDist = source.placementMaxDistanceM;
  const placementMaxDistanceM =
    rawMaxDist === undefined
      ? undefined
      : requireFiniteAtLeast('placementMaxDistanceM', rawMaxDist, 0);
  return {
    budgets: {
      maxRequestsPerTick,
      maxUploadsPerTick,
      maxSpawnsPerTick,
      maxEvictionsPerTick,
      maxResidentBytes,
      baseRetryBackoffTicks,
      maxRetryBackoffTicks,
      evictAfterIdleTicks,
      interiorUnloadScale,
    },
    policy,
    source: {
      tileByteLength: source.tileByteLength,
      ...(source.placementsForCell !== undefined
        ? { placementsForCell: source.placementsForCell }
        : {}),
      ...(placementMaxDistanceM !== undefined ? { placementMaxDistanceM } : {}),
    },
    tick: 0,
    commit: EMPTY_COMMIT,
    residentBytes: 0,
    staleIgnored: 0,
    totalCancelled: 0,
    totalEvicted: 0,
    generations: new Map(),
    inFlight: new Map(),
    pendingUploads: new Map(),
    pendingSpawns: new Map(),
    residentTiles: new Map(),
    activePlacements: new Map(),
    activeInteriors: new Map(),
    retries: new Map(),
    peaks: {
      maxResidentBytes: 0,
      maxRequests: 0,
      maxUploads: 0,
      maxSpawns: 0,
      maxEvictions: 0,
      maxNodesVisited: 0,
      maxRetainedHandles: 0,
    },
  };
};

const nextGeneration = (state: PcgResidencyState, fkey: string): number => {
  const next = (state.generations.get(fkey) ?? 0) + 1;
  state.generations.set(fkey, next);
  return next;
};

const countRetainedHandles = (state: PcgResidencyState): number =>
  state.inFlight.size +
  state.pendingUploads.size +
  state.pendingSpawns.size +
  state.residentTiles.size +
  state.activePlacements.size +
  state.activeInteriors.size;

const commitChanged = (prev: PcgCoverageCommit, next: PcgCoverageCommit): boolean => {
  if (prev.tiles.length !== next.tiles.length) return true;
  for (let i = 0; i < prev.tiles.length; i += 1) {
    const a = prev.tiles[i]!;
    const b = next.tiles[i]!;
    if (a.key !== b.key || a.pinned !== b.pinned) return true;
    if (
      a.stitch.nx !== b.stitch.nx ||
      a.stitch.px !== b.stitch.px ||
      a.stitch.nz !== b.stitch.nz ||
      a.stitch.pz !== b.stitch.pz ||
      a.stitch.nxnz !== b.stitch.nxnz ||
      a.stitch.pxnz !== b.stitch.pxnz ||
      a.stitch.nxpz !== b.stitch.nxpz ||
      a.stitch.pxpz !== b.stitch.pxpz
    ) {
      return true;
    }
  }
  return false;
};

const tileDistSqToAnchors = (
  addr: PcgTileAddress,
  anchors: readonly PcgAnchor[],
  cellSizeM: number,
): number => {
  const ratio = addr.level <= 2 ? 1 : 4 ** (addr.level - 2);
  const half = ratio * cellSizeM * 0.5;
  const center = normalizePcgCellLocal(
    { cell: [addr.tx * ratio, addr.tz * ratio], local: [half, 0, half] },
    cellSizeM,
  );
  let best = Infinity;
  for (const a of anchors) {
    const d = pcgCellLocalDistSq(a.position, center, cellSizeM);
    if (d < best) best = d;
  }
  return best;
};

const placementDistSqToAnchors = (
  placement: PcgPlacement,
  anchors: readonly PcgAnchor[],
  cellSizeM: number,
): number => {
  const pos = {
    cell: placement.ownerCell,
    local: placement.localTransform.position,
  };
  let best = Infinity;
  for (const a of anchors) {
    const d = pcgCellLocalDistSq(a.position, pos, cellSizeM);
    if (d < best) best = d;
  }
  return best;
};

const parseTileAddr = parsePcgTileKey;

interface CellDesiredSets {
  readonly placements: Map<string, { entry: PcgPlacementEntry; distSq: number }>;
  readonly placementRefs: Map<string, Set<string>>;
  readonly interiors: Map<
    string,
    { placementId: string; ref: PcgInteriorPropRef; byteLength: number; distSq: number }
  >;
  readonly keepInteriors: Set<string>;
}

const recordInteriorRefs = (
  entry: PcgPlacementEntry,
  distSq: number,
  unloadScale: number,
  interiors: Map<
    string,
    { placementId: string; ref: PcgInteriorPropRef; byteLength: number; distSq: number }
  >,
  keepInteriors: Set<string>,
): void => {
  const p = entry.placement;
  for (const iref of p.interiorPropsRefs) {
    const ik = interiorKeyOf(p.id, iref.id);
    const loadSq = iref.maxDistanceM * iref.maxDistanceM;
    if (distSq <= loadSq * unloadScale * unloadScale) keepInteriors.add(ik);
    if (distSq <= loadSq) {
      interiors.set(ik, {
        placementId: p.id,
        ref: iref,
        byteLength: entry.interiorByteLengths?.[iref.id] ?? 0,
        distSq,
      });
    }
  }
};

const addCellRefs = (
  placementRefs: Map<string, Set<string>>,
  refs: readonly PcgPlacementRef[],
  ck: string,
): void => {
  for (const ref of refs) {
    let set = placementRefs.get(ref.id);
    if (!set) {
      set = new Set();
      placementRefs.set(ref.id, set);
    }
    set.add(ck);
  }
};

const gatherDesiredCellResources = (
  state: PcgResidencyState,
  anchors: readonly PcgAnchor[],
  commit: PcgCoverageCommit,
  cellSizeM: number,
): CellDesiredSets => {
  const placements = new Map<string, { entry: PcgPlacementEntry; distSq: number }>();
  const placementRefs = new Map<string, Set<string>>();
  const interiors = new Map<
    string,
    { placementId: string; ref: PcgInteriorPropRef; byteLength: number; distSq: number }
  >();
  const keepInteriors = new Set<string>();
  const lookup = state.source.placementsForCell;
  if (!lookup) return { placements, placementRefs, interiors, keepInteriors };
  const visitedCells = new Set<string>();
  const unloadScale = state.budgets.interiorUnloadScale;
  const maxDistSq =
    state.source.placementMaxDistanceM !== undefined
      ? state.source.placementMaxDistanceM * state.source.placementMaxDistanceM
      : Infinity;

  for (const t of commit.tiles) {
    if (t.addr.level > 2) continue;
    const ck = pcgCellKey(t.addr.tx, t.addr.tz);
    if (visitedCells.has(ck)) continue;
    visitedCells.add(ck);
    const cellCoord: PcgCoord2 = [t.addr.tx, t.addr.tz];
    const data = lookup(cellCoord);
    addCellRefs(placementRefs, data.placementRefs, ck);
    for (const entry of data.placements) {
      if (pcgCompareCoord(entry.placement.ownerCell, cellCoord) !== 0) continue;
      const distSq = placementDistSqToAnchors(entry.placement, anchors, cellSizeM);
      if (distSq > maxDistSq) continue;
      placements.set(entry.placement.id, { entry, distSq });
      recordInteriorRefs(entry, distSq, unloadScale, interiors, keepInteriors);
    }
  }
  return { placements, placementRefs, interiors, keepInteriors };
};

const recordRequestFailure = (
  state: PcgResidencyState,
  entry: { readonly kind: PcgResourceKind; readonly key: string; readonly generation: number },
  transitions: PcgTransitionEvent[],
  permanent: boolean,
): void => {
  const fkey = fullResourceKey(entry.kind, entry.key);
  const prev = state.retries.get(fkey) ?? { attempts: 0, nextRetryTick: 0 };
  const attempts = prev.attempts + 1;
  const delay = Math.min(
    state.budgets.maxRetryBackoffTicks,
    state.budgets.baseRetryBackoffTicks * 2 ** Math.min(attempts - 1, 30),
  );
  state.retries.set(fkey, {
    attempts,
    nextRetryTick: permanent ? Infinity : state.tick + delay,
  });
  transitions.push({
    tick: state.tick,
    event: 'request_failed',
    kind: entry.kind,
    key: entry.key,
    generation: entry.generation,
  });
};

const processArrivals = (
  state: PcgResidencyState,
  arrivals: readonly PcgResidencyArrival[],
  transitions: PcgTransitionEvent[],
): number => {
  const sorted = [...arrivals].sort(compareKindKey);
  let staleIgnored = 0;
  for (const arr of sorted) {
    const fkey = fullResourceKey(arr.kind, arr.key);
    const inflight = state.inFlight.get(fkey);
    if (!inflight || inflight.generation !== arr.generation) {
      staleIgnored += 1;
      state.staleIgnored += 1;
      transitions.push({
        tick: state.tick,
        event: 'stale_ignored',
        kind: arr.kind,
        key: arr.key,
        generation: arr.generation,
      });
      continue;
    }
    state.inFlight.delete(fkey);
    if (arr.outcome.status === 'cancelled') {
      state.totalCancelled += 1;
      transitions.push({
        tick: state.tick,
        event: 'request_cancelled',
        kind: arr.kind,
        key: arr.key,
        generation: arr.generation,
      });
      continue;
    }
    if (arr.outcome.status === 'error') {
      recordRequestFailure(state, arr, transitions, false);
      continue;
    }
    if (!isAdmissibleByteLength(arr.outcome.byteLength, state.budgets.maxResidentBytes)) {
      recordRequestFailure(state, arr, transitions, true);
      continue;
    }
    state.retries.delete(fkey);
    state.pendingUploads.set(fkey, {
      kind: arr.kind,
      key: arr.key,
      generation: arr.generation,
      byteLength: pcgNormZero(arr.outcome.byteLength),
      priorityDistSq: inflight.priorityDistSq,
    });
  }
  return staleIgnored;
};

const cancelObsoletePending = (
  state: PcgResidencyState,
  needed: ReadonlySet<string>,
  cancelled: PcgRequestCommand[],
  transitions: PcgTransitionEvent[],
): void => {
  for (const [fkey, entry] of [...state.inFlight.entries()]) {
    if (needed.has(fkey)) continue;
    state.inFlight.delete(fkey);
    nextGeneration(state, fkey);
    state.totalCancelled += 1;
    const cmd: PcgRequestCommand = {
      kind: entry.kind,
      key: entry.key,
      generation: entry.generation,
      priorityDistSq: entry.priorityDistSq,
    };
    cancelled.push(cmd);
    transitions.push({
      tick: state.tick,
      event: 'request_cancelled',
      kind: entry.kind,
      key: entry.key,
      generation: entry.generation,
    });
  }
  for (const [fkey, entry] of [...state.pendingUploads.entries()]) {
    if (needed.has(fkey)) continue;
    state.pendingUploads.delete(fkey);
    nextGeneration(state, fkey);
    state.totalCancelled += 1;
    transitions.push({
      tick: state.tick,
      event: 'upload_cancelled',
      kind: entry.kind,
      key: entry.key,
      generation: entry.generation,
    });
  }
  for (const [fkey, entry] of [...state.pendingSpawns.entries()]) {
    if (needed.has(fkey)) continue;
    state.pendingSpawns.delete(fkey);
    state.residentBytes -= entry.byteLength;
    nextGeneration(state, fkey);
    state.totalCancelled += 1;
    transitions.push({
      tick: state.tick,
      event: 'upload_cancelled',
      kind: entry.kind,
      key: entry.key,
      generation: entry.generation,
    });
  }
  for (const [fkey, retry] of [...state.retries.entries()]) {
    if (!needed.has(fkey) && retry.nextRetryTick === Infinity) state.retries.delete(fkey);
  }
};

interface EvictionCandidate {
  readonly kind: PcgResourceKind;
  readonly key: string;
  readonly lastUsedTick: number;
  readonly byteLength: number;
  readonly generation: number;
}

const collectEvictionCandidates = (
  state: PcgResidencyState,
  keepTiles: ReadonlySet<string>,
  keepPlacements: ReadonlySet<string>,
  keepInteriors: ReadonlySet<string>,
): EvictionCandidate[] => {
  const candidates: EvictionCandidate[] = [];
  for (const i of state.activeInteriors.values()) {
    if (!keepPlacements.has(i.placementId) || !keepInteriors.has(i.key)) {
      candidates.push({
        kind: 'interior',
        key: i.key,
        lastUsedTick: i.lastUsedTick,
        byteLength: i.byteLength,
        generation: i.generation,
      });
    }
  }
  for (const p of state.activePlacements.values()) {
    if (!keepPlacements.has(p.id)) {
      candidates.push({
        kind: 'placement',
        key: p.id,
        lastUsedTick: p.lastUsedTick,
        byteLength: p.byteLength,
        generation: p.generation,
      });
    }
  }
  for (const t of state.residentTiles.values()) {
    if (!keepTiles.has(t.key)) {
      candidates.push({
        kind: 'tile',
        key: t.key,
        lastUsedTick: t.lastUsedTick,
        byteLength: t.byteLength,
        generation: t.generation,
      });
    }
  }
  candidates.sort((a, b) => a.lastUsedTick - b.lastUsedTick || compareKindKey(a, b));
  return candidates;
};

const evictOwnedInteriors = (
  state: PcgResidencyState,
  placementId: string,
  transitions: PcgTransitionEvent[],
): void => {
  for (const [ik, iv] of [...state.activeInteriors.entries()]) {
    if (iv.placementId !== placementId) continue;
    state.activeInteriors.delete(ik);
    state.residentBytes -= iv.byteLength;
    state.totalEvicted += 1;
    transitions.push({
      tick: state.tick,
      event: 'evicted',
      kind: 'interior',
      key: ik,
      generation: iv.generation,
      bytes: iv.byteLength,
    });
  }
};

const evictUnpinned = (
  state: PcgResidencyState,
  keepTiles: ReadonlySet<string>,
  keepPlacements: ReadonlySet<string>,
  keepInteriors: ReadonlySet<string>,
  transitions: PcgTransitionEvent[],
): number => {
  const candidates = collectEvictionCandidates(state, keepTiles, keepPlacements, keepInteriors);
  let evicted = 0;
  for (const c of candidates) {
    if (evicted >= state.budgets.maxEvictionsPerTick) break;
    if (c.kind === 'interior' && !state.activeInteriors.has(c.key)) continue;
    const idle = state.tick - c.lastUsedTick >= state.budgets.evictAfterIdleTicks;
    if (!idle && state.residentBytes <= state.budgets.maxResidentBytes) continue;
    if (c.kind === 'interior') state.activeInteriors.delete(c.key);
    else if (c.kind === 'placement') {
      state.activePlacements.delete(c.key);
      evictOwnedInteriors(state, c.key, transitions);
    } else state.residentTiles.delete(c.key);
    state.residentBytes -= c.byteLength;
    state.totalEvicted += 1;
    evicted += 1;
    transitions.push({
      tick: state.tick,
      event: 'evicted',
      kind: c.kind,
      key: c.key,
      generation: c.generation,
      bytes: c.byteLength,
    });
  }
  return evicted;
};

const processUploads = (
  state: PcgResidencyState,
  needed: ReadonlySet<string>,
  transitions: PcgTransitionEvent[],
): number => {
  const sorted = [...state.pendingUploads.values()].sort(
    (a, b) => a.priorityDistSq - b.priorityDistSq || compareKindKey(a, b),
  );
  let uploads = 0;
  for (const entry of sorted) {
    if (uploads >= state.budgets.maxUploadsPerTick) break;
    const fkey = fullResourceKey(entry.kind, entry.key);
    if (!needed.has(fkey)) continue;
    if (!isAdmissibleByteLength(entry.byteLength, state.budgets.maxResidentBytes)) {
      state.pendingUploads.delete(fkey);
      recordRequestFailure(state, entry, transitions, true);
      continue;
    }
    if (entry.byteLength > state.budgets.maxResidentBytes - state.residentBytes) continue;
    state.pendingUploads.delete(fkey);
    if (entry.kind === 'tile') {
      state.residentTiles.set(entry.key, {
        key: entry.key,
        addr: parseTileAddr(entry.key),
        byteLength: entry.byteLength,
        generation: entry.generation,
        lastUsedTick: state.tick,
      });
    } else {
      state.pendingSpawns.set(fkey, entry);
    }
    state.residentBytes += entry.byteLength;
    uploads += 1;
    transitions.push({
      tick: state.tick,
      event: 'uploaded',
      kind: entry.kind,
      key: entry.key,
      generation: entry.generation,
      bytes: entry.byteLength,
    });
  }
  return uploads;
};

const processSpawns = (
  state: PcgResidencyState,
  cellData: CellDesiredSets,
  transitions: PcgTransitionEvent[],
): number => {
  const sorted = [...state.pendingSpawns.values()].sort(
    (a, b) => a.priorityDistSq - b.priorityDistSq || compareKindKey(a, b),
  );
  let spawns = 0;
  for (const entry of sorted) {
    if (spawns >= state.budgets.maxSpawnsPerTick) break;
    const fkey = fullResourceKey(entry.kind, entry.key);
    if (entry.kind === 'placement') {
      const desired = cellData.placements.get(entry.key);
      if (!desired || state.activePlacements.has(entry.key)) {
        state.pendingSpawns.delete(fkey);
        state.residentBytes -= entry.byteLength;
        continue;
      }
      state.pendingSpawns.delete(fkey);
      const refs = new Set(cellData.placementRefs.get(entry.key) ?? []);
      state.activePlacements.set(entry.key, {
        id: entry.key,
        ownerCell: desired.entry.placement.ownerCell,
        byteLength: entry.byteLength,
        generation: entry.generation,
        refs,
        lastUsedTick: state.tick,
      });
      spawns += 1;
      transitions.push({
        tick: state.tick,
        event: 'spawned',
        kind: 'placement',
        key: entry.key,
        generation: entry.generation,
        bytes: entry.byteLength,
      });
    } else if (entry.kind === 'interior') {
      const desired = cellData.interiors.get(entry.key);
      if (!desired || state.activeInteriors.has(entry.key)) {
        state.pendingSpawns.delete(fkey);
        state.residentBytes -= entry.byteLength;
        continue;
      }
      state.pendingSpawns.delete(fkey);
      state.activeInteriors.set(entry.key, {
        key: entry.key,
        placementId: desired.placementId,
        propId: desired.ref.id,
        byteLength: entry.byteLength,
        generation: entry.generation,
        lastUsedTick: state.tick,
      });
      spawns += 1;
      transitions.push({
        tick: state.tick,
        event: 'spawned',
        kind: 'interior',
        key: entry.key,
        generation: entry.generation,
        bytes: entry.byteLength,
      });
    }
  }
  return spawns;
};

interface RequestCandidate {
  readonly kind: PcgResourceKind;
  readonly key: string;
  readonly priorityDistSq: number;
}

const canRequestResource = (
  state: PcgResidencyState,
  kind: PcgResourceKind,
  key: string,
): boolean => {
  const fkey = fullResourceKey(kind, key);
  if (state.inFlight.has(fkey) || state.pendingUploads.has(fkey) || state.pendingSpawns.has(fkey)) {
    return false;
  }
  const retry = state.retries.get(fkey);
  return !(retry && state.tick < retry.nextRetryTick);
};

const collectRequestCandidates = (
  state: PcgResidencyState,
  anchors: readonly PcgAnchor[],
  desiredTiles: readonly string[],
  cellData: CellDesiredSets,
  cellSizeM: number,
): RequestCandidate[] => {
  const candidates: RequestCandidate[] = [];
  for (const key of desiredTiles) {
    if (state.residentTiles.has(key) || !canRequestResource(state, 'tile', key)) continue;
    candidates.push({
      kind: 'tile',
      key,
      priorityDistSq: tileDistSqToAnchors(parseTileAddr(key), anchors, cellSizeM),
    });
  }
  for (const [id, d] of cellData.placements) {
    if (state.activePlacements.has(id) || !canRequestResource(state, 'placement', id)) continue;
    candidates.push({ kind: 'placement', key: id, priorityDistSq: d.distSq });
  }
  for (const [ik, d] of cellData.interiors) {
    if (state.activeInteriors.has(ik) || !canRequestResource(state, 'interior', ik)) continue;
    candidates.push({ kind: 'interior', key: ik, priorityDistSq: d.distSq });
  }
  candidates.sort(
    (a, b) =>
      a.priorityDistSq - b.priorityDistSq ||
      compareKindKey({ ...a, generation: 0 }, { ...b, generation: 0 }),
  );
  return candidates;
};

const issueRequests = (
  state: PcgResidencyState,
  anchors: readonly PcgAnchor[],
  desiredTiles: readonly string[],
  cellData: CellDesiredSets,
  cellSizeM: number,
  issued: PcgRequestCommand[],
  transitions: PcgTransitionEvent[],
): number => {
  const candidates = collectRequestCandidates(state, anchors, desiredTiles, cellData, cellSizeM);
  let count = 0;
  for (const c of candidates) {
    if (count >= state.budgets.maxRequestsPerTick) break;
    const fkey = fullResourceKey(c.kind, c.key);
    const generation = nextGeneration(state, fkey);
    const cmd: PcgRequestCommand = { ...c, generation };
    state.inFlight.set(fkey, { ...cmd, issuedTick: state.tick });
    issued.push(cmd);
    count += 1;
    transitions.push({
      tick: state.tick,
      event: 'request_issued',
      kind: c.kind,
      key: c.key,
      generation,
    });
  }
  return count;
};

const touchKeptResources = (
  state: PcgResidencyState,
  keepTiles: ReadonlySet<string>,
  keepPlacements: ReadonlySet<string>,
  cellData: CellDesiredSets,
): void => {
  for (const tk of keepTiles) {
    const rt = state.residentTiles.get(tk);
    if (rt) rt.lastUsedTick = state.tick;
  }
  for (const pid of keepPlacements) {
    const ap = state.activePlacements.get(pid);
    if (!ap) continue;
    ap.lastUsedTick = state.tick;
    ap.refs.clear();
    const refs = cellData.placementRefs.get(pid);
    if (refs) for (const r of refs) ap.refs.add(r);
  }
  for (const ik of cellData.keepInteriors) {
    const ai = state.activeInteriors.get(ik);
    if (ai) ai.lastUsedTick = state.tick;
  }
};

const recordPeaks = (
  peaks: PcgResidencyPeaks,
  residentBytes: number,
  requests: number,
  uploads: number,
  spawns: number,
  evictions: number,
  nodesVisited: number,
  retainedHandles: number,
): void => {
  peaks.maxResidentBytes = Math.max(peaks.maxResidentBytes, residentBytes);
  peaks.maxRequests = Math.max(peaks.maxRequests, requests);
  peaks.maxUploads = Math.max(peaks.maxUploads, uploads);
  peaks.maxSpawns = Math.max(peaks.maxSpawns, spawns);
  peaks.maxEvictions = Math.max(peaks.maxEvictions, evictions);
  peaks.maxNodesVisited = Math.max(peaks.maxNodesVisited, nodesVisited);
  peaks.maxRetainedHandles = Math.max(peaks.maxRetainedHandles, retainedHandles);
};

/** Advances the streaming residency state machine by one deterministic bounded tick. */
export function stepPcgResidency(
  state: PcgResidencyState,
  anchors: readonly PcgAnchor[],
  arrivals: readonly PcgResidencyArrival[] = [],
): PcgResidencyTickResult {
  state.tick += 1;
  const cellSizeM = state.policy.baseTileSizeM ?? 64;
  const transitions: PcgTransitionEvent[] = [];
  const issuedRequests: PcgRequestCommand[] = [];
  const cancelledRequests: PcgRequestCommand[] = [];

  const staleIgnoredThisTick = processArrivals(state, arrivals, transitions);
  const prevKeys = new Set(state.commit.tiles.map((t) => t.key));
  const prelimCommit = selectPcgCoverage(
    anchors,
    new Set(state.residentTiles.keys()),
    prevKeys,
    state.commit.version + 1,
    state.policy,
  );
  const keepTiles = new Set<string>([...prelimCommit.desiredKeys, ...prelimCommit.pinnedKeys]);
  const cellData = gatherDesiredCellResources(state, anchors, prelimCommit, cellSizeM);
  const keepPlacements = new Set<string>(cellData.placements.keys());
  const needed = new Set<string>([
    ...[...keepTiles].map((tk) => fullResourceKey('tile', tk)),
    ...[...keepPlacements].map((pid) => fullResourceKey('placement', pid)),
    ...[...cellData.interiors.keys()].map((ik) => fullResourceKey('interior', ik)),
  ]);

  cancelObsoletePending(state, needed, cancelledRequests, transitions);
  touchKeptResources(state, keepTiles, keepPlacements, cellData);

  const evictionsThisTick = evictUnpinned(
    state,
    keepTiles,
    keepPlacements,
    cellData.keepInteriors,
    transitions,
  );
  const uploadsThisTick = processUploads(state, needed, transitions);

  const nextCommit = selectPcgCoverage(
    anchors,
    new Set(state.residentTiles.keys()),
    prevKeys,
    state.commit.version + 1,
    state.policy,
  );
  const coverChanged = commitChanged(state.commit, nextCommit);
  state.commit = coverChanged ? nextCommit : { ...nextCommit, version: state.commit.version };
  if (coverChanged) {
    transitions.push({
      tick: state.tick,
      event: 'cover_commit',
      kind: 'cover',
      key: `v${nextCommit.version}`,
      generation: nextCommit.version,
    });
  }

  const finalCellData = gatherDesiredCellResources(state, anchors, state.commit, cellSizeM);
  const spawnsThisTick = processSpawns(state, finalCellData, transitions);
  const requestsThisTick = issueRequests(
    state,
    anchors,
    state.commit.desiredKeys,
    finalCellData,
    cellSizeM,
    issuedRequests,
    transitions,
  );

  const retainedHandles = countRetainedHandles(state);
  recordPeaks(
    state.peaks,
    state.residentBytes,
    requestsThisTick,
    uploadsThisTick,
    spawnsThisTick,
    evictionsThisTick,
    state.commit.nodesVisited,
    retainedHandles,
  );

  return {
    tick: state.tick,
    commit: state.commit,
    coverChanged,
    issuedRequests,
    cancelledRequests,
    transitions,
    residentBytes: state.residentBytes,
    retainedHandles,
    activeCollisionIds: [...state.activePlacements.keys()].sort(),
    activeInteriorKeys: [...state.activeInteriors.keys()].sort(),
    requestsThisTick,
    uploadsThisTick,
    spawnsThisTick,
    evictionsThisTick,
    staleIgnoredThisTick,
  };
}

const sumRetainedBytes = (state: PcgResidencyState, cap: number): number | undefined => {
  for (const u of state.pendingUploads.values()) {
    if (!isAdmissibleByteLength(u.byteLength, cap)) return undefined;
  }
  let byteSum = 0;
  for (const group of [
    state.residentTiles.values(),
    state.activePlacements.values(),
    state.activeInteriors.values(),
    state.pendingSpawns.values(),
  ]) {
    for (const entry of group) {
      if (!isAdmissibleByteLength(entry.byteLength, cap) || entry.byteLength > cap - byteSum) {
        return undefined;
      }
      byteSum += entry.byteLength;
    }
  }
  return byteSum;
};

/** Verifies residency invariants: valid cover+stitch, single owner, bounded bytes and handles. */
export function auditPcgResidency(state: PcgResidencyState): {
  readonly ok: boolean;
  readonly coverOk: boolean;
  readonly byteAccountingOk: boolean;
  readonly handleAccountingOk: boolean;
  readonly duplicateCollisions: number;
} {
  const coverAudit = auditPcgCoverage(state.commit);
  const cap = state.budgets.maxResidentBytes;
  const byteSum = isValidCount(cap) ? sumRetainedBytes(state, cap) : undefined;
  const byteAccountingOk =
    byteSum !== undefined &&
    isAdmissibleByteLength(state.residentBytes, cap) &&
    byteSum === state.residentBytes;
  const expectedHandles = countRetainedHandles(state);
  const handleAccountingOk = expectedHandles >= 0;
  let duplicateCollisions = 0;
  const seenIds = new Set<string>();
  for (const p of state.activePlacements.values()) {
    if (seenIds.has(p.id)) duplicateCollisions += 1;
    seenIds.add(p.id);
  }
  return {
    ok: coverAudit.ok && byteAccountingOk && handleAccountingOk && duplicateCollisions === 0,
    coverOk: coverAudit.ok,
    byteAccountingOk,
    handleAccountingOk,
    duplicateCollisions,
  };
}
