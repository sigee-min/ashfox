import * as THREE from 'three';
import type { AshfoxCrowdHandle } from './types';
import type { AshfoxWorldHandle } from './worldTypes';
import { SCATTER_WET_PROBE_Y } from '../../spec/wetness';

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
const wetByMatrix = new WeakMap<THREE.InstancedBufferAttribute, THREE.InstancedBufferAttribute>();

/** Ensures an `InstancedMesh` owns its per-instance `aAshfoxWetExposure` attribute before compile. */
export function ensureInstancedWetExposureAttr(
  mesh: THREE.InstancedMesh,
): THREE.InstancedBufferAttribute {
  const capacity = Math.max(1, mesh.instanceMatrix.count);
  let attr = wetByMatrix.get(mesh.instanceMatrix);
  if (!attr || attr.count !== capacity) {
    attr = new THREE.InstancedBufferAttribute(new Float32Array(capacity).fill(1), 1);
    attr.setUsage(THREE.DynamicDrawUsage);
    wetByMatrix.set(mesh.instanceMatrix, attr);
  }
  if (mesh.geometry.getAttribute('aAshfoxWetExposure') !== attr)
    mesh.geometry.setAttribute('aAshfoxWetExposure', attr);
  return attr;
}

/** Visits exported instance origins in the unmounted chunk's authored world coordinates. */
export function forEachStaticScatter(
  root: THREE.Object3D,
  visit: (mesh: THREE.InstancedMesh, probeAt: (index: number) => THREE.Vector3) => void,
): void {
  root.updateWorldMatrix(false, true);
  root.traverse((obj) => {
    const mesh = obj as THREE.InstancedMesh;
    if (!mesh.isInstancedMesh || mesh.userData.ashfoxRole !== 'scatter_solid') return;
    visit(mesh, (index) => {
      mesh.getMatrixAt(index, SCRATCH_MAT);
      SCRATCH_MAT.premultiply(mesh.matrixWorld);
      SCRATCH_POS.setFromMatrixPosition(SCRATCH_MAT);
      SCRATCH_POS.y += SCATTER_WET_PROBE_Y;
      return SCRATCH_POS;
    });
  });
}

/** Binds static scatter before mounting, preserving template geometry and the original GLB. */
export function bindStaticScatterWetExposure(
  root: THREE.Object3D,
  query: WorldWetExposureQuery,
): () => void {
  const owned: THREE.BufferGeometry[] = [];
  forEachStaticScatter(root, (mesh, probeAt) => {
    mesh.geometry = mesh.geometry.clone();
    owned.push(mesh.geometry);
    const attr = ensureInstancedWetExposureAttr(mesh);
    for (let i = 0; i < mesh.count; i++) {
      const { x, y, z } = probeAt(i);
      attr.setX(i, query(x, y, z));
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

function sampleWetInstances(inst: THREE.InstancedMesh, query: WorldWetExposureQuery): void {
  const attr = ensureInstancedWetExposureAttr(inst);
  const arr = attr.array as Float32Array;
  let changed = false;
  for (let i = 0; i < inst.count; i++) {
    inst.getMatrixAt(i, SCRATCH_MAT);
    SCRATCH_SCALE.setFromMatrixScale(SCRATCH_MAT);
    if (SCRATCH_SCALE.x <= 1e-4 && SCRATCH_SCALE.y <= 1e-4 && SCRATCH_SCALE.z <= 1e-4) continue;
    SCRATCH_POS.setFromMatrixPosition(SCRATCH_MAT).applyMatrix4(inst.matrixWorld);
    const next = query(SCRATCH_POS.x, SCRATCH_POS.y + 0.9, SCRATCH_POS.z);
    if (Math.abs(arr[i]! - next) > 1e-3) {
      arr[i] = next;
      changed = true;
    }
  }
  if (changed) attr.needsUpdate = true;
}

/** Updates per-instance roof occlusion on dynamic instanced entities (BAT NPCs, animals, vehicles). */
export function syncDynamicLifeWetExposure(
  root: THREE.Object3D,
  query: WorldWetExposureQuery,
): void {
  root.updateWorldMatrix(true, true);
  root.traverseVisible((obj) => {
    const inst = obj as THREE.InstancedMesh;
    if (!inst.isInstancedMesh || !inst.geometry) return;
    sampleWetInstances(inst, query);
  });
}

interface WetWorld {
  readonly root: THREE.Object3D;
  revision: number;
}

const wetWorlds = new WeakMap<WorldWetExposureQuery, WetWorld>();

// Roof boxes are immutable manifest data. Streaming changes the cave sidecars
// when a chunk joins or leaves the world. Moving the world moves both layers.
export function trackWetWorld(world: AshfoxWorldHandle): () => void {
  const { root, queryWetExposureAt } = world;
  const state = { root, revision: 0 };
  wetWorlds.set(queryWetExposureAt, state);
  const invalidate = () => state.revision++;
  root.addEventListener('childadded', invalidate);
  root.addEventListener('childremoved', invalidate);
  return () => {
    root.removeEventListener('childadded', invalidate);
    root.removeEventListener('childremoved', invalidate);
    wetWorlds.delete(queryWetExposureAt);
  };
}

interface WetCrowdSource {
  readonly parts: THREE.InstancedMesh[];
  readonly transform: THREE.Matrix4;
  count: number;
  revision: number;
}

interface WetCrowd {
  readonly sources: WetCrowdSource[];
  readonly worldTransform: THREE.Matrix4;
  world: WetWorld | undefined;
  roofRevision: number;
  revision: number;
}

const wetCrowds = new WeakMap<THREE.Object3D, WetCrowd>();

const sampledVersions = new WeakMap<THREE.InstancedBufferAttribute, number>();

// A world tick can sample setter writes before the runtime uploads them.
// Carry that sample forward only if no direct mesh update intervened.
export function commitCrowdMatrix(matrix: THREE.InstancedBufferAttribute): void {
  const sampled = sampledVersions.get(matrix) === matrix.version;
  matrix.needsUpdate = true;
  if (sampled) sampledVersions.set(matrix, matrix.version);
}

// Runtime setter revisions include uncommitted writes during a world-only tick.
export function trackWetCrowd(crowd: AshfoxCrowdHandle) {
  const sources = new Map<THREE.InstancedBufferAttribute, WetCrowdSource>();
  for (const mesh of crowd.meshes) {
    let source = sources.get(mesh.instanceMatrix);
    if (!source) {
      source = { parts: [], transform: new THREE.Matrix4(), count: -1, revision: -1 };
      sources.set(mesh.instanceMatrix, source);
    }
    source.parts.push(mesh);
  }
  const state: WetCrowd = {
    sources: [...sources.values()],
    worldTransform: new THREE.Matrix4(),
    world: undefined,
    roofRevision: -1,
    revision: 0,
  };
  wetCrowds.set(crowd.root, state);
  return {
    invalidate: () => state.revision++,
    dispose: () => {
      wetCrowds.delete(crowd.root);
      state.sources.length = 0;
      state.world = undefined;
    },
  };
}

function syncWetCrowd(crowd: WetCrowd, query: WorldWetExposureQuery): void {
  const world = wetWorlds.get(query);
  world?.root.updateWorldMatrix(true, false);
  // Host-provided queries have no revision contract and must be resampled.
  if (
    !world ||
    crowd.world !== world ||
    crowd.roofRevision !== world.revision ||
    !crowd.worldTransform.equals(world.root.matrixWorld)
  ) {
    crowd.revision++;
    crowd.world = world;
    if (world) {
      crowd.worldTransform.copy(world.root.matrixWorld);
      crowd.roofRevision = world.revision;
    }
  }
  for (const source of crowd.sources) {
    const part = source.parts.find((mesh) => mesh.visible);
    if (!part) continue;
    part.updateWorldMatrix(false, false);
    if (
      source.count === part.count &&
      source.revision === crowd.revision &&
      sampledVersions.get(part.instanceMatrix) === part.instanceMatrix.version &&
      source.transform.equals(part.matrixWorld)
    )
      continue;
    sampleWetInstances(part, query);
    sampledVersions.set(part.instanceMatrix, part.instanceMatrix.version);
    source.transform.copy(part.matrixWorld);
    source.count = part.count;
    source.revision = crowd.revision;
  }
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
  const crowd = wetCrowds.get(root);
  if (crowd) {
    for (let node: THREE.Object3D | null = root; node; node = node.parent) {
      if (!node.visible) return getEntityWetExposureRef(root).value;
    }
  }
  root.getWorldPosition(SCRATCH_POS);
  const exp = query(SCRATCH_POS.x, SCRATCH_POS.y + 0.9, SCRATCH_POS.z);
  const clamped = Math.min(1, Math.max(0, Number.isFinite(exp) ? exp : 1));
  if (crowd) {
    getEntityWetExposureRef(root).value = clamped;
    syncWetCrowd(crowd, query);
    return clamped;
  }
  const ref = ENTITY_EXPOSURE_REFS.get(root) ?? prepareDynamicEntityWetExposure(root);
  ref.value = clamped;
  root.updateWorldMatrix(true, true);
  root.traverseVisible((obj) => {
    const inst = obj as THREE.InstancedMesh;
    if (inst.isInstancedMesh && inst.geometry) sampleWetInstances(inst, query);
  });
  return clamped;
}
