import * as THREE from 'three';

export interface LodState {
  readonly lodMode: string;
  readonly activeLod: string | null;
  readonly availableLods: readonly string[];
  readonly triangles: number;
  readonly vertices: number;
}

export interface LodController {
  attachModel(root: THREE.Object3D, bounds: THREE.Box3): void;
  setLod(mode: string | null | undefined): LodState;
  update(cameraPos: THREE.Vector3): boolean;
  getState(): LodState;
  reset(): void;
}

interface GeomStats {
  triangles: number;
  vertices: number;
}

interface LodGroupSet {
  readonly tiers: Map<string, THREE.Object3D[]>;
  tierStats: Map<string, GeomStats>;
  active: string | null;
  sphere?: THREE.Sphere;
  box?: THREE.Box3;
  distances: readonly number[];
  hysteresis?: number;
}

interface InteriorPropEntry {
  readonly obj: THREE.Object3D;
  readonly pos: THREE.Vector3;
  readonly cullDistSq?: number;
}

interface LodInternalState {
  tiers: Map<string, THREE.Object3D[]>;
  singleTierStats: Map<string, GeomStats>;
  availableLods: string[];
  lodMode: string;
  activeLod: string | null;
  center: THREE.Vector3;
  radius: number;
  stats: GeomStats;
  groupSets: LodGroupSet[] | null;
  interiorProps: InteriorPropEntry[] | null;
  readonly lastCameraPos: THREE.Vector3;
}

const LOD_NAME_RE = /(?:^|_)LOD([0-2])$/i;
const HYSTERESIS = 0.35;
const CHUNK_TIER_DISTANCES: readonly number[] = [64, 128];
const STRUCTURE_TIER_DISTANCES: readonly number[] = [42, 110];
const INTERIOR_PROP_CULL_SQ = 28 * 28;
const CHUNK_NAME_RE = /^c_-?\d+_-?\d+$/;
const GROUP_HYSTERESIS = 8;
const SCALE_SCRATCH = new THREE.Vector3();

const addMeshStats = (obj: THREE.Object3D, acc: GeomStats): void => {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh || !mesh.geometry) return;
  const pos = mesh.geometry.attributes?.position;
  if (!pos) return;
  const inst = mesh as THREE.InstancedMesh;
  const count = inst.isInstancedMesh ? inst.count : 1;
  acc.vertices += pos.count * count;
  acc.triangles += mesh.geometry.index
    ? Math.round((mesh.geometry.index.count / 3) * count)
    : Math.round((pos.count / 3) * count);
};

const measureNodesGeometry = (nodes: readonly THREE.Object3D[]): GeomStats => {
  const acc: GeomStats = { triangles: 0, vertices: 0 };
  for (const root of nodes) root.traverse((obj) => addMeshStats(obj, acc));
  return acc;
};

const measureBaseGeometry = (
  root: THREE.Object3D | undefined,
  excludedRoots: ReadonlySet<THREE.Object3D>,
): GeomStats => {
  const acc: GeomStats = { triangles: 0, vertices: 0 };
  if (!root) return acc;
  const stack: THREE.Object3D[] = [root];
  while (stack.length > 0) {
    const obj = stack.pop();
    if (!obj || !obj.visible || excludedRoots.has(obj)) continue;
    addMeshStats(obj, acc);
    for (const child of obj.children) stack.push(child);
  }
  return acc;
};

const collectLodGroups = (root: THREE.Object3D | undefined): Map<string, THREE.Object3D[]> => {
  const tiers = new Map<string, THREE.Object3D[]>();
  if (!root) return tiers;
  root.traverse((obj) => {
    const match = LOD_NAME_RE.exec(obj.name || '');
    if (!match) return;
    const label = `LOD${match[1]}`;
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
  const lod = (
    parent.userData as {
      ashfox?: {
        lod?: {
          boundingSphere?: readonly [number, number, number, number];
          distances?: readonly number[];
          hysteresis?: number;
        };
      };
    }
  )?.ashfox?.lod;
  const isChunk = CHUNK_NAME_RE.test(parent.name);
  const fallbackDists = isChunk ? CHUNK_TIER_DISTANCES : STRUCTURE_TIER_DISTANCES;
  set.distances =
    lod?.distances && lod.distances.length >= 3 ? lod.distances.slice(1) : fallbackDists;
  if (Array.isArray(lod?.boundingSphere)) {
    const [x, y, z, r] = lod.boundingSphere;
    parent.getWorldScale(SCALE_SCRATCH);
    const scaleMax = Math.max(
      Math.abs(SCALE_SCRATCH.x),
      Math.abs(SCALE_SCRATCH.y),
      Math.abs(SCALE_SCRATCH.z),
      1,
    );
    set.sphere = new THREE.Sphere(parent.localToWorld(new THREE.Vector3(x, y, z)), r * scaleMax);
    set.hysteresis = lod.hysteresis ?? GROUP_HYSTERESIS;
    return;
  }
  set.box = new THREE.Box3().setFromObject(parent);
  if (lod?.hysteresis !== undefined) set.hysteresis = lod.hysteresis;
};

const collectLodGroupSets = (
  root: THREE.Object3D,
): { readonly sets: LodGroupSet[]; readonly tierRoots: Set<THREE.Object3D> } => {
  const byParent = new Map<THREE.Object3D, LodGroupSet>();
  root.traverse((obj) => {
    const match = LOD_NAME_RE.exec(obj.name || '');
    if (!match || !obj.parent) return;
    const set = byParent.get(obj.parent) ?? {
      tiers: new Map(),
      tierStats: new Map(),
      active: null,
      distances: CHUNK_TIER_DISTANCES,
    };
    const label = `LOD${match[1]}`;
    const list = set.tiers.get(label) ?? [];
    list.push(obj);
    set.tiers.set(label, list);
    byParent.set(obj.parent, set);
  });
  root.updateMatrixWorld(true);
  const sets: LodGroupSet[] = [];
  const tierRoots = new Set<THREE.Object3D>();
  for (const [parent, set] of byParent) {
    if (set.tiers.size === 0) continue;
    configureGroupSet(parent, set, tierRoots);
    sets.push(set);
  }
  return { sets, tierRoots };
};

const pickGroupTier = (set: LodGroupSet, distance: number): string => {
  const [d1 = 96, d2 = 192] = set.distances;
  const band = set.hysteresis ?? GROUP_HYSTERESIS;
  const h = (tier: string) => (set.active === tier ? -band : band);
  if (set.tiers.has('LOD2') && distance >= d2 + h('LOD2')) return 'LOD2';
  if (set.tiers.has('LOD1') && distance >= d1 + h('LOD1')) return 'LOD1';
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

const adjustStats = (stats: GeomStats, delta: GeomStats | undefined, sign: 1 | -1): void => {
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

const updateGroups = (
  s: LodInternalState,
  cameraPos: THREE.Vector3,
  forced: string | null,
): boolean => {
  if (!s.groupSets) return false;
  let changed = false;
  let nearest = Infinity;
  for (const set of s.groupSets) {
    const distance = set.sphere
      ? Math.max(0, set.sphere.distanceToPoint(cameraPos))
      : (set.box?.distanceToPoint(cameraPos) ?? 0);
    const tier = forced && set.tiers.has(forced) ? forced : pickGroupTier(set, distance);
    if (showGroupTier(s, set, tier)) changed = true;
    if (distance < nearest) {
      nearest = distance;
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
  s.groupSets = null;
  s.interiorProps = null;
  s.tiers = new Map();
  s.singleTierStats = new Map();
  s.availableLods = [];
  s.lodMode = 'auto';
  s.activeLod = null;
  s.stats = { triangles: 0, vertices: 0 };
};

const updateInteriorPropCulling = (
  props: readonly InteriorPropEntry[] | null,
  cameraPos: THREE.Vector3,
): void => {
  if (!props || props.length === 0) return;
  for (const p of props) {
    p.obj.visible = p.pos.distanceToSquared(cameraPos) <= (p.cullDistSq ?? INTERIOR_PROP_CULL_SQ);
  }
};

const attachModelToState = (
  s: LodInternalState,
  root: THREE.Object3D,
  bounds: THREE.Box3,
): void => {
  s.tiers = collectLodGroups(root);
  s.availableLods = ['LOD0', 'LOD1', 'LOD2'].filter((label) => s.tiers.has(label));
  s.center = bounds.getCenter(new THREE.Vector3());
  s.radius = Math.max(0.25, bounds.getSize(new THREE.Vector3()).length() * 0.5);
  s.lodMode = 'auto';
  s.activeLod = null;
  const rawProps = (root?.userData as { __ashfoxInteriorProps?: InteriorPropEntry[] } | undefined)
    ?.__ashfoxInteriorProps;
  s.interiorProps = Array.isArray(rawProps) && rawProps.length > 0 ? rawProps : null;
  if ((root?.userData as { worldMeta?: unknown } | undefined)?.worldMeta) {
    const collected = collectLodGroupSets(root);
    s.groupSets = collected.sets;
    s.stats = measureBaseGeometry(root, collected.tierRoots);
    const initialCam = s.center.clone().add(new THREE.Vector3(0, s.radius, 0));
    updateGroups(s, initialCam, null);
    updateInteriorPropCulling(s.interiorProps, initialCam);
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
  updateInteriorPropCulling(s.interiorProps, cameraPos);
  if (s.groupSets) return s.lodMode === 'auto' ? updateGroups(s, cameraPos, null) : false;
  if (s.lodMode !== 'auto' || s.availableLods.length <= 1) return false;
  const ratio = cameraPos.distanceTo(s.center) / Math.max(s.radius, 0.001);
  const next = resolveSingleAutoTier(s, ratio);
  return next && next !== s.activeLod ? applyTierVisibility(s, next) : false;
};

/** Creates an O(1) incremental LOD visibility + geometry triangle/vertex controller. */
export const createLodController = (): LodController => {
  const s: LodInternalState = {
    tiers: new Map(),
    singleTierStats: new Map(),
    availableLods: [],
    lodMode: 'auto',
    activeLod: null,
    center: new THREE.Vector3(),
    radius: 1,
    stats: { triangles: 0, vertices: 0 },
    groupSets: null,
    interiorProps: null,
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
