import * as THREE from 'three';
import {
  readAshfoxLodMeta,
  readLodDistances,
  visitTierRoots,
} from '../../../packages/library/sdk/three/adapters/v185';
import { measureBaseGeometry, measureNodesGeometry, type MeshGeomStats } from './lodStats';

interface LodState {
  readonly lodMode: string;
  readonly activeLod: string | null;
  readonly availableLods: readonly string[];
  readonly triangles: number;
  readonly vertices: number;
}

interface LodController {
  attachModel(root: THREE.Object3D, bounds: THREE.Box3): void;
  setLod(mode: string | null | undefined): LodState;
  update(cameraPos: THREE.Vector3): boolean;
  getState(): LodState;
  reset(): void;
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

interface LodInternalState {
  worldRoot: THREE.Object3D | null;
  isWorld: boolean;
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

const collectLodGroups = (root: THREE.Object3D | undefined): Map<string, THREE.Object3D[]> => {
  const tiers = new Map<string, THREE.Object3D[]>();
  if (!root) return tiers;
  visitTierRoots(root, (obj, tier) => {
    const label = `LOD${tier}`;
    const list = tiers.get(label) ?? [];
    list.push(obj);
    tiers.set(label, list);
  });
  return tiers;
};

const configureGroupSet = (
  parent: THREE.Object3D,
  set: LodGroupSet,
  tierRoots: Set<THREE.Object3D>,
): void => {
  set.tierStats = new Map();
  for (const [label, nodes] of set.tiers) {
    set.tierStats.set(label, measureNodesGeometry(nodes));
    for (const node of nodes) tierRoots.add(node);
  }
  for (const child of parent.children) {
    const ud = child.userData as { ashfoxRole?: unknown } | undefined;
    if (ud?.ashfoxRole === 'flora_ground') {
      set.floraNodes.push(child);
    }
  }
  const lod = readAshfoxLodMeta(parent);
  set.distances = readLodDistances(parent).slice(1);
  const rawSphere = lod?.sphere;
  if (Array.isArray(rawSphere)) {
    const [x, y, z, r] = rawSphere;
    parent.getWorldScale(SCALE_SCRATCH);
    const scaleMax = Math.max(
      Math.abs(SCALE_SCRATCH.x),
      Math.abs(SCALE_SCRATCH.y),
      Math.abs(SCALE_SCRATCH.z),
      1,
    );
    set.sphere = new THREE.Sphere(parent.localToWorld(new THREE.Vector3(x, y, z)), r * scaleMax);
    set.hysteresis = lod?.hysteresis ?? GROUP_HYSTERESIS;
    return;
  }
  set.box = new THREE.Box3().setFromObject(parent);
  if (lod?.hysteresis !== undefined) set.hysteresis = lod.hysteresis;
};

const collectLodGroupSets = (
  root: THREE.Object3D,
): { readonly sets: LodGroupSet[]; readonly tierRoots: Set<THREE.Object3D> } => {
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
    configureGroupSet(parent, set, tierRoots);
    sets.push(set);
  }
  return { sets, tierRoots };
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

const normalizeMode = (mode: string | null | undefined): string => {
  if (mode === 'auto' || mode == null) return 'auto';
  const upper = String(mode).toUpperCase();
  if (upper === 'LOD0' || upper === '0') return 'LOD0';
  if (upper === 'LOD1' || upper === '1') return 'LOD1';
  if (upper === 'LOD2' || upper === '2') return 'LOD2';
  return 'auto';
};

const resolveSingleAutoTier = (s: LodInternalState, ratio: number): string | null => {
  if (s.availableLods.length <= 1) return s.availableLods[0] ?? null;
  if (
    s.tiers.has('LOD2') &&
    ratio >= (s.activeLod === 'LOD2' ? 8.5 - HYSTERESIS : 8.5 + HYSTERESIS)
  ) {
    return 'LOD2';
  }
  if (
    s.tiers.has('LOD1') &&
    ratio >= (s.activeLod === 'LOD1' ? 4.2 - HYSTERESIS : 4.2 + HYSTERESIS)
  ) {
    return 'LOD1';
  }
  return s.availableLods[0] ?? null;
};

const adjustStats = (
  stats: MeshGeomStats,
  delta: MeshGeomStats | undefined,
  sign: 1 | -1,
): void => {
  if (!delta) return;
  stats.triangles += delta.triangles * sign;
  stats.vertices += delta.vertices * sign;
};

const showGroupTier = (s: LodInternalState, set: LodGroupSet, tier: string): boolean => {
  if (set.active === tier) return false;
  if (set.active) adjustStats(s.stats, set.tierStats.get(set.active), -1);
  for (const [label, nodes] of set.tiers) {
    for (const node of nodes) node.visible = label === tier;
  }
  adjustStats(s.stats, set.tierStats.get(tier), 1);
  set.active = tier;
  return true;
};

const setDistance = (set: LodGroupSet, cameraPos: THREE.Vector3): number =>
  set.sphere
    ? Math.max(0, set.sphere.distanceToPoint(cameraPos))
    : (set.box?.distanceToPoint(cameraPos) ?? 0);

const updateGroupSetEntry = (
  s: LodInternalState,
  set: LodGroupSet,
  cameraPos: THREE.Vector3,
  forced: string | null,
): { readonly changed: boolean; readonly distance: number } => {
  const distance = setDistance(set, cameraPos);
  for (const fn of set.floraNodes) {
    const ud = fn.userData as { cullDistanceM?: unknown } | undefined;
    const cullM = typeof ud?.cullDistanceM === 'number' ? ud.cullDistanceM : 132;
    fn.visible = forced ? forced === 'LOD0' : distance <= cullM;
  }
  const tier = forced && set.tiers.has(forced) ? forced : pickGroupTier(set, distance);
  return { changed: showGroupTier(s, set, tier), distance };
};

const updateGroups = (
  s: LodInternalState,
  cameraPos: THREE.Vector3,
  forced: string | null,
): boolean => {
  if (!s.groupSets) return false;
  let changed = false;
  let nearest = Infinity;
  for (const set of s.groupSets) {
    const res = updateGroupSetEntry(s, set, cameraPos, forced);
    if (res.changed) changed = true;
    if (res.distance < nearest) {
      nearest = res.distance;
      s.activeLod = set.active;
    }
  }
  return changed;
};

const applyTierVisibility = (s: LodInternalState, targetLabel: string | null): boolean => {
  if (!s.availableLods.length) {
    s.activeLod = null;
    return false;
  }
  const resolved = targetLabel && s.tiers.has(targetLabel) ? targetLabel : s.availableLods[0]!;
  const changed = s.activeLod !== resolved;
  if (s.activeLod) adjustStats(s.stats, s.singleTierStats.get(s.activeLod), -1);
  for (const [label, nodes] of s.tiers.entries()) {
    for (const node of nodes) node.visible = label === resolved;
  }
  adjustStats(s.stats, s.singleTierStats.get(resolved), 1);
  s.activeLod = resolved;
  return changed;
};

const attachSingleModel = (s: LodInternalState, root: THREE.Object3D): void => {
  s.groupSets = null;
  s.singleTierStats = new Map();
  const tierRoots = new Set<THREE.Object3D>();
  for (const [label, nodes] of s.tiers) {
    s.singleTierStats.set(label, measureNodesGeometry(nodes));
    for (const node of nodes) tierRoots.add(node);
  }
  s.stats = measureBaseGeometry(root, tierRoots);
  applyTierVisibility(s, s.availableLods[0] ?? null);
};

const readStateSnapshot = (s: LodInternalState): LodState => ({
  lodMode: s.lodMode,
  activeLod: s.activeLod,
  availableLods: [...s.availableLods],
  triangles: s.stats.triangles,
  vertices: s.stats.vertices,
});

const resetInternalState = (s: LodInternalState): void => {
  s.worldRoot = null;
  s.isWorld = false;
  s.groupSets = null;
  s.tiers = new Map();
  s.singleTierStats = new Map();
  s.availableLods = [];
  s.lodMode = 'auto';
  s.activeLod = null;
  s.stats = { triangles: 0, vertices: 0 };
};

const attachModelToState = (
  s: LodInternalState,
  root: THREE.Object3D,
  bounds: THREE.Box3,
): void => {
  s.worldRoot = root;
  s.tiers = collectLodGroups(root);
  s.availableLods = ['LOD0', 'LOD1', 'LOD2'].filter((label) => s.tiers.has(label));
  s.center = bounds.getCenter(new THREE.Vector3());
  s.radius = Math.max(0.25, bounds.getSize(new THREE.Vector3()).length() * 0.5);
  s.lodMode = 'auto';
  s.activeLod = null;
  const ud = root?.userData as { worldMeta?: unknown } | undefined;
  s.isWorld = Boolean(ud?.worldMeta);
  if (s.isWorld) {
    const collected = collectLodGroupSets(root);
    s.groupSets = collected.sets;
    s.stats = measureBaseGeometry(root, collected.tierRoots);
    const initialCam = s.center.clone().add(new THREE.Vector3(0, s.radius, 0));
    updateGroups(s, initialCam, null);
    return;
  }
  attachSingleModel(s, root);
};

const setLodModeOnState = (s: LodInternalState, mode: string | null | undefined): LodState => {
  s.lodMode = normalizeMode(mode);
  if (!s.availableLods.length) {
    s.lodMode = 'auto';
    return readStateSnapshot(s);
  }
  if (s.groupSets) updateGroups(s, s.lastCameraPos, s.lodMode === 'auto' ? null : s.lodMode);
  else applyTierVisibility(s, s.lodMode !== 'auto' ? s.lodMode : (s.availableLods[0] ?? null));
  return readStateSnapshot(s);
};

const updateLodOnState = (s: LodInternalState, cameraPos: THREE.Vector3): boolean => {
  s.lastCameraPos.copy(cameraPos);
  if (s.groupSets) return s.lodMode === 'auto' ? updateGroups(s, cameraPos, null) : false;
  if (s.lodMode !== 'auto' || s.availableLods.length <= 1) return false;
  const ratio = cameraPos.distanceTo(s.center) / Math.max(s.radius, 0.001);
  const next = resolveSingleAutoTier(s, ratio);
  return next && next !== s.activeLod ? applyTierVisibility(s, next) : false;
};

/** Creates an O(1) incremental LOD visibility and geometry stats controller. */
export const createLodController = (): LodController => {
  const s: LodInternalState = {
    worldRoot: null,
    isWorld: false,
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
    attachModel: (root, bounds) => attachModelToState(s, root, bounds),
    setLod: (mode) => setLodModeOnState(s, mode),
    update: (cameraPos) => updateLodOnState(s, cameraPos),
    getState: () => readStateSnapshot(s),
    reset: () => resetInternalState(s),
  };
};
