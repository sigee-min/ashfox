import * as THREE from 'three';
import {
  readAshfoxLodMeta,
  readLodDistances,
  visitTierRoots,
} from '../../../packages/library/sdk/three/adapters/v185';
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

interface LodGroupSet {
  readonly parent: THREE.Object3D;
  readonly lodNode: THREE.LOD | null;
  readonly tiers: Map<string, THREE.Object3D[]>;
  readonly floraNodes: THREE.Object3D[];
  tierStats: Map<string, MeshGeomStats>;
  active: string | null;
  sphere?: THREE.Sphere;
  box?: THREE.Box3;
  distances: readonly number[];
  hysteresis?: number;
}

interface LodData {
  tiers: Map<string, THREE.Object3D[]>;
  singleTierStats: Map<string, MeshGeomStats>;
  availableLods: string[];
  lodMode: string;
  activeLod: string | null;
  center: THREE.Vector3;
  radius: number;
  stats: MeshGeomStats;
  groupSets: LodGroupSet[] | null;
  readonly lastCameraPos: THREE.Vector3;
}

const HYSTERESIS = 0.35;
const GROUP_HYSTERESIS = 8;
const SCALE_SCRATCH = new THREE.Vector3();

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

const pickGroupTier = (set: LodGroupSet, distance: number): string => {
  const [d1 = 96, d2 = 192] = set.distances;
  const rawBand = set.hysteresis ?? GROUP_HYSTERESIS;
  const band = (d: number) => (rawBand > 0 && rawBand < 1 ? d * rawBand : rawBand);
  const h = (tier: string, d: number) => (set.active === tier ? -band(d) : band(d));
  if (set.tiers.has('LOD2') && distance >= d2 + h('LOD2', d2)) return 'LOD2';
  if (set.tiers.has('LOD1') && distance >= d1 + h('LOD1', d1)) return 'LOD1';
  return set.tiers.has('LOD0') ? 'LOD0' : [...set.tiers.keys()].sort()[0]!;
};

const collectLodGroupSets = (root: THREE.Object3D) => {
  const byParent = new Map<THREE.Object3D, LodGroupSet>();
  visitTierRoots(root, (obj, tier) => {
    if (!obj.parent) return;
    const lodNode = obj.parent instanceof THREE.LOD ? obj.parent : null;
    const owner = lodNode?.parent ?? obj.parent;
    const set = byParent.get(owner) ?? {
      parent: owner,
      lodNode,
      tiers: new Map(),
      floraNodes: [],
      tierStats: new Map(),
      active: null,
      distances: [],
    };
    const label = `LOD${tier}`;
    const list = set.tiers.get(label) ?? [];
    list.push(obj);
    set.tiers.set(label, list);
    byParent.set(owner, set);
  });
  root.updateMatrixWorld(true);
  const sets: LodGroupSet[] = [];
  const tierRoots = new Set<THREE.Object3D>();
  for (const [parent, set] of byParent) {
    if (set.tiers.size === 0) continue;
    if (set.lodNode) set.lodNode.autoUpdate = false;
    set.tierStats = measureTierStats(set.tiers, tierRoots);
    for (const child of parent.children) {
      if ((child.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole === 'flora_ground')
        set.floraNodes.push(child);
    }
    const lod = readAshfoxLodMeta(parent);
    set.distances = readLodDistances(parent).slice(1);
    if (Array.isArray(lod?.sphere)) {
      const [x, y, z, r] = lod.sphere;
      parent.getWorldScale(SCALE_SCRATCH);
      const scaleMax = Math.max(
        Math.abs(SCALE_SCRATCH.x),
        Math.abs(SCALE_SCRATCH.y),
        Math.abs(SCALE_SCRATCH.z),
        1,
      );
      set.sphere = new THREE.Sphere(parent.localToWorld(new THREE.Vector3(x, y, z)), r * scaleMax);
      set.hysteresis = lod.hysteresis ?? GROUP_HYSTERESIS;
    } else {
      set.box = new THREE.Box3().setFromObject(parent);
      if (lod?.hysteresis !== undefined) set.hysteresis = lod.hysteresis;
    }
    sets.push(set);
  }
  return { sets, tierRoots };
};

const updateGroups = (s: LodData, cameraPos: THREE.Vector3, forced: string | null): boolean => {
  if (!s.groupSets) return false;
  let changed = false;
  let nearest = Infinity;
  for (const set of s.groupSets) {
    const distance = set.sphere
      ? Math.max(0, set.sphere.distanceToPoint(cameraPos))
      : (set.box?.distanceToPoint(cameraPos) ?? 0);
    for (const fn of set.floraNodes) {
      const cull = (fn.userData as { cullDistanceM?: unknown } | undefined)?.cullDistanceM;
      fn.visible = forced ? forced === 'LOD0' : distance <= (typeof cull === 'number' ? cull : 132);
    }
    const tier = forced && set.tiers.has(forced) ? forced : pickGroupTier(set, distance);
    if (set.active !== tier) {
      showNodes(set.tiers, set.tierStats, s.stats, set.active, tier);
      set.active = tier;
      changed = true;
    }
    if (distance < nearest) {
      nearest = distance;
      s.activeLod = set.active;
    }
  }
  return changed;
};

const applyTierVisibility = (s: LodData, targetLabel: string | null): boolean => {
  if (!s.availableLods.length) {
    s.activeLod = null;
    return false;
  }
  const resolved = targetLabel && s.tiers.has(targetLabel) ? targetLabel : s.availableLods[0]!;
  const changed = s.activeLod !== resolved;
  showNodes(s.tiers, s.singleTierStats, s.stats, s.activeLod, resolved);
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

const attachModel = (s: LodData, root: THREE.Object3D, bounds: THREE.Box3): void => {
  s.tiers = new Map();
  visitTierRoots(root, (obj, tier) => {
    const label = `LOD${tier}`;
    const list = s.tiers.get(label) ?? [];
    list.push(obj);
    s.tiers.set(label, list);
  });
  s.availableLods = ['LOD0', 'LOD1', 'LOD2'].filter((label) => s.tiers.has(label));
  s.center = bounds.getCenter(new THREE.Vector3());
  s.radius = Math.max(0.25, bounds.getSize(new THREE.Vector3()).length() * 0.5);
  s.lodMode = 'auto';
  s.activeLod = null;
  if ((root?.userData as { worldMeta?: unknown } | undefined)?.worldMeta) {
    const collected = collectLodGroupSets(root);
    s.groupSets = collected.sets;
    s.stats = measureBaseGeometry(root, collected.tierRoots);
    updateGroups(s, s.center.clone().add(new THREE.Vector3(0, s.radius, 0)), null);
    return;
  }
  s.groupSets = null;
  const tierRoots = new Set<THREE.Object3D>();
  s.singleTierStats = measureTierStats(s.tiers, tierRoots);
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
  if (!s.availableLods.length) {
    s.lodMode = 'auto';
    return readState(s);
  }
  if (s.groupSets) updateGroups(s, s.lastCameraPos, s.lodMode === 'auto' ? null : s.lodMode);
  else applyTierVisibility(s, s.lodMode !== 'auto' ? s.lodMode : (s.availableLods[0] ?? null));
  return readState(s);
};

const updateLod = (s: LodData, cameraPos: THREE.Vector3): boolean => {
  s.lastCameraPos.copy(cameraPos);
  if (s.groupSets) return s.lodMode === 'auto' ? updateGroups(s, cameraPos, null) : false;
  if (s.lodMode !== 'auto' || s.availableLods.length <= 1) return false;
  const ratio = cameraPos.distanceTo(s.center) / Math.max(s.radius, 0.001);
  const next =
    s.tiers.has('LOD2') && ratio >= (s.activeLod === 'LOD2' ? 8.5 - HYSTERESIS : 8.5 + HYSTERESIS)
      ? 'LOD2'
      : s.tiers.has('LOD1') &&
          ratio >= (s.activeLod === 'LOD1' ? 4.2 - HYSTERESIS : 4.2 + HYSTERESIS)
        ? 'LOD1'
        : (s.availableLods[0] ?? null);
  return next && next !== s.activeLod ? applyTierVisibility(s, next) : false;
};

/** Creates an O(1) incremental LOD visibility and geometry stats controller. */
export const createLodController = () => {
  const s: LodData = {
    tiers: new Map(),
    singleTierStats: new Map(),
    availableLods: [],
    lodMode: 'auto',
    activeLod: null,
    center: new THREE.Vector3(),
    radius: 1,
    stats: { triangles: 0, vertices: 0 },
    groupSets: null,
    lastCameraPos: new THREE.Vector3(),
  };
  return {
    attachModel: (root: THREE.Object3D, bounds: THREE.Box3) => attachModel(s, root, bounds),
    setLod: (mode: string | null | undefined) => setLodMode(s, mode),
    update: (cameraPos: THREE.Vector3) => updateLod(s, cameraPos),
    getState: () => readState(s),
    reset(): void {
      s.groupSets = null;
      s.tiers = new Map();
      s.singleTierStats = new Map();
      s.availableLods = [];
      s.lodMode = 'auto';
      s.activeLod = null;
      s.stats = { triangles: 0, vertices: 0 };
    },
  };
};
