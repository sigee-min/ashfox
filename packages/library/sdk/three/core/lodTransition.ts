import * as THREE from 'three';

/** Bounded transition duration for live chunk LOD handoffs (ms). */
const DEFAULT_LOD_TRANSITION_MS = 180;
/** Minimum dwell hold after a live LOD switch to prevent boundary flicker (ms). */
const DEFAULT_LOD_MIN_DWELL_MS = 120;
/** Symmetric deadband hysteresis fraction (total width around each threshold). */
export const DEFAULT_LOD_SYMMETRIC_HYSTERESIS = 0.15;

const REF_FOV_HALF_TAN = Math.tan(THREE.MathUtils.degToRad(30));
const CAM_POS_SCRATCH = new THREE.Vector3();

const clampLod = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export interface LodBounds {
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
}

export interface LodTransitionOptions {
  readonly nowMs?: number;
  readonly durationMs?: number;
  readonly minDwellMs?: number;
  readonly resident?: readonly boolean[];
  readonly forceImmediate?: boolean;
  readonly onRelease?: (tier: number) => void;
}

export interface LodTransitionSnapshot {
  readonly current: number;
  readonly previous: number;
  readonly target: number;
  readonly progress: number;
  readonly switching: boolean;
  readonly switches: number;
  readonly releasedCount: number;
}

interface LodState {
  current: number;
  previous: number;
  target: number;
  progress: number;
  transitionStartMs: number;
  lastSwitchMs: number;
  initialized: boolean;
  switching: boolean;
  switches: number;
  releasedCount: number;
  readonly releasedTiers: Set<number>;
  readonly pendingReleases: Set<number>;
}

const LOD_STATES = new WeakMap<THREE.LOD, LodState>();

/** Unscaled world-space distance (divided by zoom) from chunk AABB to camera. */
export function computeChunkWorldDistance(
  meta: LodBounds,
  worldRoot: THREE.Object3D,
  camera: THREE.Camera,
): number {
  worldRoot.updateWorldMatrix(true, false);
  const p = worldRoot.worldToLocal(camera.getWorldPosition(CAM_POS_SCRATCH));
  const dx = Math.max(meta.boundsMin[0] - p.x, 0, p.x - meta.boundsMax[0]);
  const dy = Math.max(meta.boundsMin[1] - p.y, 0, p.y - meta.boundsMax[1]);
  const dz = Math.max(meta.boundsMin[2] - p.z, 0, p.z - meta.boundsMax[2]);
  const zoom = (camera as THREE.PerspectiveCamera).zoom || 1;
  return Math.hypot(dx, dy, dz) / zoom;
}

/** Scales world-space distance by normalized perspective FOV so angular error stays consistent across lenses. */
export function scaleLodDistanceByFov(worldDist: number, camera: THREE.Camera): number {
  const persp = camera as THREE.PerspectiveCamera;
  const fovScale =
    persp.isPerspectiveCamera && typeof persp.fov === 'number' && persp.fov > 0
      ? clampLod(Math.tan(THREE.MathUtils.degToRad(persp.fov * 0.5)) / REF_FOV_HALF_TAN, 0.35, 3)
      : 1;
  return worldDist * fovScale;
}

/**
 * Checks whether a chunk LOD tier object holds resident geometry ready to display.
 * Callers can override per-tier residency explicitly during delayed streaming loads.
 */
export function isLodTierResident(obj: THREE.Object3D): boolean {
  const ud = obj.userData as { ashfoxResident?: unknown; ashfoxPending?: unknown } | undefined;
  if (ud?.ashfoxPending === true) return false;
  if (typeof ud?.ashfoxResident === 'boolean') return ud.ashfoxResident;
  return true;
}

const nearestResidentTier = (
  preferred: number,
  fallback: number,
  resident: readonly boolean[],
): number => {
  if (resident[preferred]) return preferred;
  if (resident[fallback]) return fallback;
  let best = fallback;
  let bestDiff = Infinity;
  for (let i = 0; i < resident.length; i += 1) {
    if (!resident[i]) continue;
    const diff = Math.abs(i - preferred);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return best;
};

/**
 * Selects the desired LOD tier using symmetric deadband hysteresis around each threshold
 * and keeping the current resident tier whenever a target tier is not yet resident.
 */
export function selectLodTierWithHysteresis(
  dist: number,
  distances: readonly number[],
  currentTier: number,
  hysteresis = DEFAULT_LOD_SYMMETRIC_HYSTERESIS,
  resident?: readonly boolean[],
): number {
  const count = distances.length;
  if (count <= 1) return 0;
  const band = clampLod(hysteresis * 0.5, 0.04, 0.25);
  let chosen = clampLod(currentTier, 0, count - 1);
  // Step coarser only after exceeding threshold * (1 + band).
  while (chosen + 1 < count) {
    const enter = distances[chosen + 1]! * (1 + band);
    if (dist >= enter) chosen += 1;
    else break;
  }
  // Step finer only after dropping below threshold * (1 - band).
  while (chosen > 0) {
    const exit = distances[chosen]! * (1 - band);
    if (dist <= exit) chosen -= 1;
    else break;
  }
  if (!resident) return chosen;
  return nearestResidentTier(chosen, clampLod(currentTier, 0, count - 1), resident);
}

const getOrCreateState = (lod: THREE.LOD, initialTier: number): LodState => {
  let state = LOD_STATES.get(lod);
  if (!state) {
    state = {
      current: initialTier,
      previous: initialTier,
      target: initialTier,
      progress: 1,
      transitionStartMs: 0,
      lastSwitchMs: -Infinity,
      initialized: false,
      switching: false,
      switches: 0,
      releasedCount: 0,
      releasedTiers: new Set(),
      pendingReleases: new Set(),
    };
    LOD_STATES.set(lod, state);
  }
  return state;
};

const RELEASE_SLOTS: [number, number] = [-1, -1];

const candidateRelease = (state: LodState, tier: number, keepTier: number): number =>
  tier !== keepTier && !state.releasedTiers.has(tier) ? tier : -1;

const markReleased = (state: LodState, tier: number, keepTier: number): number => {
  if (candidateRelease(state, tier, keepTier) < 0) return -1;
  state.releasedTiers.add(tier);
  state.releasedCount += 1;
  return tier;
};

const dispatchPendingRelease = (
  lod: THREE.LOD,
  state: LodState,
  tier: number,
  onRelease: (tier: number) => void,
): void => {
  if (LOD_STATES.get(lod) !== state) return;
  if (!state.pendingReleases.delete(tier)) return;
  if (markReleased(state, tier, state.current) < 0) return;
  onRelease(tier);
};

const flushPendingReleases = (
  lod: THREE.LOD,
  state: LodState,
  first: number,
  second: number,
  onRelease: ((tier: number) => void) | undefined,
): void => {
  if (!onRelease) {
    if (first >= 0) markReleased(state, first, state.current);
    if (second >= 0) markReleased(state, second, state.current);
    return;
  }
  if (first >= 0) state.pendingReleases.add(first);
  if (second >= 0) state.pendingReleases.add(second);
  let completed = false;
  try {
    if (first >= 0) dispatchPendingRelease(lod, state, first, onRelease);
    if (second >= 0) dispatchPendingRelease(lod, state, second, onRelease);
    completed = true;
  } finally {
    if (!completed) {
      if (first >= 0) state.pendingReleases.delete(first);
      if (second >= 0) state.pendingReleases.delete(second);
    }
  }
};

const syncLodVisibility = (lod: THREE.LOD, activeTier: number): void => {
  for (let i = 0; i < lod.levels.length; i += 1) {
    lod.levels[i]!.object.visible = i === activeTier;
  }
};

const computeLodProgress = (state: LodState, nowMs: number, durationMs: number): number => {
  if (!state.switching || durationMs <= 0) return 1;
  return clampLod((nowMs - state.transitionStartMs) / durationMs, 0, 1);
};

const applyLodStep = (
  state: LodState,
  readyDesired: number,
  nowMs: number,
  durationMs: number,
  minDwellMs: number,
  resident: readonly boolean[],
  forceImmediate: boolean,
): void => {
  RELEASE_SLOTS[0] = -1;
  RELEASE_SLOTS[1] = -1;
  if (!state.initialized) {
    state.initialized = true;
    state.current = readyDesired;
    state.previous = readyDesired;
    state.lastSwitchMs = nowMs;
    return;
  }
  const prev = state.current;
  const elapsedSettled = state.switching && nowMs - state.transitionStartMs >= durationMs;
  const jumpImmediate = forceImmediate || Math.abs(readyDesired - prev) > 1 || !resident[prev];
  const holdElapsed =
    (!state.switching || elapsedSettled) && nowMs - state.lastSwitchMs >= minDwellMs;
  const canSwitch =
    readyDesired !== prev && resident[readyDesired] === true && (jumpImmediate || holdElapsed);
  if (!canSwitch) {
    if (elapsedSettled) {
      RELEASE_SLOTS[0] = candidateRelease(state, state.previous, prev);
      state.switching = false;
      state.previous = prev;
    }
    return;
  }
  // Resolve any in-flight previous tier against the surviving target before overwriting it.
  if (state.switching) {
    RELEASE_SLOTS[0] = candidateRelease(state, state.previous, readyDesired);
    state.switching = false;
  }
  state.previous = prev;
  state.current = readyDesired;
  state.lastSwitchMs = nowMs;
  state.transitionStartMs = nowMs;
  state.releasedTiers.delete(readyDesired);
  state.pendingReleases.delete(readyDesired);
  state.switches += 1;
  if (durationMs > 0 && !jumpImmediate) {
    state.switching = true;
  } else {
    RELEASE_SLOTS[1] = candidateRelease(state, prev, readyDesired);
    state.previous = readyDesired;
  }
};

const resolveDefaultNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

/**
 * Advances the bounded live LOD transition for a chunk `THREE.LOD`.
 * Keeps the current resident representation visible during delayed loads and anti-flutter dwell
 * holds, overrides holds on residency loss when a ready replacement exists, resolves interrupted
 * transitions before overwriting `previous`, and invokes `onRelease` once per superseded residency
 * without releasing the surviving selection.
 */
export function stepLodTransition(
  lod: THREE.LOD,
  desiredTier: number,
  resident: readonly boolean[],
  options: LodTransitionOptions = {},
): LodTransitionSnapshot {
  const nowMs = options.nowMs ?? resolveDefaultNow();
  const durationMs = Math.max(0, options.durationMs ?? DEFAULT_LOD_TRANSITION_MS);
  const minDwellMs = Math.max(0, options.minDwellMs ?? DEFAULT_LOD_MIN_DWELL_MS);
  const visibleIdx = Math.max(
    0,
    lod.levels.findIndex((lv) => lv.object.visible),
  );
  const state = getOrCreateState(lod, visibleIdx);
  const readyDesired = nearestResidentTier(desiredTier, state.current, resident);
  state.target = desiredTier;

  applyLodStep(
    state,
    readyDesired,
    nowMs,
    durationMs,
    minDwellMs,
    resident,
    options.forceImmediate === true,
  );
  const firstRelease = RELEASE_SLOTS[0];
  const secondRelease =
    RELEASE_SLOTS[1] >= 0 && RELEASE_SLOTS[1] !== firstRelease ? RELEASE_SLOTS[1] : -1;

  state.progress = computeLodProgress(state, nowMs, durationMs);
  // Ensure surviving tier stays strictly visible before any release callback runs.
  syncLodVisibility(lod, state.current);
  flushPendingReleases(lod, state, firstRelease, secondRelease, options.onRelease);

  const live = LOD_STATES.get(lod) ?? state;
  return {
    current: live.current,
    previous: live.previous,
    target: live.target,
    progress: live.progress,
    switching: live.switching,
    switches: live.switches,
    releasedCount: live.releasedCount,
  };
}

/** Releases transition tracking state for a chunk `THREE.LOD` during unload or disposal. */
export function releaseLodTransition(lod: THREE.LOD | undefined): void {
  if (lod) LOD_STATES.delete(lod);
}

/** Positions chunk LOD levels around chunk bounds and binds symmetric, residency-gated updates. */
export function configureChunkLod(
  lod: THREE.LOD,
  bounds: LodBounds,
  dists: readonly number[] | undefined,
  hysteresis: number,
  onUpdate: (camera: THREE.Camera, forceImmediate: boolean) => void,
  initialCamera?: THREE.Camera,
): void {
  const cxW = (bounds.boundsMin[0] + bounds.boundsMax[0]) * 0.5;
  const cyW = (bounds.boundsMin[1] + bounds.boundsMax[1]) * 0.5;
  const czW = (bounds.boundsMin[2] + bounds.boundsMax[2]) * 0.5;
  lod.position.set(cxW, cyW, czW);
  lod.levels.forEach((lv, i) => {
    if (dists?.[i] !== undefined) lv.distance = dists[i]!;
    lv.hysteresis = hysteresis;
    lv.object.visible = i === 0;
    lv.object.position.set(
      lv.object.position.x - cxW,
      lv.object.position.y - cyW,
      lv.object.position.z - czW,
    );
  });
  lod.update = (camera: THREE.Camera) => onUpdate(camera, false);
  if (initialCamera) onUpdate(initialCamera, true);
}
