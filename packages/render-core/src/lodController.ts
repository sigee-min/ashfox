import * as THREE from 'three';
import type { LookQualityTier } from '../../../packages/library/sdk/spec/look';
import {
  computeBoundsWorldDistance,
  DEFAULT_LOD_SYMMETRIC_HYSTERESIS,
  resolveLodErrors,
  selectLodTierByProjectedError,
} from '../../../packages/library/sdk/three/core/lodTransition';
import {
  readAshfoxLodMeta,
  readLodDistances,
  visitTierRoots,
} from '../../../packages/library/sdk/three/adapters/v185';
import { isThreeInstancedMesh } from './threeGuards';

interface LodUpdateOptions {
  readonly renderer?: THREE.WebGLRenderer;
  readonly viewportHeightPx?: number;
  readonly quality?: LookQualityTier;
}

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
  bounds: THREE.Sphere | THREE.Box3;
  errors: readonly [number, number, number];
  resident: readonly [boolean, boolean, boolean];
  hysteresis: number;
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
  viewCamera: THREE.Camera | null;
  lastOptions: LodUpdateOptions;
  readonly lastCameraPos: THREE.Vector3;
  hasEvaluated: boolean;
  lastCameraKind: 'none' | 'pos' | 'persp' | 'ortho' | 'cam';
  readonly lastMatrixWorld: Float64Array;
  readonly lastProjection: Float64Array;
  lastNear: number;
  lastViewportHeightPx: number;
  lastQuality: LookQualityTier | undefined;
}

const HYSTERESIS = 0.35;
const TIER_LABELS = ['LOD0', 'LOD1', 'LOD2'] as const;
const CTRL_SPHERE_SCRATCH = new THREE.Sphere();
const CTRL_INV_SCRATCH = new THREE.Matrix4();
const CTRL_LOCAL_MAT_SCRATCH = new THREE.Matrix4();
const CTRL_BOX_SCRATCH = new THREE.Box3();
const CTRL_VIEWPORT_SCRATCH = new THREE.Vector2();

const computeLocalBounds = (parent: THREE.Object3D): THREE.Box3 => {
  parent.updateMatrixWorld(true);
  CTRL_INV_SCRATCH.copy(parent.matrixWorld).invert();
  const box = new THREE.Box3();
  parent.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    if (!mesh.geometry.boundingBox) return;
    CTRL_LOCAL_MAT_SCRATCH.multiplyMatrices(CTRL_INV_SCRATCH, mesh.matrixWorld);
    CTRL_BOX_SCRATCH.copy(mesh.geometry.boundingBox).applyMatrix4(CTRL_LOCAL_MAT_SCRATCH);
    box.union(CTRL_BOX_SCRATCH);
  });
  return box.isEmpty() ? new THREE.Box3(new THREE.Vector3(), new THREE.Vector3()) : box;
};

const tierIndexOf = (label: string | null): number =>
  label === 'LOD2' ? 2 : label === 'LOD1' ? 1 : 0;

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

const pickGroupTier = (
  set: LodGroupSet,
  camera: THREE.Camera,
  options: LodUpdateOptions,
): string => {
  const idx = selectLodTierByProjectedError(
    set.errors,
    camera,
    set.bounds,
    set.parent,
    tierIndexOf(set.active),
    {
      quality: options.quality,
      renderer: options.renderer,
      viewportHeightPx: options.viewportHeightPx,
      hysteresis: set.hysteresis,
      resident: set.resident,
    },
  );
  return TIER_LABELS[idx] ?? 'LOD0';
};

const collectLodGroupSets = (root: THREE.Object3D) => {
  const byParent = new Map<
    THREE.Object3D,
    {
      readonly parent: THREE.Object3D;
      readonly lodNode: THREE.LOD | null;
      readonly tiers: Map<string, THREE.Object3D[]>;
      readonly floraNodes: THREE.Object3D[];
    }
  >();
  visitTierRoots(root, (obj, tier) => {
    if (!obj.parent) return;
    const lodNode = obj.parent instanceof THREE.LOD ? obj.parent : null;
    const owner = lodNode?.parent ?? obj.parent;
    const entry = byParent.get(owner) ?? {
      parent: owner,
      lodNode,
      tiers: new Map(),
      floraNodes: [],
    };
    const label = `LOD${tier}`;
    const list = entry.tiers.get(label) ?? [];
    list.push(obj);
    entry.tiers.set(label, list);
    byParent.set(owner, entry);
  });
  root.updateMatrixWorld(true);
  const sets: LodGroupSet[] = [];
  const tierRoots = new Set<THREE.Object3D>();
  for (const [parent, entry] of byParent) {
    if (entry.tiers.size === 0) continue;
    if (entry.lodNode) entry.lodNode.autoUpdate = false;
    const tierStats = measureTierStats(entry.tiers, tierRoots);
    for (const child of parent.children) {
      if ((child.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole === 'flora_ground')
        entry.floraNodes.push(child);
    }
    const lod = readAshfoxLodMeta(parent) as
      (ReturnType<typeof readAshfoxLodMeta> & { readonly errors?: readonly number[] }) | undefined;
    const refDistances = readLodDistances(parent);
    const resolvedErrors = resolveLodErrors(lod?.errors, refDistances);
    const errors: readonly [number, number, number] = [
      0,
      resolvedErrors[1] ?? 0,
      resolvedErrors[2] ?? resolvedErrors[1] ?? 0,
    ];
    const bounds: THREE.Sphere | THREE.Box3 = Array.isArray(lod?.sphere)
      ? new THREE.Sphere(
          new THREE.Vector3(lod.sphere[0], lod.sphere[1], lod.sphere[2]),
          lod.sphere[3],
        )
      : computeLocalBounds(parent);
    const resident: readonly [boolean, boolean, boolean] = [
      entry.tiers.has('LOD0'),
      entry.tiers.has('LOD1'),
      entry.tiers.has('LOD2'),
    ];
    sets.push({
      parent,
      lodNode: entry.lodNode,
      tiers: entry.tiers,
      floraNodes: entry.floraNodes,
      tierStats,
      active: null,
      bounds,
      errors,
      resident,
      hysteresis: lod?.hysteresis ?? DEFAULT_LOD_SYMMETRIC_HYSTERESIS,
    });
  }
  return { sets, tierRoots };
};

const groupWorldDistance = (
  set: LodGroupSet,
  camera: THREE.Camera | null,
  fallbackPos: THREE.Vector3,
): number => {
  if (camera) return computeBoundsWorldDistance(set.bounds, set.parent, camera);
  const src =
    set.bounds instanceof THREE.Sphere
      ? CTRL_SPHERE_SCRATCH.copy(set.bounds).applyMatrix4(set.parent.matrixWorld)
      : CTRL_BOX_SCRATCH.copy(set.bounds).applyMatrix4(set.parent.matrixWorld);
  return Math.max(0, src.distanceToPoint(fallbackPos));
};

const isOrthographicCamera = (camera: THREE.Camera): camera is THREE.OrthographicCamera =>
  (camera as THREE.OrthographicCamera).isOrthographicCamera === true;

const isPerspectiveCamera = (camera: THREE.Camera): camera is THREE.PerspectiveCamera =>
  (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;

const sameCameraKind = (current: THREE.Camera, source: THREE.Camera): boolean =>
  isOrthographicCamera(current) === isOrthographicCamera(source) &&
  isPerspectiveCamera(current) === isPerspectiveCamera(source);

const captureCameraView = (current: THREE.Camera | null, source: THREE.Camera): THREE.Camera => {
  source.updateWorldMatrix(true, false);
  const view =
    current && sameCameraKind(current, source)
      ? current
      : isOrthographicCamera(source)
        ? new THREE.OrthographicCamera()
        : isPerspectiveCamera(source)
          ? new THREE.PerspectiveCamera()
          : new THREE.Camera();
  view.projectionMatrix.copy(source.projectionMatrix);
  view.projectionMatrixInverse.copy(source.projectionMatrixInverse);
  if (isPerspectiveCamera(source) && isPerspectiveCamera(view)) view.near = source.near;
  else if (isOrthographicCamera(source) && isOrthographicCamera(view)) view.near = source.near;
  source.matrixWorld.decompose(view.position, view.quaternion, view.scale);
  view.updateMatrixWorld(true);
  return view;
};

const cameraKindOf = (cameraOrPos: THREE.Camera | THREE.Vector3): LodData['lastCameraKind'] => {
  if (!(cameraOrPos as THREE.Camera).isCamera) return 'pos';
  const cam = cameraOrPos as THREE.Camera;
  if (isPerspectiveCamera(cam)) return 'persp';
  if (isOrthographicCamera(cam)) return 'ortho';
  return 'cam';
};

const readViewportHeightPx = (options: LodUpdateOptions): number => {
  const r = options.renderer;
  if (r && typeof r.getDrawingBufferSize === 'function') {
    r.getDrawingBufferSize(CTRL_VIEWPORT_SCRATCH);
    if (CTRL_VIEWPORT_SCRATCH.y > 0) return CTRL_VIEWPORT_SCRATCH.y;
  }
  return typeof options.viewportHeightPx === 'number' && Number.isFinite(options.viewportHeightPx)
    ? options.viewportHeightPx
    : 0;
};

const arrayEquals = (dst: Float64Array, src: ArrayLike<number>): boolean => {
  for (let i = 0; i < 16; i += 1) if (dst[i] !== src[i]) return false;
  return true;
};

const matchesLastView = (
  s: LodData,
  cameraOrPos: THREE.Camera | THREE.Vector3,
  options: LodUpdateOptions,
): boolean => {
  if (!s.hasEvaluated) return false;
  const kind = cameraKindOf(cameraOrPos);
  if (s.lastCameraKind !== kind) return false;
  if (s.lastQuality !== options.quality) return false;
  if (s.lastViewportHeightPx !== readViewportHeightPx(options)) return false;
  if (kind === 'pos') {
    const pos = cameraOrPos as THREE.Vector3;
    return (
      s.lastCameraPos.x === pos.x && s.lastCameraPos.y === pos.y && s.lastCameraPos.z === pos.z
    );
  }
  const cam = cameraOrPos as THREE.Camera;
  cam.updateWorldMatrix(true, false);
  const near = isPerspectiveCamera(cam) || isOrthographicCamera(cam) ? cam.near : 0;
  return (
    s.lastNear === near &&
    arrayEquals(s.lastMatrixWorld, cam.matrixWorld.elements) &&
    arrayEquals(s.lastProjection, cam.projectionMatrix.elements)
  );
};

const recordLastView = (
  s: LodData,
  cameraOrPos: THREE.Camera | THREE.Vector3,
  options: LodUpdateOptions,
): void => {
  const kind = cameraKindOf(cameraOrPos);
  s.hasEvaluated = true;
  s.lastCameraKind = kind;
  s.lastQuality = options.quality;
  s.lastViewportHeightPx = readViewportHeightPx(options);
  if (kind === 'pos') return;
  const cam = cameraOrPos as THREE.Camera;
  s.lastNear = isPerspectiveCamera(cam) || isOrthographicCamera(cam) ? cam.near : 0;
  s.lastMatrixWorld.set(cam.matrixWorld.elements);
  s.lastProjection.set(cam.projectionMatrix.elements);
};

const setCurrentCamera = (s: LodData, camera: THREE.Camera): void => {
  s.viewCamera = captureCameraView(s.viewCamera, camera);
  s.lastCameraPos.copy(s.viewCamera.position);
};

const setCurrentPosition = (s: LodData, pos: THREE.Vector3): void => {
  s.lastCameraPos.copy(pos);
  if (s.viewCamera) {
    s.viewCamera.position.copy(s.lastCameraPos);
    s.viewCamera.updateMatrixWorld(true);
  }
};

const updateGroups = (s: LodData, options: LodUpdateOptions, forced: string | null): boolean => {
  if (!s.groupSets) return false;
  let changed = false;
  let nearest = Infinity;
  for (const set of s.groupSets) {
    const worldDist = groupWorldDistance(set, s.viewCamera, s.lastCameraPos);
    for (const fn of set.floraNodes) {
      const cull = (fn.userData as { cullDistanceM?: unknown } | undefined)?.cullDistanceM;
      fn.visible = forced
        ? forced === 'LOD0'
        : worldDist <= (typeof cull === 'number' ? cull : 132);
    }
    const tier =
      forced && set.tiers.has(forced)
        ? forced
        : s.viewCamera
          ? pickGroupTier(set, s.viewCamera, options)
          : (set.active ?? TIER_LABELS.find((l) => set.tiers.has(l)) ?? 'LOD0');
    if (set.active !== tier) {
      showNodes(set.tiers, set.tierStats, s.stats, set.active, tier);
      set.active = tier;
      changed = true;
    }
    if (worldDist < nearest) {
      nearest = worldDist;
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

const resolveLodOptions = (
  prev: LodUpdateOptions,
  options?: LodUpdateOptions,
  defaultQuality?: LookQualityTier,
): LodUpdateOptions => {
  const quality = options?.quality ?? prev.quality ?? defaultQuality;
  const next = options ?? prev;
  const renderer =
    next.renderer ?? (next.viewportHeightPx === undefined ? prev.renderer : undefined);
  const viewportHeightPx =
    next.viewportHeightPx ?? (next.renderer === undefined ? prev.viewportHeightPx : undefined);
  return {
    ...(renderer !== undefined ? { renderer } : {}),
    ...(viewportHeightPx !== undefined ? { viewportHeightPx } : {}),
    ...(quality !== undefined ? { quality } : {}),
  };
};

const clearAttachmentState = (s: LodData): void => {
  s.groupSets = null;
  s.tiers = new Map();
  s.singleTierStats = new Map();
  s.availableLods = [];
  s.lodMode = 'auto';
  s.activeLod = null;
  s.viewCamera = null;
  s.lastOptions = {};
  s.lastCameraPos.set(0, 0, 0);
  s.stats = { triangles: 0, vertices: 0 };
  s.hasEvaluated = false;
  s.lastCameraKind = 'none';
  s.lastNear = 0;
  s.lastViewportHeightPx = 0;
  s.lastQuality = undefined;
};

const attachModel = (
  s: LodData,
  root: THREE.Object3D,
  bounds: THREE.Box3,
  camera?: THREE.Camera,
  options?: LodUpdateOptions,
): void => {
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
  if (camera) setCurrentCamera(s, camera);
  const worldMeta = (root?.userData as { worldMeta?: { quality?: LookQualityTier } } | undefined)
    ?.worldMeta;
  s.lastOptions = resolveLodOptions(s.lastOptions, options, worldMeta?.quality);
  if (worldMeta) {
    const collected = collectLodGroupSets(root);
    s.groupSets = collected.sets;
    s.stats = measureBaseGeometry(root, collected.tierRoots);
    if (!camera) s.lastCameraPos.copy(s.center).add(new THREE.Vector3(0, s.radius, 0));
    updateGroups(s, s.lastOptions, null);
    if (camera) recordLastView(s, camera, s.lastOptions);
    return;
  }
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
  s.hasEvaluated = false;
  if (!s.availableLods.length) {
    s.lodMode = 'auto';
    return readState(s);
  }
  if (s.groupSets) {
    updateGroups(s, s.lastOptions, s.lodMode === 'auto' ? null : s.lodMode);
  } else {
    applyTierVisibility(s, s.lodMode !== 'auto' ? s.lodMode : (s.availableLods[0] ?? null));
  }
  return readState(s);
};

const updateLod = (
  s: LodData,
  cameraOrPos: THREE.Camera | THREE.Vector3,
  options?: LodUpdateOptions,
): boolean => {
  const nextOptions = resolveLodOptions(s.lastOptions, options);
  if (matchesLastView(s, cameraOrPos, nextOptions)) return false;
  if ((cameraOrPos as THREE.Camera).isCamera) setCurrentCamera(s, cameraOrPos as THREE.Camera);
  else setCurrentPosition(s, cameraOrPos as THREE.Vector3);
  s.lastOptions = nextOptions;
  if (s.groupSets) {
    const changed = s.lodMode === 'auto' ? updateGroups(s, s.lastOptions, null) : false;
    recordLastView(s, cameraOrPos, nextOptions);
    return changed;
  }
  recordLastView(s, cameraOrPos, nextOptions);
  if (s.lodMode !== 'auto' || s.availableLods.length <= 1) return false;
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

/** Creates an incremental LOD visibility and geometry stats controller. */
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
    viewCamera: null,
    lastOptions: {},
    lastCameraPos: new THREE.Vector3(),
    hasEvaluated: false,
    lastCameraKind: 'none',
    lastMatrixWorld: new Float64Array(16),
    lastProjection: new Float64Array(16),
    lastNear: 0,
    lastViewportHeightPx: 0,
    lastQuality: undefined,
  };
  return {
    attachModel: (
      root: THREE.Object3D,
      bounds: THREE.Box3,
      camera?: THREE.Camera,
      options?: LodUpdateOptions,
    ) => attachModel(s, root, bounds, camera, options),
    setLod: (mode: string | null | undefined) => setLodMode(s, mode),
    update: (cameraOrPos: THREE.Camera | THREE.Vector3, options?: LodUpdateOptions) =>
      updateLod(s, cameraOrPos, options),
    getState: () => readState(s),
    reset: () => clearAttachmentState(s),
  };
};
