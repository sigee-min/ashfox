import * as THREE from 'three';
import {
  LOD_REFERENCE_QUALITY,
  LOD_REFERENCE_VIEWPORT_HEIGHT_PX,
  LOOK_QUALITY_TIERS,
  lodErrorFromReferenceDistance,
  type LookQualityTier,
} from '../../spec/look';

/** Bounded transition duration for live chunk LOD handoffs (ms). */
const DEFAULT_LOD_TRANSITION_MS = 180;
/** Minimum dwell hold after a live LOD switch to prevent boundary flicker (ms). */
const DEFAULT_LOD_MIN_DWELL_MS = 120;
/** Symmetric deadband hysteresis fraction (total width around each threshold). */
export const DEFAULT_LOD_SYMMETRIC_HYSTERESIS = 0.15;

const CAM_POS_SCRATCH = new THREE.Vector3();
const LOD_VIEWPORT_SCRATCH = new THREE.Vector2();
const LOD_SCALE_SCRATCH = new THREE.Vector3();
const LOD_CLOSEST_SCRATCH = new THREE.Vector3();
const LOD_CAM_INV_SCRATCH = new THREE.Matrix4();
const LOD_BOUNDS_MAT_SCRATCH = new THREE.Matrix4();

const clampLod = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export interface LodBounds {
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
}

export type LodVolume = LodBounds | THREE.Box3 | THREE.Sphere;

export interface LodProjectionOptions {
  readonly quality?: LookQualityTier;
  readonly renderer?: THREE.WebGLRenderer;
  readonly viewportHeightPx?: number;
  readonly hysteresis?: number;
  readonly resident?: readonly boolean[];
  readonly pixelErrors?: readonly number[];
}

export interface LodTransitionOptions {
  readonly nowMs?: number;
  readonly durationMs?: number;
  readonly minDwellMs?: number;
  readonly resident?: readonly boolean[];
  readonly forceImmediate?: boolean;
  readonly onRelease?: (tier: number) => void;
  readonly quality?: LookQualityTier;
  readonly renderer?: THREE.WebGLRenderer;
  readonly viewportHeightPx?: number;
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
const LOD_UPDATERS = new WeakMap<
  THREE.LOD,
  (camera: THREE.Camera, forceImmediate: boolean) => void
>();

/** Physical viewport height in pixels from the active drawing buffer (CSS height * DPR once). */
function resolveLodViewportHeightPx(
  renderer?: THREE.WebGLRenderer,
  viewportHeightPx?: number,
): number {
  if (renderer && typeof renderer.getDrawingBufferSize === 'function') {
    renderer.getDrawingBufferSize(LOD_VIEWPORT_SCRATCH);
    if (LOD_VIEWPORT_SCRATCH.y > 0) return LOD_VIEWPORT_SCRATCH.y;
  }
  if (
    typeof viewportHeightPx === 'number' &&
    Number.isFinite(viewportHeightPx) &&
    viewportHeightPx > 0
  ) {
    return viewportHeightPx;
  }
  return LOD_REFERENCE_VIEWPORT_HEIGHT_PX;
}

/** Conservative maximum axis world scale transforming local geometric error into world metres. */
function computeConservativeWorldScale(owner: THREE.Object3D | null): number {
  if (!owner) return 1;
  owner.updateWorldMatrix(true, false);
  owner.getWorldScale(LOD_SCALE_SCRATCH);
  const scale = Math.max(
    Math.abs(LOD_SCALE_SCRATCH.x),
    Math.abs(LOD_SCALE_SCRATCH.y),
    Math.abs(LOD_SCALE_SCRATCH.z),
  );
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

/** Resolves per-tier local geometric errors (metres), inverting reference distances when absent. */
export function resolveLodErrors(
  explicitErrors: readonly number[] | undefined,
  referenceDistances: readonly number[],
  out: number[] = [],
): number[] {
  const count = referenceDistances.length;
  out.length = count;
  for (let i = 0; i < count; i += 1) {
    if (i === 0) {
      out[0] = 0;
      continue;
    }
    const explicit = explicitErrors?.[i];
    out[i] =
      typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0
        ? explicit
        : lodErrorFromReferenceDistance(referenceDistances[i] ?? 0, i);
  }
  return out;
}

const readAabb = (bounds: LodBounds | THREE.Box3) =>
  bounds instanceof THREE.Box3
    ? ([
        bounds.min.x,
        bounds.min.y,
        bounds.min.z,
        bounds.max.x,
        bounds.max.y,
        bounds.max.z,
      ] as const)
    : ([
        bounds.boundsMin[0],
        bounds.boundsMin[1],
        bounds.boundsMin[2],
        bounds.boundsMax[0],
        bounds.boundsMax[1],
        bounds.boundsMax[2],
      ] as const);

/** World-space Euclidean distance (unscaled by zoom) from bounds to camera. */
export function computeBoundsWorldDistance(
  bounds: LodVolume,
  owner: THREE.Object3D | null,
  camera: THREE.Camera,
): number {
  camera.getWorldPosition(CAM_POS_SCRATCH);
  if (bounds instanceof THREE.Sphere) {
    if (owner) {
      owner.updateWorldMatrix(true, false);
      LOD_CLOSEST_SCRATCH.copy(bounds.center).applyMatrix4(owner.matrixWorld);
      const rWorld = bounds.radius * computeConservativeWorldScale(owner);
      return Math.max(0, LOD_CLOSEST_SCRATCH.distanceTo(CAM_POS_SCRATCH) - rWorld);
    }
    return Math.max(0, bounds.distanceToPoint(CAM_POS_SCRATCH));
  }
  const [minX, minY, minZ, maxX, maxY, maxZ] = readAabb(bounds);
  if (owner) {
    owner.updateWorldMatrix(true, false);
    LOD_CLOSEST_SCRATCH.copy(CAM_POS_SCRATCH);
    owner.worldToLocal(LOD_CLOSEST_SCRATCH);
    LOD_CLOSEST_SCRATCH.set(
      clampLod(LOD_CLOSEST_SCRATCH.x, minX, maxX),
      clampLod(LOD_CLOSEST_SCRATCH.y, minY, maxY),
      clampLod(LOD_CLOSEST_SCRATCH.z, minZ, maxZ),
    );
    return owner.localToWorld(LOD_CLOSEST_SCRATCH).distanceTo(CAM_POS_SCRATCH);
  }
  const dx = Math.max(minX - CAM_POS_SCRATCH.x, 0, CAM_POS_SCRATCH.x - maxX);
  const dy = Math.max(minY - CAM_POS_SCRATCH.y, 0, CAM_POS_SCRATCH.y - maxY);
  const dz = Math.max(minZ - CAM_POS_SCRATCH.z, 0, CAM_POS_SCRATCH.z - maxZ);
  return Math.hypot(dx, dy, dz);
}

const sphereCameraDepth = (
  sphere: THREE.Sphere,
  owner: THREE.Object3D | null,
  camera: THREE.Camera,
  mat: THREE.Matrix4,
  near: number,
): number => {
  const rWorld = sphere.radius * computeConservativeWorldScale(owner);
  camera.getWorldPosition(CAM_POS_SCRATCH);
  if (owner) LOD_CLOSEST_SCRATCH.copy(sphere.center).applyMatrix4(owner.matrixWorld);
  else LOD_CLOSEST_SCRATCH.copy(sphere.center);
  if (LOD_CLOSEST_SCRATCH.distanceToSquared(CAM_POS_SCRATCH) <= rWorld * rWorld) return 0;
  const worldDist = LOD_CLOSEST_SCRATCH.distanceTo(CAM_POS_SCRATCH);
  const e = mat.elements;
  const cx = sphere.center.x;
  const cy = sphere.center.y;
  const cz = sphere.center.z;
  const depthCenter = -(e[2]! * cx + e[6]! * cy + e[10]! * cz + e[14]!);
  const minDepth = depthCenter - rWorld;
  const maxDepth = depthCenter + rWorld;
  if (minDepth <= near && maxDepth > 0) return 0;
  if (minDepth > near) return minDepth;
  return Math.max(near, worldDist - rWorld);
};

/**
 * Nearest positive camera-space depth of a bounds volume.
 * Returns `0` when the camera lies inside the bounds or the bounds intersect the near plane,
 * keeping those tiers at full detail. Falls back to Euclidean world distance when wholly behind.
 */
function computeBoundsCameraDepth(
  bounds: LodVolume,
  owner: THREE.Object3D | null,
  camera: THREE.Camera,
): number {
  camera.updateWorldMatrix(true, false);
  LOD_CAM_INV_SCRATCH.copy(camera.matrixWorld).invert();
  if (owner) {
    owner.updateWorldMatrix(true, false);
    LOD_BOUNDS_MAT_SCRATCH.multiplyMatrices(LOD_CAM_INV_SCRATCH, owner.matrixWorld);
  } else {
    LOD_BOUNDS_MAT_SCRATCH.copy(LOD_CAM_INV_SCRATCH);
  }
  const near = (camera as THREE.PerspectiveCamera).near ?? 0;
  if (bounds instanceof THREE.Sphere) {
    return sphereCameraDepth(bounds, owner, camera, LOD_BOUNDS_MAT_SCRATCH, near);
  }
  const [minX, minY, minZ, maxX, maxY, maxZ] = readAabb(bounds);
  camera.getWorldPosition(LOD_CLOSEST_SCRATCH);
  if (owner) owner.worldToLocal(LOD_CLOSEST_SCRATCH);
  if (
    LOD_CLOSEST_SCRATCH.x >= minX &&
    LOD_CLOSEST_SCRATCH.x <= maxX &&
    LOD_CLOSEST_SCRATCH.y >= minY &&
    LOD_CLOSEST_SCRATCH.y <= maxY &&
    LOD_CLOSEST_SCRATCH.z >= minZ &&
    LOD_CLOSEST_SCRATCH.z <= maxZ
  ) {
    return 0;
  }
  const e = LOD_BOUNDS_MAT_SCRATCH.elements;
  let minDepth = Infinity;
  let maxDepth = -Infinity;
  for (let i = 0; i < 8; i += 1) {
    const x = i & 1 ? maxX : minX;
    const y = i & 2 ? maxY : minY;
    const z = i & 4 ? maxZ : minZ;
    const depth = -(e[2]! * x + e[6]! * y + e[10]! * z + e[14]!);
    if (depth < minDepth) minDepth = depth;
    if (depth > maxDepth) maxDepth = depth;
  }
  if (minDepth <= near && maxDepth > 0) return 0;
  if (minDepth > near) return minDepth;
  return computeBoundsWorldDistance(bounds, owner, camera);
}

/**
 * Projected pixel error of a world-space geometric error `errorWorldM` in physical pixels.
 * Perspective: `e * H * |Pyy| / (2 * depth)`. Orthographic: `e * H * |Pyy| / 2`.
 */
function computeProjectedErrorPx(
  errorWorldM: number,
  camera: THREE.Camera,
  boundsDepth: number,
  viewportHeightPx: number,
): number {
  if (!(errorWorldM > 0)) return 0;
  if (!Number.isFinite(errorWorldM)) return Infinity;
  const pyy = Math.abs(camera.projectionMatrix?.elements?.[5] ?? 0);
  const h = viewportHeightPx > 0 ? viewportHeightPx : LOD_REFERENCE_VIEWPORT_HEIGHT_PX;
  if ((camera as THREE.OrthographicCamera).isOrthographicCamera) return (errorWorldM * h * pyy) / 2;
  if (!(boundsDepth > 0)) return Infinity;
  return (errorWorldM * h * pyy) / (2 * boundsDepth);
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
 * Selects the coarsest acceptable LOD tier whose projected pixel error stays within ordered
 * per-tier pixel tolerances using symmetric deadband hysteresis and resident fallback.
 */
export function selectLodTierByProjectedError(
  errorsM: readonly number[],
  camera: THREE.Camera,
  bounds: LodVolume,
  owner: THREE.Object3D | null,
  currentTier: number,
  options: LodProjectionOptions = {},
): number {
  const count = errorsM.length;
  if (count <= 1) return 0;
  const tolerances =
    options.pixelErrors ??
    LOOK_QUALITY_TIERS[options.quality ?? LOD_REFERENCE_QUALITY].lodPixelErrors;
  const worldScale = computeConservativeWorldScale(owner);
  const h = resolveLodViewportHeightPx(options.renderer, options.viewportHeightPx);
  const depth = (camera as THREE.OrthographicCamera).isOrthographicCamera
    ? 1
    : computeBoundsCameraDepth(bounds, owner, camera);
  const band = clampLod((options.hysteresis ?? DEFAULT_LOD_SYMMETRIC_HYSTERESIS) * 0.5, 0.04, 0.25);
  const tolAt = (tierIdx: number): number =>
    tolerances[Math.min(tolerances.length - 1, Math.max(0, tierIdx - 1))]!;
  let chosen = clampLod(currentTier, 0, count - 1);
  // Step coarser only when projected error drops inside tolerance * (1 - band).
  while (chosen + 1 < count) {
    const errPx = computeProjectedErrorPx(
      (errorsM[chosen + 1] ?? 0) * worldScale,
      camera,
      depth,
      h,
    );
    if (errPx <= tolAt(chosen + 1) * (1 - band)) chosen += 1;
    else break;
  }
  // Step finer only when projected error exceeds tolerance * (1 + band).
  while (chosen > 0) {
    const errPx = computeProjectedErrorPx((errorsM[chosen] ?? 0) * worldScale, camera, depth, h);
    if (errPx >= tolAt(chosen) * (1 + band)) chosen -= 1;
    else break;
  }
  if (!options.resident) return chosen;
  return nearestResidentTier(chosen, clampLod(currentTier, 0, count - 1), options.resident);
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
  if (!lod) return;
  LOD_STATES.delete(lod);
  LOD_UPDATERS.delete(lod);
}

/** Runs the registered projected-error update callback for a chunk `THREE.LOD`. */
export function refreshChunkLod(
  lod: THREE.LOD,
  camera: THREE.Camera,
  forceImmediate: boolean,
): boolean {
  const updater = LOD_UPDATERS.get(lod);
  if (!updater) return false;
  updater(camera, forceImmediate);
  return true;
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
  LOD_UPDATERS.set(lod, onUpdate);
  lod.update = (camera: THREE.Camera) => onUpdate(camera, false);
  if (initialCamera) onUpdate(initialCamera, true);
}
