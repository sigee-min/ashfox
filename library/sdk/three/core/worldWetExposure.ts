import * as THREE from 'three';
import type {
  AshfoxWorldBoxCollider,
  AshfoxWorldChunkHandle,
  AshfoxWorldManifest,
} from './worldTypes';

/** Samples sky-exposure in `[0, 1]` at world position `(x, y, z)` (`0` sheltered, `1` open sky). */
export type WorldWetExposureQuery = (x: number, y: number, z: number) => number;

interface ShelterBoundsCache {
  readonly shelters: readonly AshfoxWorldBoxCollider[];
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

const SHELTER_CACHE = new WeakMap<readonly AshfoxWorldBoxCollider[], ShelterBoundsCache>();
const SCRATCH_MAT = new THREE.Matrix4();
const SCRATCH_POS = new THREE.Vector3();
const SCRATCH_SCALE = new THREE.Vector3();
const SCRATCH_QUAT = new THREE.Quaternion();
const OVERHANG_EAVE_M = 0.5;
const OVERHANG_EAVE_EXPOSURE = 0.28;

function getShelterCache(colliders: readonly AshfoxWorldBoxCollider[]): ShelterBoundsCache {
  let cached = SHELTER_CACHE.get(colliders);
  if (cached) return cached;
  const shelters: AshfoxWorldBoxCollider[] = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < colliders.length; i += 1) {
    const c = colliders[i]!;
    if (c.kind !== 'structure' && c.kind !== 'overhang' && c.kind !== 'bridge') continue;
    shelters.push(c);
    if (c.min[0] < minX) minX = c.min[0];
    if (c.max[0] > maxX) maxX = c.max[0];
    if (c.min[2] < minZ) minZ = c.min[2];
    if (c.max[2] > maxZ) maxZ = c.max[2];
  }
  cached = { shelters, minX, maxX, minZ, maxZ };
  SHELTER_CACHE.set(colliders, cached);
  return cached;
}

function isInsideSubterraneanSpan(
  chunk: AshfoxWorldChunkHandle,
  manifest: Pick<AshfoxWorldManifest, 'size' | 'chunkSize'>,
  x: number,
  y: number,
  z: number,
): boolean {
  const sub = chunk.subData;
  if (!sub || sub.subRes <= 0) return false;
  const halfSz = manifest.size * 0.5;
  const ox = -halfSz + chunk.cx * manifest.chunkSize;
  const oz = -halfSz + chunk.cz * manifest.chunkSize;
  const lx = Math.max(
    0,
    Math.min(sub.subRes - 1, Math.floor(((x - ox) / manifest.chunkSize) * sub.subRes)),
  );
  const lz = Math.max(
    0,
    Math.min(sub.subRes - 1, Math.floor(((z - oz) / manifest.chunkSize) * sub.subRes)),
  );
  const spans = sub.byCell.get(lz * sub.subRes + lx);
  if (!spans) return false;
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i]!;
    if (y >= s.floorY - 0.8 && y <= s.ceilingY + 0.35) return true;
  }
  return false;
}

/**
 * Compact O(1) dynamic-entity roof-occlusion query reading chunk `boxColliders` and `subData`.
 * Returns `0` inside roofed buildings, bridges, overhangs, or subterranean caves, a smooth eave
 * transition at overhang edges, and `1` under open sky.
 */
export function queryChunkWetExposure(
  chunk: AshfoxWorldChunkHandle | undefined,
  manifest: Pick<AshfoxWorldManifest, 'size' | 'chunkSize'>,
  x: number,
  y: number,
  z: number,
): number {
  if (!chunk) return 1;
  if (isInsideSubterraneanSpan(chunk, manifest, x, y, z)) return 0;
  const colliders = chunk.boxColliders;
  if (!colliders.length) return 1;
  const cache = getShelterCache(colliders);
  if (
    cache.shelters.length === 0 ||
    x < cache.minX ||
    x > cache.maxX ||
    z < cache.minZ ||
    z > cache.maxZ
  ) {
    return 1;
  }
  let exposure = 1;
  for (let i = 0; i < cache.shelters.length; i += 1) {
    const b = cache.shelters[i]!;
    if (x < b.min[0] || x > b.max[0] || z < b.min[2] || z > b.max[2]) continue;
    if (b.kind === 'structure') {
      if (y >= b.min[1] - 0.5 && y <= b.max[1] - 0.35) return 0;
      continue;
    }
    if (y <= b.max[1] - 0.15 && y >= b.min[1] - 24) {
      const edge = Math.min(x - b.min[0], b.max[0] - x, z - b.min[2], b.max[2] - z);
      if (edge >= OVERHANG_EAVE_M) return 0;
      const eave = OVERHANG_EAVE_EXPOSURE * (1 - edge / OVERHANG_EAVE_M);
      if (eave < exposure) exposure = eave;
    }
  }
  return exposure;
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

/** Pre-allocates `aAshfoxWetExposure` on every dynamic `InstancedMesh` so shaders never recompile. */
export function prepareDynamicLifeWetExposure(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const inst = obj as THREE.InstancedMesh;
    if (inst.isInstancedMesh && inst.geometry) {
      ensureInstancedWetExposureAttr(inst);
    }
  });
}

/** Updates per-instance roof occlusion on dynamic instanced entities (BAT NPCs, animals, vehicles). */
export function syncDynamicLifeWetExposure(
  root: THREE.Object3D,
  query: WorldWetExposureQuery,
): void {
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
      const next = query(SCRATCH_POS.x, SCRATCH_POS.y + 0.9, SCRATCH_POS.z);
      if (Math.abs(arr[i]! - next) > 1e-3) {
        arr[i] = next;
        changed = true;
      }
    }
    if (changed) attr.needsUpdate = true;
  });
}

/** Writes a scalar sky-exposure onto all meshes of a non-instanced dynamic entity (actors, armor). */
export function applyDynamicWetExposure(root: THREE.Object3D, exposure: number): void {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(exposure) ? exposure : 1));
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const inst = obj as THREE.InstancedMesh;
    if (inst.isInstancedMesh) {
      const attr = ensureInstancedWetExposureAttr(inst);
      (attr.array as Float32Array).fill(clamped);
      attr.needsUpdate = true;
      return;
    }
    const pos = mesh.geometry.getAttribute('position');
    if (!pos) return;
    const existing = mesh.geometry.getAttribute('_sky_exposure');
    if (existing instanceof THREE.BufferAttribute && existing.count === pos.count) {
      (existing.array as Float32Array).fill(clamped);
      existing.needsUpdate = true;
      return;
    }
    const values = new Float32Array(pos.count);
    values.fill(clamped);
    mesh.geometry.setAttribute('_sky_exposure', new THREE.BufferAttribute(values, 1));
  });
}
