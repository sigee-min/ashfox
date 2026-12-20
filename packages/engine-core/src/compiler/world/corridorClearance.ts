/**
 * Single canonical clearance mask and vertical-level registry for corridors.
 *
 * Keyed via WeakMap on the owning `roadMask` TypedArray so terrain grading, S2 civil filtering,
 * chunk surface emission, flora emission, and audits read one identical source of truth without
 * duplicating grid buffers or altering unrelated world contracts.
 */

export const CLEARANCE_PAVED = 1;
export const CLEARANCE_STEP = 2;
const CLEARANCE_ACCESS = 4;
export const CLEARANCE_DECK = 8;
export const CLEARANCE_HARD_CORE = 16;

interface ClearanceLevelEntry {
  readonly level: number;
  readonly flags: number;
  readonly ownerId: string;
}

interface CorridorClearanceState {
  readonly flags: Uint8Array;
  readonly levelY: Float32Array;
  readonly deckLevels: Map<number, ClearanceLevelEntry[]>;
  readonly tagsByCell: Map<number, string[]>;
}

const CLEARANCE_STORE = new WeakMap<Float32Array, CorridorClearanceState>();

const ensureCorridorClearance = (roadMask: Float32Array): CorridorClearanceState => {
  const existing = CLEARANCE_STORE.get(roadMask);
  if (existing && existing.flags.length === roadMask.length) return existing;
  const levelY = new Float32Array(roadMask.length);
  levelY.fill(NaN);
  const state: CorridorClearanceState = {
    flags: new Uint8Array(roadMask.length),
    levelY,
    deckLevels: new Map(),
    tagsByCell: new Map(),
  };
  CLEARANCE_STORE.set(roadMask, state);
  return state;
};

/**
 * Records clearance flags, vertical level, and optional tags on a single grid cell.
 * Bridge deck entries (`CLEARANCE_DECK`) live in `deckLevels` so they NEVER suppress
 * underlying ground terrain or erase a lower crossing level.
 */
export const markCorridorClearanceCell = (
  roadMask: Float32Array,
  idx: number,
  flags: number,
  levelY: number,
  ownerId: string,
  tags?: readonly string[],
): void => {
  if (idx < 0 || idx >= roadMask.length) return;
  const state = ensureCorridorClearance(roadMask);
  if ((flags & CLEARANCE_DECK) !== 0) {
    const list = state.deckLevels.get(idx);
    const entry: ClearanceLevelEntry = { level: levelY, flags, ownerId };
    if (list) {
      const existing = list.findIndex((e) => e.ownerId === ownerId);
      if (existing >= 0) list[existing] = entry;
      else list.push(entry);
    } else {
      state.deckLevels.set(idx, [entry]);
    }
    return;
  }
  state.flags[idx] = (state.flags[idx] ?? 0) | flags;
  if (Number.isFinite(levelY)) {
    state.levelY[idx] = levelY;
  }
  if (tags?.length) {
    const prev = state.tagsByCell.get(idx);
    if (!prev) state.tagsByCell.set(idx, [...tags]);
    else {
      for (const tag of tags) {
        if (!prev.includes(tag)) prev.push(tag);
      }
    }
  }
};

export const isCorridorHardProtected = (roadMask: Float32Array, idx: number): boolean => {
  const state = CLEARANCE_STORE.get(roadMask);
  if (!state) return false;
  return ((state.flags[idx] ?? 0) & (CLEARANCE_HARD_CORE | CLEARANCE_STEP | CLEARANCE_PAVED)) !== 0;
};

/** Returns `roadMask[idx]` lifted to `minMask` when the cell is hard-protected by a corridor. */
export const effectiveRoadMask = (roadMask: Float32Array, idx: number, minMask: number): number => {
  const val = roadMask[idx]!;
  return isCorridorHardProtected(roadMask, idx) && val < minMask ? minMask : val;
};

export const isCorridorFloraCleared = (roadMask: Float32Array, idx: number): boolean => {
  const state = CLEARANCE_STORE.get(roadMask);
  if (!state) return false;
  if (
    ((state.flags[idx] ?? 0) &
      (CLEARANCE_PAVED | CLEARANCE_STEP | CLEARANCE_ACCESS | CLEARANCE_HARD_CORE)) !==
    0
  ) {
    return true;
  }
  const tags = state.tagsByCell.get(idx);
  return Boolean(tags?.includes('flora') || tags?.includes('vegetation'));
};

/** Returns all recorded vertical corridor levels at a cell (ground + any separated decks). */
export const corridorLevelsAt = (
  roadMask: Float32Array,
  idx: number,
): readonly ClearanceLevelEntry[] => {
  const state = CLEARANCE_STORE.get(roadMask);
  if (!state) return [];
  const out: ClearanceLevelEntry[] = [];
  const groundFlags = state.flags[idx] ?? 0;
  if (groundFlags !== 0 && Number.isFinite(state.levelY[idx]!)) {
    out.push({ level: state.levelY[idx]!, flags: groundFlags, ownerId: 'ground' });
  }
  const decks = state.deckLevels.get(idx);
  if (decks) out.push(...decks);
  return out;
};
