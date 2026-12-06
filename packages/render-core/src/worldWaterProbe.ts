import * as THREE from 'three';
import { ASHFOX_REFL_DETAIL_LAYER, WORLD_WATER_TUNING } from '@ashfox/engine-core/exports/worldSdk';

export interface WaterQuad {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly y: number;
}

export interface WaterMeshEntry {
  readonly mesh: THREE.Mesh;
  readonly bounds: THREE.Box3;
  readonly quads: readonly WaterQuad[];
}

export interface WaterInfo {
  readonly meshes: Set<THREE.Mesh>;
  rippleMap: THREE.Texture | null;
  hasDepth: boolean;
  exportedWater: Record<string, unknown> | undefined;
}

const isWaterMesh = (obj: THREE.Object3D): obj is THREE.Mesh => {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if (mesh.name.endsWith('_water') || /_water_\d+$/.test(mesh.name)) return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some((m) => m?.name === 'world_water' || m?.name === 'world_water_cascade');
};

const visitWaterMesh = (mesh: THREE.Mesh, info: WaterInfo): void => {
  info.meshes.add(mesh);
  if (mesh.geometry?.getAttribute('_water_depth')) info.hasDepth = true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  for (const m of mats) {
    const raw = (m?.userData as { ashfoxWater?: Record<string, unknown> } | undefined)?.ashfoxWater;
    if (!info.exportedWater && raw) info.exportedWater = raw;
    if (!info.rippleMap && (m as THREE.MeshStandardMaterial)?.normalMap) {
      info.rippleMap = (m as THREE.MeshStandardMaterial).normalMap;
    }
  }
};

export const collectWaterInfo = (root?: THREE.Object3D): WaterInfo => {
  const info: WaterInfo = {
    meshes: new Set<THREE.Mesh>(),
    rippleMap: null,
    hasDepth: false,
    exportedWater: undefined,
  };
  root?.traverse((obj) => {
    if (isWaterMesh(obj)) visitWaterMesh(obj, info);
  });
  return info;
};

const collectMeshWaterQuads = (mesh: THREE.Mesh, out: WaterQuad[]): void => {
  const pos = mesh.geometry?.getAttribute('position');
  if (!pos) return;
  mesh.updateWorldMatrix(true, false);
  const mw = mesh.matrixWorld;
  const idx = mesh.geometry.index;
  const tris = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  const [v0, v1, v2] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const [e1, e2, n] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  for (let t = 0; t < tris; t += 1) {
    v0.fromBufferAttribute(pos, idx ? idx.getX(t * 3) : t * 3).applyMatrix4(mw);
    v1.fromBufferAttribute(pos, idx ? idx.getX(t * 3 + 1) : t * 3 + 1).applyMatrix4(mw);
    v2.fromBufferAttribute(pos, idx ? idx.getX(t * 3 + 2) : t * 3 + 2).applyMatrix4(mw);
    e1.subVectors(v1, v0);
    e2.subVectors(v2, v0);
    n.crossVectors(e1, e2);
    const len = n.length();
    if (len < 1e-6 || Math.abs(n.y / len) < 0.75) continue;
    out.push({
      minX: Math.min(v0.x, v1.x, v2.x),
      maxX: Math.max(v0.x, v1.x, v2.x),
      minZ: Math.min(v0.z, v1.z, v2.z),
      maxZ: Math.max(v0.z, v1.z, v2.z),
      y: (v0.y + v1.y + v2.y) / 3,
    });
  }
};

export const collectWaterEntries = (
  meshes: Set<THREE.Mesh>,
): { readonly entries: readonly WaterMeshEntry[]; readonly quads: readonly WaterQuad[] } => {
  const entries: WaterMeshEntry[] = [];
  const allQuads: WaterQuad[] = [];
  for (const mesh of meshes) {
    const quads: WaterQuad[] = [];
    collectMeshWaterQuads(mesh, quads);
    const bounds = new THREE.Box3().setFromObject(mesh);
    entries.push({ mesh, bounds, quads });
    for (const q of quads) allQuads.push(q);
  }
  return { entries, quads: allQuads };
};

export const isObjectVisible = (obj: THREE.Object3D): boolean => {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (!cur.visible) return false;
  }
  return true;
};

const isScatterOrPropMesh = (
  mesh: THREE.Mesh,
  mats: readonly (THREE.Material | undefined)[],
): boolean =>
  /^(?:scatter|inst|village)_/i.test(mesh.name) || mats.some((m) => m?.name === 'world_scatter');

const meshGeometryRadius = (mesh: THREE.Mesh): number => {
  const geo = mesh.geometry;
  if (!geo) return Infinity;
  if (!geo.boundingSphere) geo.computeBoundingSphere();
  const baseRadius = geo.boundingSphere?.radius ?? Infinity;
  if ((mesh as THREE.InstancedMesh).isInstancedMesh) return baseRadius;
  const maxScale = Math.max(Math.abs(mesh.scale.x), Math.abs(mesh.scale.y), Math.abs(mesh.scale.z));
  return baseRadius * (maxScale || 1);
};

/** Assigns ground flora (`*_flora`, `world_flora_mask`) and micro scatter props (<1.25m) to Layer 1. */
export const assignWorldReflectionLayers = (root?: THREE.Object3D): void => {
  root?.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const isFlora =
      mesh.name.endsWith('_flora') || mats.some((m) => m?.name === 'world_flora_mask');
    const isMicroProp =
      isScatterOrPropMesh(mesh, mats) &&
      meshGeometryRadius(mesh) < WORLD_WATER_TUNING.reflMicroPropRadiusM;
    if (isFlora || isMicroProp) mesh.layers.set(ASHFOX_REFL_DETAIL_LAYER);
  });
};

const probeUnderwater = (
  quads: readonly WaterQuad[],
  camPos: THREE.Vector3,
  fallbackY: number,
): { readonly submerged: boolean; readonly uwY: number } => {
  let submerged = false;
  let uwY = fallbackY;
  for (const q of quads) {
    const inside =
      camPos.x >= q.minX && camPos.x <= q.maxX && camPos.z >= q.minZ && camPos.z <= q.maxZ;
    if (inside && camPos.y < q.y + 0.08 && (!submerged || q.y < uwY)) {
      submerged = true;
      uwY = q.y;
    }
  }
  return { submerged, uwY };
};

export const probeCameraWater = (
  quads: readonly WaterQuad[],
  camPos: THREE.Vector3,
  lookDir: THREE.Vector3,
  fallbackY: number,
  prevReflY?: number,
  submergedSource: readonly WaterQuad[] = quads,
): {
  readonly waterY: number;
  readonly submerged: boolean;
  readonly uwY: number;
  readonly hasBelow: boolean;
} => {
  const { submerged, uwY } = probeUnderwater(submergedSource, camPos, fallbackY);
  if (quads.length === 0) {
    return { waterY: submerged ? uwY : fallbackY, submerged, uwY, hasBelow: false };
  }
  const [px, pz] = [camPos.x + lookDir.x * 16, camPos.z + lookDir.z * 16];
  let bestScore = Infinity;
  let bestY = fallbackY;
  let hasBelow = false;
  for (const q of quads) {
    if (q.y >= camPos.y - 0.05) continue;
    hasBelow = true;
    const area = Math.max(0.25, (q.maxX - q.minX) * (q.maxZ - q.minZ));
    const dx = Math.max(q.minX - px, 0, px - q.maxX);
    const dz = Math.max(q.minZ - pz, 0, pz - q.maxZ);
    const score = (dx * dx + dz * dz + 1) / Math.sqrt(area);
    if (score < bestScore) {
      bestScore = score;
      bestY = q.y;
    }
  }
  if (hasBelow && prevReflY !== undefined && Math.abs(bestY - prevReflY) <= 0.15) bestY = prevReflY;
  return { waterY: submerged ? uwY : bestY, submerged, uwY, hasBelow };
};
