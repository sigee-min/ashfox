import * as THREE from 'three';
import type { AshfoxWorldManifest } from './worldTypes';
import { getShelterColumnGrid, SCATTER_WET_PROBE_Y, type ShelterGridAt } from '../../spec/wetness';

/** Samples sky-exposure in `[0, 1]` at world position `(x, y, z)` (`0` sheltered, `1` open sky). */
export type WorldWetExposureQuery = (x: number, y: number, z: number) => number;

/** Live scalar uniform reference owned by a non-instanced dynamic entity (actor, equipped armor). */
export interface AshfoxEntityWetExposureRef {
  value: number;
}

const ENTITY_EXPOSURE_REFS = new WeakMap<THREE.Object3D, AshfoxEntityWetExposureRef>();
const SCRATCH_MAT = new THREE.Matrix4();
const SCRATCH_POS = new THREE.Vector3();
const SCRATCH_SCALE = new THREE.Vector3();
const SCRATCH_QUAT = new THREE.Quaternion();
/** Manifest-backed shelter columns include neighboring roof occupancy even while it is unloaded. */
export function createShelterGridLookup(
  manifest: Pick<AshfoxWorldManifest, 'size' | 'chunkSize' | 'chunks'>,
): ShelterGridAt {
  const chunks = new Map(manifest.chunks.map((c) => [`${c.cx}_${c.cz}`, c.boxColliders]));
  const half = manifest.size * 0.5;
  return (x, z) => {
    const colliders = chunks.get(
      `${Math.floor((x + half) / manifest.chunkSize)}_${Math.floor((z + half) / manifest.chunkSize)}`,
    );
    return colliders ? getShelterColumnGrid(colliders) : null;
  };
}

/** Ensures an `InstancedMesh` owns its per-instance `aAshfoxWetExposure` attribute before compile. */
export function ensureInstancedWetExposureAttr(
  mesh: THREE.InstancedMesh,
): THREE.InstancedBufferAttribute {
  const existing = mesh.geometry.getAttribute('aAshfoxWetExposure');
  if (existing instanceof THREE.InstancedBufferAttribute && existing.count === mesh.count) {
    return existing;
  }
  const values = new Float32Array(Math.max(1, mesh.count));
  values.fill(1);
  const attr = new THREE.InstancedBufferAttribute(values, 1);
  attr.setUsage(THREE.DynamicDrawUsage);
  mesh.geometry.setAttribute('aAshfoxWetExposure', attr);
  return attr;
}

/** Binds static scatter at stream-in, preserving template geometry and the original GLB. */
export function bindStaticScatterWetExposure(
  root: THREE.Object3D,
  query: WorldWetExposureQuery,
): () => void {
  const owned: THREE.BufferGeometry[] = [];
  root.updateWorldMatrix(true, true);
  const offset = new THREE.Vector3(0, SCATTER_WET_PROBE_Y, 0);
  if (root.parent) offset.applyMatrix3(new THREE.Matrix3().setFromMatrix4(root.parent.matrixWorld));
  root.traverse((obj) => {
    const mesh = obj as THREE.InstancedMesh;
    if (!mesh.isInstancedMesh || mesh.userData.ashfoxRole !== 'scatter_solid') return;
    mesh.geometry = mesh.geometry.clone();
    owned.push(mesh.geometry);
    const attr = ensureInstancedWetExposureAttr(mesh);
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, SCRATCH_MAT);
      SCRATCH_MAT.premultiply(mesh.matrixWorld);
      SCRATCH_POS.setFromMatrixPosition(SCRATCH_MAT).add(offset);
      attr.setX(i, query(SCRATCH_POS.x, SCRATCH_POS.y, SCRATCH_POS.z));
    }
    attr.needsUpdate = true;
  });
  return () => owned.forEach((geometry) => geometry.dispose());
}

/** Pre-allocates `aAshfoxWetExposure` on every dynamic `InstancedMesh` so shaders never recompile. */
export function prepareDynamicLifeWetExposure(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const inst = obj as THREE.InstancedMesh;
    if (inst.isInstancedMesh && inst.geometry) {
      ensureInstancedWetExposureAttr(inst);
    }
  });
}

/** Returns (creating if absent) the live scalar exposure uniform ref owned by a dynamic entity root. */
export function findEntityWetExposureOwner(node: THREE.Object3D): THREE.Object3D | undefined {
  for (let cur: THREE.Object3D | null = node; cur; cur = cur.parent) {
    if (ENTITY_EXPOSURE_REFS.has(cur)) return cur;
  }
  return undefined;
}

export function getEntityWetExposureRef(root: THREE.Object3D): AshfoxEntityWetExposureRef {
  let ref = ENTITY_EXPOSURE_REFS.get(root);
  if (!ref) {
    ref = { value: 1 };
    ENTITY_EXPOSURE_REFS.set(root, ref);
  }
  return ref;
}

/**
 * Tags all non-instanced meshes under a dynamic entity (actor, equipped armor/weapons) with its
 * isolated exposure uniform ref and prepares any instanced descendants, without mutating shared
 * template geometries or materials.
 */
export function prepareDynamicEntityWetExposure(root: THREE.Object3D): AshfoxEntityWetExposureRef {
  const ref = getEntityWetExposureRef(root);
  root.traverse((obj) => {
    const inst = obj as THREE.InstancedMesh;
    if (inst.isInstancedMesh && inst.geometry) {
      ensureInstancedWetExposureAttr(inst);
      return;
    }
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const ud = mesh.userData as {
      __ashfoxEntityWetExposureRef?: AshfoxEntityWetExposureRef;
    };
    if (!ud.__ashfoxEntityWetExposureRef) ud.__ashfoxEntityWetExposureRef = ref;
  });
  return ref;
}

/** Updates per-instance roof occlusion on dynamic instanced entities (BAT NPCs, animals, vehicles). */
export function syncDynamicLifeWetExposure(
  root: THREE.Object3D,
  query: WorldWetExposureQuery,
): void {
  root.updateWorldMatrix(true, true);
  root.traverse((obj) => {
    const inst = obj as THREE.InstancedMesh;
    if (!inst.isInstancedMesh || !inst.visible || !inst.geometry) return;
    const attr = ensureInstancedWetExposureAttr(inst);
    const arr = attr.array as Float32Array;
    let changed = false;
    for (let i = 0; i < inst.count; i += 1) {
      inst.getMatrixAt(i, SCRATCH_MAT);
      SCRATCH_MAT.decompose(SCRATCH_POS, SCRATCH_QUAT, SCRATCH_SCALE);
      if (SCRATCH_SCALE.x <= 1e-4 && SCRATCH_SCALE.y <= 1e-4 && SCRATCH_SCALE.z <= 1e-4) continue;
      SCRATCH_POS.applyMatrix4(inst.matrixWorld);
      const next = query(SCRATCH_POS.x, SCRATCH_POS.y + 0.9, SCRATCH_POS.z);
      if (Math.abs(arr[i]! - next) > 1e-3) {
        arr[i] = next;
        changed = true;
      }
    }
    if (changed) attr.needsUpdate = true;
  });
}

/**
 * Updates a non-instanced dynamic entity's (actor, equipped armor/weapons) isolated sky-exposure
 * uniform ref without mutating shared template geometries or triggering shader recompiles.
 */
export function applyDynamicWetExposure(root: THREE.Object3D, exposure: number): void {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(exposure) ? exposure : 1));
  const ref = prepareDynamicEntityWetExposure(root);
  ref.value = clamped;
  root.traverse((obj) => {
    const inst = obj as THREE.InstancedMesh;
    if (inst.isInstancedMesh && inst.geometry) {
      const attr = ensureInstancedWetExposureAttr(inst);
      (attr.array as Float32Array).fill(clamped);
      attr.needsUpdate = true;
      return;
    }
    const childRef = ENTITY_EXPOSURE_REFS.get(obj);
    if (childRef && childRef !== ref) childRef.value = clamped;
  });
}

/** Samples roof occlusion at a dynamic entity's world position and updates its exposure ref and descendants. */
export function syncDynamicEntityWetExposure(
  root: THREE.Object3D,
  query: WorldWetExposureQuery,
): number {
  root.updateWorldMatrix(true, false);
  root.getWorldPosition(SCRATCH_POS);
  const exp = query(SCRATCH_POS.x, SCRATCH_POS.y + 0.9, SCRATCH_POS.z);
  const clamped = Math.min(1, Math.max(0, Number.isFinite(exp) ? exp : 1));
  const ref = prepareDynamicEntityWetExposure(root);
  ref.value = clamped;
  root.traverse((obj) => {
    const inst = obj as THREE.InstancedMesh;
    if (inst.isInstancedMesh && inst.visible && inst.geometry) {
      syncDynamicLifeWetExposure(inst, query);
      return;
    }
  });
  return clamped;
}
