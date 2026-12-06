import * as THREE from 'three';

export interface SceneBoundsOptions {
  readonly excludeHorizon?: boolean;
}

export interface OpticalFrameOptions {
  readonly azimuth: number;
  readonly elevation: number;
  readonly padding?: number;
}

export interface OpticalFrameResult {
  readonly target: THREE.Vector3;
  readonly distance: number;
}

interface ProjectedCorner {
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
}

const EXCLUDED_HORIZON_RE = /^(?:world_horizon|world_sky|ashfoxWorldSky|ashfoxWorldAtmosphere)/;
const ZERO_SCALE_EPS = 1e-4;
const DEFAULT_FRAME_PADDING = 1.14;
const FALLBACK_HALF = 0.5;

const isZeroScale = (obj: THREE.Object3D): boolean =>
  Math.abs(obj.scale.x) < ZERO_SCALE_EPS &&
  Math.abs(obj.scale.y) < ZERO_SCALE_EPS &&
  Math.abs(obj.scale.z) < ZERO_SCALE_EPS;

const refreshSkeletonBones = (skinned: THREE.SkinnedMesh): void => {
  for (const bone of skinned.skeleton.bones) {
    bone?.updateWorldMatrix(true, false);
  }
};

const unionBox = (
  box: THREE.Box3 | null,
  worldMatrix: THREE.Matrix4,
  scratch: THREE.Box3,
  out: THREE.Box3,
): void => {
  if (!box || box.isEmpty()) return;
  scratch.copy(box).applyMatrix4(worldMatrix);
  out.union(scratch);
};

const addMeshBounds = (obj: THREE.Object3D, scratch: THREE.Box3, out: THREE.Box3): void => {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh || !mesh.geometry) return;
  const skinned = obj as THREE.SkinnedMesh;
  if (skinned.isSkinnedMesh && skinned.skeleton && mesh.geometry.getAttribute('position')) {
    refreshSkeletonBones(skinned);
    skinned.computeBoundingBox();
    unionBox(skinned.boundingBox, skinned.matrixWorld, scratch, out);
    return;
  }
  const instanced = obj as THREE.InstancedMesh;
  if (instanced.isInstancedMesh) {
    instanced.computeBoundingBox();
    unionBox(instanced.boundingBox, instanced.matrixWorld, scratch, out);
    return;
  }
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
  unionBox(mesh.geometry.boundingBox, mesh.matrixWorld, scratch, out);
};

/**
 * Computes world-space rendered bounds by traversing visible, non-zero-scale meshes and
 * recomputing posed `SkinnedMesh` / `InstancedMesh` bounds fresh on every call.
 */
export function computeRenderedSceneBounds(
  root: THREE.Object3D,
  opts?: SceneBoundsOptions,
): THREE.Box3 {
  const out = new THREE.Box3();
  if (!root) return out;
  root.updateWorldMatrix(true, true);
  root.updateMatrixWorld(true);
  const excludeHorizon = Boolean(opts?.excludeHorizon);
  const scratch = new THREE.Box3();
  const stack: THREE.Object3D[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!cur.visible || isZeroScale(cur)) continue;
    if (excludeHorizon && EXCLUDED_HORIZON_RE.test(cur.name || '')) continue;
    addMeshBounds(cur, scratch, out);
    for (const child of cur.children) stack.push(child);
  }
  return out;
}

const buildCameraBasis = (
  azimuth: number,
  elevation: number,
): { readonly dir: THREE.Vector3; readonly right: THREE.Vector3; readonly up: THREE.Vector3 } => {
  const cosEl = Math.cos(elevation);
  const dir = new THREE.Vector3(
    Math.sin(azimuth) * cosEl,
    Math.sin(elevation),
    Math.cos(azimuth) * cosEl,
  ).normalize();
  const right = new THREE.Vector3(Math.cos(azimuth), 0, -Math.sin(azimuth)).normalize();
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();
  return { dir, right, up };
};

const projectBoxCorners = (
  size: THREE.Vector3,
  right: THREE.Vector3,
  up: THREE.Vector3,
  dir: THREE.Vector3,
): readonly ProjectedCorner[] => {
  const hx = Math.max(1e-3, size.x * 0.5);
  const hy = Math.max(1e-3, size.y * 0.5);
  const hz = Math.max(1e-3, size.z * 0.5);
  const corner = new THREE.Vector3();
  const corners: ProjectedCorner[] = [];
  for (const cx of [-1, 1]) {
    for (const cy of [-1, 1]) {
      for (const cz of [-1, 1]) {
        corner.set(cx * hx, cy * hy, cz * hz);
        corners.push({
          rx: corner.dot(right),
          ry: corner.dot(up),
          rz: corner.dot(dir),
        });
      }
    }
  }
  return corners;
};

const solveTightDistance = (
  corners: readonly ProjectedCorner[],
  offX: number,
  offY: number,
  tanHalfH: number,
  tanHalfV: number,
  padding: number,
): number => {
  let dist = 0.25;
  for (const c of corners) {
    const reqX = (Math.abs(c.rx - offX) * padding) / tanHalfH;
    const reqY = (Math.abs(c.ry - offY) * padding) / tanHalfV;
    dist = Math.max(dist, c.rz + Math.max(reqX, reqY));
  }
  return dist;
};

const solveCenteredOffsets = (
  corners: readonly ProjectedCorner[],
  offX: number,
  offY: number,
  dist: number,
  tanHalfH: number,
  tanHalfV: number,
): { readonly offX: number; readonly offY: number } => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let iMinX = 0;
  let iMaxX = 0;
  let iMinY = 0;
  let iMaxY = 0;
  for (let i = 0; i < corners.length; i += 1) {
    const c = corners[i]!;
    const depth = Math.max(1e-4, dist - c.rz);
    const nx = (c.rx - offX) / (depth * tanHalfH);
    const ny = (c.ry - offY) / (depth * tanHalfV);
    if (nx < minX) {
      minX = nx;
      iMinX = i;
    }
    if (nx > maxX) {
      maxX = nx;
      iMaxX = i;
    }
    if (ny < minY) {
      minY = ny;
      iMinY = i;
    }
    if (ny > maxY) {
      maxY = ny;
      iMaxY = i;
    }
  }
  const wMinX = 1 / Math.max(1e-4, dist - corners[iMinX]!.rz);
  const wMaxX = 1 / Math.max(1e-4, dist - corners[iMaxX]!.rz);
  const wMinY = 1 / Math.max(1e-4, dist - corners[iMinY]!.rz);
  const wMaxY = 1 / Math.max(1e-4, dist - corners[iMaxY]!.rz);
  return {
    offX: (wMinX * corners[iMinX]!.rx + wMaxX * corners[iMaxX]!.rx) / (wMinX + wMaxX),
    offY: (wMinY * corners[iMinY]!.ry + wMaxY * corners[iMaxY]!.ry) / (wMinY + wMaxY),
  };
};

/**
 * Frames `box` under perspective projection so all 8 projected corners sit symmetrically
 * centered in 2D NDC (`|(minNdc + maxNdc) * 0.5| < 0.01`) with uniform margin.
 */
export function framePerspectiveOptically(
  camera: THREE.PerspectiveCamera,
  box: THREE.Box3,
  opts: OpticalFrameOptions,
): OpticalFrameResult {
  const activeBox = box.isEmpty()
    ? new THREE.Box3(
        new THREE.Vector3(-FALLBACK_HALF, 0, -FALLBACK_HALF),
        new THREE.Vector3(FALLBACK_HALF, 1, FALLBACK_HALF),
      )
    : box;
  const padding = opts.padding ?? DEFAULT_FRAME_PADDING;
  const center = activeBox.getCenter(new THREE.Vector3());
  const size = activeBox.getSize(new THREE.Vector3());
  const { dir, right, up } = buildCameraBasis(opts.azimuth, opts.elevation);
  const aspect = Number.isFinite(camera.aspect) && camera.aspect > 0 ? camera.aspect : 1;
  const tanHalfV = Math.max(1e-4, Math.tan(THREE.MathUtils.degToRad(camera.fov || 34) * 0.5));
  const tanHalfH = tanHalfV * aspect;
  const corners = projectBoxCorners(size, right, up, dir);

  let offX = 0;
  let offY = 0;
  let distance = solveTightDistance(corners, offX, offY, tanHalfH, tanHalfV, padding);
  for (let pass = 0; pass < 3; pass += 1) {
    ({ offX, offY } = solveCenteredOffsets(corners, offX, offY, distance, tanHalfH, tanHalfV));
    distance = solveTightDistance(corners, offX, offY, tanHalfH, tanHalfV, padding);
  }

  let minRz = Infinity;
  let maxRz = -Infinity;
  for (const c of corners) {
    if (c.rz < minRz) minRz = c.rz;
    if (c.rz > maxRz) maxRz = c.rz;
  }
  const target = center.clone().addScaledVector(right, offX).addScaledVector(up, offY);
  const minDepth = Math.max(0.02, distance - maxRz);
  const maxDepth = Math.max(minDepth + 1, distance - minRz);
  if (Math.abs(Math.cos(opts.elevation)) < 1e-3) camera.up.copy(up);
  else camera.up.set(0, 1, 0);
  camera.position.copy(target).addScaledVector(dir, distance);
  camera.near = Math.max(0.02, Math.min(minDepth * 0.5, distance * 0.02));
  camera.far = Math.max(200, maxDepth * 4, distance * 8);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return { target, distance };
}
