import * as THREE from 'three';
import {
  LOD_REFERENCE_QUALITY,
  LOD_REFERENCE_VIEWPORT_HEIGHT_PX,
  LOOK_QUALITY_TIERS,
  lodErrorFromReferenceDistance,
  type LookQualityTier,
} from '../../spec/look';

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
