import * as THREE from 'three';
import { visitTierRoots } from '../../../packages/library/sdk/three/adapters/v185';
import { isThreeInstancedMesh } from './threeGuards';

interface MeshGeomStats {
  triangles: number;
  vertices: number;
}

const addMeshStats = (obj: THREE.Object3D, acc: MeshGeomStats): void => {
  const mesh = obj as THREE.Mesh;
  const pos = mesh.isMesh ? mesh.geometry?.attributes?.position : undefined;
  if (!pos) return;
  const count = isThreeInstancedMesh(mesh) ? mesh.count : 1;
  acc.vertices += pos.count * count;
  acc.triangles += Math.round(
    ((mesh.geometry.index ? mesh.geometry.index.count : pos.count) / 3) * count,
  );
};

const measureTierStats = (
  tiers: Map<string, THREE.Object3D[]>,
  tierRoots: Set<THREE.Object3D>,
): Map<string, MeshGeomStats> => {
  const map = new Map<string, MeshGeomStats>();
  for (const [label, nodes] of tiers) {
    const acc: MeshGeomStats = { triangles: 0, vertices: 0 };
    for (const node of nodes) {
      node.traverse((obj) => addMeshStats(obj, acc));
      tierRoots.add(node);
    }
    map.set(label, acc);
  }
  return map;
};

const measureBaseGeometry = (
  root: THREE.Object3D,
  excluded: ReadonlySet<THREE.Object3D>,
): MeshGeomStats => {
  const acc: MeshGeomStats = { triangles: 0, vertices: 0 };
  const stack: THREE.Object3D[] = [root];
  while (stack.length > 0) {
    const obj = stack.pop();
    if (!obj || !obj.visible || excluded.has(obj)) continue;
    addMeshStats(obj, acc);
    for (const child of obj.children) stack.push(child);
  }
  return acc;
};

interface LodState {
  readonly lodMode: string;
  readonly activeLod: string | null;
  readonly availableLods: readonly string[];
  readonly triangles: number;
  readonly vertices: number;
}

interface LodData {
  tiers: Map<string, THREE.Object3D[]>;
  tierStats: Map<string, MeshGeomStats>;
  availableLods: string[];
  lodMode: string;
  activeLod: string | null;
  center: THREE.Vector3;
  radius: number;
  stats: MeshGeomStats;
  readonly lastCameraPos: THREE.Vector3;
  hasEvaluated: boolean;
}

const HYSTERESIS = 0.35;
const TIER_LABELS = ['LOD0', 'LOD1', 'LOD2'] as const;
const CAM_POS_SCRATCH = new THREE.Vector3();

const addStats = (stats: MeshGeomStats, delta: MeshGeomStats | undefined, sign: 1 | -1): void => {
  if (!delta) return;
  stats.triangles += delta.triangles * sign;
  stats.vertices += delta.vertices * sign;
};

const showNodes = (
  tiers: Map<string, THREE.Object3D[]>,
  tierStats: Map<string, MeshGeomStats>,
  stats: MeshGeomStats,
  prev: string | null,
  next: string,
): void => {
  if (prev) addStats(stats, tierStats.get(prev), -1);
  for (const [label, nodes] of tiers) for (const node of nodes) node.visible = label === next;
  addStats(stats, tierStats.get(next), 1);
};

const applyTierVisibility = (s: LodData, targetLabel: string | null): boolean => {
  if (!s.availableLods.length) {
    s.activeLod = null;
    return false;
  }
  const resolved = targetLabel && s.tiers.has(targetLabel) ? targetLabel : s.availableLods[0]!;
  const changed = s.activeLod !== resolved;
  showNodes(s.tiers, s.tierStats, s.stats, s.activeLod, resolved);
  s.activeLod = resolved;
  return changed;
};

const readState = (s: LodData): LodState => ({
  lodMode: s.lodMode,
  activeLod: s.activeLod,
  availableLods: [...s.availableLods],
  triangles: s.stats.triangles,
  vertices: s.stats.vertices,
});

const clearAttachmentState = (s: LodData): void => {
  s.tiers = new Map();
  s.tierStats = new Map();
  s.availableLods = [];
  s.lodMode = 'auto';
  s.activeLod = null;
  s.lastCameraPos.set(0, 0, 0);
  s.stats = { triangles: 0, vertices: 0 };
  s.hasEvaluated = false;
};

const attachModel = (s: LodData, root: THREE.Object3D, bounds: THREE.Box3): void => {
  clearAttachmentState(s);
  visitTierRoots(root, (obj, tier) => {
    const label = `LOD${tier}`;
    const list = s.tiers.get(label) ?? [];
    list.push(obj);
    s.tiers.set(label, list);
  });
  s.availableLods = TIER_LABELS.filter((label) => s.tiers.has(label));
  s.center = bounds.getCenter(new THREE.Vector3());
  s.radius = Math.max(0.25, bounds.getSize(new THREE.Vector3()).length() * 0.5);
  const tierRoots = new Set<THREE.Object3D>();
  s.tierStats = measureTierStats(s.tiers, tierRoots);
  s.stats = measureBaseGeometry(root, tierRoots);
  applyTierVisibility(s, s.availableLods[0] ?? null);
};

const setLodMode = (s: LodData, mode: string | null | undefined): LodState => {
  const upper = mode == null ? 'AUTO' : String(mode).toUpperCase();
  s.lodMode =
    upper === 'LOD0' || upper === '0'
      ? 'LOD0'
      : upper === 'LOD1' || upper === '1'
        ? 'LOD1'
        : upper === 'LOD2' || upper === '2'
          ? 'LOD2'
          : 'auto';
  s.hasEvaluated = false;
  if (!s.availableLods.length) {
    s.lodMode = 'auto';
    return readState(s);
  }
  applyTierVisibility(s, s.lodMode !== 'auto' ? s.lodMode : (s.availableLods[0] ?? null));
  return readState(s);
};

const updateLod = (s: LodData, cameraOrPos: THREE.Camera | THREE.Vector3): boolean => {
  if (s.lodMode !== 'auto' || s.availableLods.length <= 1) return false;
  const pos = (cameraOrPos as THREE.Camera).isCamera
    ? ((cameraOrPos as THREE.Camera).updateWorldMatrix(true, false),
      (cameraOrPos as THREE.Camera).getWorldPosition(CAM_POS_SCRATCH))
    : (cameraOrPos as THREE.Vector3);
  if (s.hasEvaluated && s.lastCameraPos.equals(pos)) return false;
  s.lastCameraPos.copy(pos);
  s.hasEvaluated = true;
  const ratio = s.lastCameraPos.distanceTo(s.center) / Math.max(s.radius, 0.001);
  const next =
    s.tiers.has('LOD2') && ratio >= (s.activeLod === 'LOD2' ? 8.5 - HYSTERESIS : 8.5 + HYSTERESIS)
      ? 'LOD2'
      : s.tiers.has('LOD1') &&
          ratio >= (s.activeLod === 'LOD1' ? 4.2 - HYSTERESIS : 4.2 + HYSTERESIS)
        ? 'LOD1'
        : (s.availableLods[0] ?? null);
  return next && next !== s.activeLod ? applyTierVisibility(s, next) : false;
};

/** Creates an incremental LOD visibility and geometry stats controller for standalone assets. */
export const createLodController = () => {
  const s: LodData = {
    tiers: new Map(),
    tierStats: new Map(),
    availableLods: [],
    lodMode: 'auto',
    activeLod: null,
    center: new THREE.Vector3(),
    radius: 1,
    stats: { triangles: 0, vertices: 0 },
    lastCameraPos: new THREE.Vector3(),
    hasEvaluated: false,
  };
  return {
    attachModel: (root: THREE.Object3D, bounds: THREE.Box3) => attachModel(s, root, bounds),
    setLod: (mode: string | null | undefined) => setLodMode(s, mode),
    update: (cameraOrPos: THREE.Camera | THREE.Vector3) => updateLod(s, cameraOrPos),
    getState: () => readState(s),
    reset: () => clearAttachmentState(s),
  };
};
