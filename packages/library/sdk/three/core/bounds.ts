import * as THREE from 'three';

export interface SceneBoundsOptions {
  readonly excludeHorizon?: boolean;
}

const EXCLUDED_HORIZON_RE = /^(?:world_horizon|world_sky|ashfoxWorldSky|ashfoxWorldAtmosphere)/;
const ZERO_SCALE_EPS = 1e-4;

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
