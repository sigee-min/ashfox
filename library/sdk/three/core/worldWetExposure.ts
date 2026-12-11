import * as THREE from 'three';
import type {
  AshfoxWorldBoxCollider,
  AshfoxWorldChunkHandle,
  AshfoxWorldManifest,
} from './worldTypes';

/** Samples sky-exposure in `[0, 1]` at world position `(x, y, z)` (`0` sheltered, `1` open sky). */
export type WorldWetExposureQuery = (x: number, y: number, z: number) => number;

/** Live scalar uniform reference owned by a non-instanced dynamic entity (actor, equipped armor). */
export interface AshfoxEntityWetExposureRef {
  value: number;
}

interface ShelterColumnGrid {
  readonly minX: number;
  readonly minZ: number;
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  readonly maxTopY: Float32Array;
}

const SHELTER_GRID_CACHE = new WeakMap<
  readonly AshfoxWorldBoxCollider[],
  ShelterColumnGrid | null
>();
const ENTITY_EXPOSURE_REFS = new WeakMap<THREE.Object3D, AshfoxEntityWetExposureRef>();
const SCRATCH_MAT = new THREE.Matrix4();
const SCRATCH_POS = new THREE.Vector3();
const SCRATCH_SCALE = new THREE.Vector3();
const SCRATCH_QUAT = new THREE.Quaternion();
const SHELTER_CELL_M = 0.5;
const SHELTER_MAX_GRID_DIM = 128;
const ROOF_HEADROOM_M = 0.35;
const OVERHANG_EAVE_M = 0.5;
const OVERHANG_EAVE_EXPOSURE = 0.28;

function buildShelterColumnGrid(
  colliders: readonly AshfoxWorldBoxCollider[],
): ShelterColumnGrid | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let count = 0;
  for (let i = 0; i < colliders.length; i += 1) {
    const c = colliders[i]!;
    if (c.kind !== 'structure' && c.kind !== 'overhang' && c.kind !== 'bridge') continue;
    count += 1;
    if (c.min[0] < minX) minX = c.min[0];
    if (c.max[0] > maxX) maxX = c.max[0];
    if (c.min[2] < minZ) minZ = c.min[2];
    if (c.max[2] > maxZ) maxZ = c.max[2];
  }
  if (count === 0) return null;
  const spanX = Math.max(SHELTER_CELL_M, maxX - minX);
  const spanZ = Math.max(SHELTER_CELL_M, maxZ - minZ);
  const cellSize = Math.max(
    SHELTER_CELL_M,
    Math.ceil((Math.max(spanX, spanZ) / SHELTER_MAX_GRID_DIM) * 2) * 0.5,
  );
  const originX = Math.floor(minX / cellSize) * cellSize;
  const originZ = Math.floor(minZ / cellSize) * cellSize;
  const cols = Math.max(1, Math.ceil((maxX - originX) / cellSize));
  const rows = Math.max(1, Math.ceil((maxZ - originZ) / cellSize));
  const maxTopY = new Float32Array(cols * rows);
  maxTopY.fill(-Infinity);
  for (let i = 0; i < colliders.length; i += 1) {
    const c = colliders[i]!;
    if (c.kind !== 'structure' && c.kind !== 'overhang' && c.kind !== 'bridge') continue;
    let gx0 = Math.max(0, Math.floor((c.min[0] - originX) / cellSize));
    let gx1 = Math.min(cols - 1, Math.floor((c.max[0] - 1e-4 - originX) / cellSize));
    let gz0 = Math.max(0, Math.floor((c.min[2] - originZ) / cellSize));
    let gz1 = Math.min(rows - 1, Math.floor((c.max[2] - 1e-4 - originZ) / cellSize));
    if (gx1 < gx0)
      gx0 = gx1 = Math.max(
        0,
        Math.min(cols - 1, Math.floor(((c.min[0] + c.max[0]) * 0.5 - originX) / cellSize)),
      );
    if (gz1 < gz0)
      gz0 = gz1 = Math.max(
        0,
        Math.min(rows - 1, Math.floor(((c.min[2] + c.max[2]) * 0.5 - originZ) / cellSize)),
      );
    const topY = c.max[1];
    for (let gz = gz0; gz <= gz1; gz += 1) {
      const rowOff = gz * cols;
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const idx = rowOff + gx;
        if (topY > maxTopY[idx]!) maxTopY[idx] = topY;
      }
    }
  }
  return { minX: originX, minZ: originZ, cellSize, cols, rows, maxTopY };
}

function getShelterColumnGrid(
  colliders: readonly AshfoxWorldBoxCollider[],
): ShelterColumnGrid | null {
  if (SHELTER_GRID_CACHE.has(colliders)) return SHELTER_GRID_CACHE.get(colliders) ?? null;
  const grid = buildShelterColumnGrid(colliders);
  SHELTER_GRID_CACHE.set(colliders, grid);
  return grid;
}

type ShelterGridAt = (x: number, z: number) => ShelterColumnGrid | null;

function isColumnOpenAtY(
  grid: ShelterColumnGrid,
  gx: number,
  gz: number,
  y: number,
  neighbor?: ShelterGridAt,
): boolean {
  if (gx >= 0 && gx < grid.cols && gz >= 0 && gz < grid.rows) {
    return grid.maxTopY[gz * grid.cols + gx]! < y + ROOF_HEADROOM_M;
  }
  const x = grid.minX + (gx + 0.5) * grid.cellSize;
  const z = grid.minZ + (gz + 0.5) * grid.cellSize;
  const adjacent = neighbor?.(x, z);
  if (!adjacent || adjacent === grid) return true;
  return isColumnOpenAtY(
    adjacent,
    Math.floor((x - adjacent.minX) / adjacent.cellSize),
    Math.floor((z - adjacent.minZ) / adjacent.cellSize),
    y,
  );
}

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
 * O(1) dynamic-entity overhead roof-occlusion query backed by a cached per-chunk column-roof
 * lookup grid built from chunk `boxColliders` (`structure`, `overhang`, `bridge`) plus `subData`.
 * Returns `0` beneath overhead roof slabs, bridges, overhangs, or subterranean caves, a smooth
 * eave transition within `0.5m` of an open-sky rim, and `1` on rooftops or under open sky.
 */
export function queryChunkWetExposure(
  chunk: AshfoxWorldChunkHandle | undefined,
  manifest: Pick<AshfoxWorldManifest, 'size' | 'chunkSize'>,
  x: number,
  y: number,
  z: number,
  neighbor?: ShelterGridAt,
): number {
  if (!chunk) return 1;
  if (isInsideSubterraneanSpan(chunk, manifest, x, y, z)) return 0;
  const colliders = chunk.boxColliders;
  if (!colliders.length) return 1;
  const grid = getShelterColumnGrid(colliders);
  if (!grid) return 1;
  const fx = (x - grid.minX) / grid.cellSize;
  const fz = (z - grid.minZ) / grid.cellSize;
  const gx = Math.floor(fx);
  const gz = Math.floor(fz);
  if (gx < 0 || gx >= grid.cols || gz < 0 || gz >= grid.rows) return 1;
  if (grid.maxTopY[gz * grid.cols + gx]! < y + ROOF_HEADROOM_M) return 1;
  const cellMinX = grid.minX + gx * grid.cellSize;
  const cellMinZ = grid.minZ + gz * grid.cellSize;
  let minOpenEdge = Infinity;
  if (isColumnOpenAtY(grid, gx - 1, gz, y, neighbor))
    minOpenEdge = Math.min(minOpenEdge, x - cellMinX);
  if (isColumnOpenAtY(grid, gx + 1, gz, y, neighbor))
    minOpenEdge = Math.min(minOpenEdge, cellMinX + grid.cellSize - x);
  if (isColumnOpenAtY(grid, gx, gz - 1, y, neighbor))
    minOpenEdge = Math.min(minOpenEdge, z - cellMinZ);
  if (isColumnOpenAtY(grid, gx, gz + 1, y, neighbor))
    minOpenEdge = Math.min(minOpenEdge, cellMinZ + grid.cellSize - z);
  if (minOpenEdge < OVERHANG_EAVE_M) {
    return OVERHANG_EAVE_EXPOSURE * (1 - Math.max(0, minOpenEdge) / OVERHANG_EAVE_M);
  }
  return 0;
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
  root.traverse((obj) => {
    const mesh = obj as THREE.InstancedMesh;
    if (!mesh.isInstancedMesh || mesh.userData.ashfoxRole !== 'scatter_solid') return;
    mesh.geometry = mesh.geometry.clone();
    owned.push(mesh.geometry);
    const attr = ensureInstancedWetExposureAttr(mesh);
    mesh.geometry.computeBoundingBox();
    const bounds = mesh.geometry.boundingBox!;
    const probe = new THREE.Vector3();
    const bottom = new THREE.Vector3();
    const top = new THREE.Vector3();
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, SCRATCH_MAT);
      SCRATCH_MAT.premultiply(mesh.matrixWorld);
      bounds.getCenter(probe);
      bottom.copy(probe).setY(bounds.min.y).applyMatrix4(SCRATCH_MAT);
      top.copy(probe).setY(bounds.max.y).applyMatrix4(SCRATCH_MAT);
      const height = Math.max(0, top.y - bottom.y);
      bottom.y += Math.min(0.5, Math.max(0.15, height * 0.5));
      attr.setX(i, query(bottom.x, bottom.y, bottom.z));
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
