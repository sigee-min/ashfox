import * as THREE from 'three';
import {
  applyWorldInitialLod0,
  resolveAshfoxLodTier,
  resolveRelUrl,
} from '../../../library/sdk/three/v185/helpers';
import {
  deduplicateWorldMaterials,
  initPartTextures,
} from '../../../library/sdk/three/v185/worldFlora';
import { bindWorldRootPom } from '../../../library/sdk/three/v185/worldWaterPom';

const INTERIOR_PROP_CULL_M = 24;
const STRUCTURE_SHELL_MESH_RE = /(?:_voxels|_lod1_voxels|_lod2|_lod2_horizon|_mesh)$/i;

export interface SettlementPlacement {
  readonly structure: string;
  readonly alias?: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg?: number;
}

interface SettlementLoadOptions {
  readonly signal?: AbortSignal;
  readonly structures?: Readonly<Record<string, string>>;
  readonly renderer?: THREE.WebGLRenderer;
  readonly loadGlb: (
    url: string,
    opts?: { readonly signal?: AbortSignal; readonly onProgress?: (p: number) => void },
  ) => Promise<{ readonly scene: THREE.Object3D }>;
}

interface InteriorPropRef {
  readonly obj: THREE.Object3D;
  readonly pos: THREE.Vector3;
  readonly cullDistSq: number;
}

interface StructureTemplateEntry {
  readonly scene: THREE.Object3D;
  readonly playable: unknown;
}

interface ShellMeshEntry {
  readonly mesh: THREE.Mesh;
  readonly tier: 0 | 1 | 2;
  readonly localMatrix: THREE.Matrix4;
}

const isInteriorPropsGroup = (obj: THREE.Object3D): boolean => {
  const ud = obj.userData as { ashfoxRole?: string } | undefined;
  return ud?.ashfoxRole === 'interior_props' || /_interior_props$/i.test(obj.name || '');
};

const markMeshNoShadow = (mesh: THREE.Mesh): void => {
  mesh.castShadow = false;
  (mesh.userData as { __ashfoxNoCastShadow?: boolean }).__ashfoxNoCastShadow = true;
};

const addInteriorGroup = (
  obj: THREE.Object3D,
  list: InteriorPropRef[],
  tagged: Set<THREE.Object3D>,
): void => {
  const grpUd = obj.userData as { cullDistanceM?: number; castShadowInWorld?: boolean };
  const noShadow = grpUd.castShadowInWorld !== true;
  const rawDist =
    typeof grpUd.cullDistanceM === 'number' ? grpUd.cullDistanceM : INTERIOR_PROP_CULL_M;
  const dist = rawDist > 0 ? Math.min(INTERIOR_PROP_CULL_M, rawDist) : INTERIOR_PROP_CULL_M;
  list.push({ obj, pos: obj.getWorldPosition(new THREE.Vector3()), cullDistSq: dist * dist });
  obj.traverse((sub) => {
    tagged.add(sub);
    const mesh = sub as THREE.Mesh;
    if (mesh.isMesh && noShadow) markMeshNoShadow(mesh);
  });
};

const registerStructureInteriorProps = (building: THREE.Object3D, root: THREE.Group): void => {
  building.updateMatrixWorld(true);
  const ud = root.userData as { __ashfoxInteriorProps?: InteriorPropRef[] };
  const list = (ud.__ashfoxInteriorProps ??= []);
  const tagged = new Set<THREE.Object3D>();
  building.traverse((obj) => {
    if (isInteriorPropsGroup(obj)) addInteriorGroup(obj, list, tagged);
  });
  building.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || tagged.has(mesh)) return;
    const isShell =
      STRUCTURE_SHELL_MESH_RE.test(mesh.name || '') ||
      (mesh.parent !== null && resolveAshfoxLodTier(mesh.parent) !== null);
    if (isShell) return;
    markMeshNoShadow(mesh);
    list.push({
      obj: mesh,
      pos: mesh.getWorldPosition(new THREE.Vector3()),
      cullDistSq: INTERIOR_PROP_CULL_M * INTERIOR_PROP_CULL_M,
    });
  });
};

const loadPlayableMeta = async (glbUrl: string, signal?: AbortSignal): Promise<unknown> => {
  const rawOrigin = typeof window !== 'undefined' ? window.location.href : '';
  const origin = /^https?:/i.test(rawOrigin) ? rawOrigin : 'http://127.0.0.1/';
  const u = new URL(glbUrl, origin);
  if (!u.pathname.endsWith('.glb')) return null;
  u.pathname = `${u.pathname.slice(0, -'.glb'.length)}.structure.json`;
  const res = await fetch(u.href, { signal });
  return res.ok ? res.json() : null;
};

const resolveAncestorTier = (obj: THREE.Object3D, stopAt: THREE.Object3D): 0 | 1 | 2 => {
  for (let cur: THREE.Object3D | null = obj; cur && cur !== stopAt; cur = cur.parent) {
    const tier = resolveAshfoxLodTier(cur);
    if (tier !== null) return tier;
  }
  return 0;
};

const hasInteriorAncestor = (obj: THREE.Object3D, stopAt: THREE.Object3D): boolean => {
  for (let cur: THREE.Object3D | null = obj; cur && cur !== stopAt; cur = cur.parent) {
    if (isInteriorPropsGroup(cur)) return true;
  }
  return false;
};

const isBatchableShellMesh = (mesh: THREE.Mesh, stopAt: THREE.Object3D): boolean => {
  if (!mesh.isMesh || !mesh.geometry) return false;
  if ((mesh as THREE.InstancedMesh).isInstancedMesh) return false;
  if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) return false;
  return !hasInteriorAncestor(mesh, stopAt);
};

const collectShellMeshes = (tplRoot: THREE.Object3D): ShellMeshEntry[] => {
  tplRoot.updateMatrixWorld(true);
  const out: ShellMeshEntry[] = [];
  tplRoot.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!isBatchableShellMesh(mesh, tplRoot)) return;
    out.push({
      mesh,
      tier: resolveAncestorTier(mesh, tplRoot),
      localMatrix: mesh.matrixWorld.clone(),
    });
  });
  return out;
};

const buildPlacementMatrix = (p: SettlementPlacement, out: THREE.Matrix4): THREE.Matrix4 => {
  const quat = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    THREE.MathUtils.degToRad(p.facingDeg ?? 0),
  );
  const pos = new THREE.Vector3(p.position[0], p.position[1], p.position[2]);
  return out.compose(pos, quat, new THREE.Vector3(1, 1, 1));
};

const buildInstancedShellGroup = (
  structureId: string,
  tplRoot: THREE.Object3D,
  placements: readonly SettlementPlacement[],
): THREE.Group | null => {
  const shells = collectShellMeshes(tplRoot);
  if (shells.length === 0) return null;
  const host = new THREE.Group();
  host.name = `inst_${structureId}`;
  host.userData.ashfox = { lod: { distances: [0, 42, 110] } };
  const tierGroups = new Map<0 | 1 | 2, THREE.Group>();
  const placementMats = placements.map((p) => buildPlacementMatrix(p, new THREE.Matrix4()));
  const finalMat = new THREE.Matrix4();
  const primCounts = new Map<number, number>();
  for (const shell of shells) {
    const primIdx = primCounts.get(shell.tier) ?? 0;
    primCounts.set(shell.tier, primIdx + 1);
    const inst = new THREE.InstancedMesh(
      shell.mesh.geometry,
      shell.mesh.material,
      placements.length,
    );
    inst.name = `inst_${structureId}_LOD${shell.tier}_${primIdx}`;
    inst.castShadow = shell.tier < 2 && shell.mesh.castShadow !== false;
    inst.receiveShadow = shell.mesh.receiveShadow !== false;
    inst.userData = {
      ...shell.mesh.userData,
      ashfoxRole: shell.tier < 2 ? 'structure_shell' : 'horizon',
    };
    for (let i = 0; i < placementMats.length; i += 1) {
      finalMat.multiplyMatrices(placementMats[i]!, shell.localMatrix);
      inst.setMatrixAt(i, finalMat);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingBox();
    inst.computeBoundingSphere();
    let tg = tierGroups.get(shell.tier);
    if (!tg) {
      tg = new THREE.Group();
      tg.name = `inst_${structureId}_LOD${shell.tier}`;
      tg.userData.ashfoxLod = shell.tier;
      tierGroups.set(shell.tier, tg);
      host.add(tg);
    }
    tg.add(inst);
  }
  applyWorldInitialLod0(host);
  return host;
};

const cloneInteriorOnlyNode = (
  tplRoot: THREE.Object3D,
  placement: SettlementPlacement,
  playable: unknown,
  root: THREE.Group,
): THREE.Group | null => {
  const interiorNodes: THREE.Object3D[] = [];
  tplRoot.traverse((obj) => {
    if (isInteriorPropsGroup(obj)) interiorNodes.push(obj);
  });
  if (interiorNodes.length === 0 && !playable) return null;
  const holder = new THREE.Group();
  holder.name = `structure_${placement.alias ?? placement.structure}`;
  holder.position.set(placement.position[0], placement.position[1], placement.position[2]);
  holder.rotation.y = THREE.MathUtils.degToRad(placement.facingDeg ?? 0);
  holder.userData.placement = placement.alias;
  if (playable) holder.userData.playable = playable;
  for (const node of interiorNodes) holder.add(node.clone(true));
  if (interiorNodes.length > 0) registerStructureInteriorProps(holder, root);
  return holder;
};

const mountSingleStructure = (
  tpl: StructureTemplateEntry,
  p: SettlementPlacement,
  root: THREE.Group,
  group: THREE.Group,
): void => {
  const building = tpl.scene.clone(true);
  applyWorldInitialLod0(building);
  if (tpl.playable) building.userData.playable = tpl.playable;
  building.name = `structure_${p.alias ?? p.structure}`;
  building.position.set(p.position[0], p.position[1], p.position[2]);
  building.rotation.y = THREE.MathUtils.degToRad(p.facingDeg ?? 0);
  building.userData.placement = p.alias;
  registerStructureInteriorProps(building, root);
  group.add(building);
};

const loadStructureTemplates = async (
  ids: readonly string[],
  opts: SettlementLoadOptions,
  root: THREE.Group,
): Promise<Map<string, StructureTemplateEntry>> => {
  const rawOrigin = typeof window !== 'undefined' ? window.location.href : '';
  const baseUrl = /^https?:/i.test(rawOrigin) ? rawOrigin : 'http://127.0.0.1/';
  const entries = await Promise.all(
    ids.map(async (id): Promise<[string, StructureTemplateEntry]> => {
      const url = resolveRelUrl(opts.structures![id]!, baseUrl);
      const [gltf, playable] = await Promise.all([
        opts.loadGlb(url, { signal: opts.signal }),
        loadPlayableMeta(url, opts.signal),
      ]);
      bindWorldRootPom(gltf.scene, root);
      deduplicateWorldMaterials(gltf.scene, root);
      initPartTextures(gltf.scene, opts.renderer, root);
      return [id, { scene: gltf.scene, playable }];
    }),
  );
  return new Map(entries);
};

const groupPlacementsByStructure = (
  placements: readonly SettlementPlacement[],
  templates: ReadonlyMap<string, StructureTemplateEntry>,
): Map<string, SettlementPlacement[]> => {
  const byStructure = new Map<string, SettlementPlacement[]>();
  for (const p of placements) {
    if (!templates.has(p.structure)) continue;
    const list = byStructure.get(p.structure) ?? [];
    list.push(p);
    byStructure.set(p.structure, list);
  }
  return byStructure;
};

/** Loads settlement structure GLBs, GPU-instancing repeated static shells and culling interior props at 24m. */
export const placeSettlementStructures = async (
  placements: readonly SettlementPlacement[],
  opts: SettlementLoadOptions,
  root: THREE.Group,
): Promise<THREE.Group> => {
  const group = new THREE.Group();
  group.name = 'settlement_structures';
  const ids = [...new Set(placements.map((p) => p.structure))].filter(
    (id) => opts.structures?.[id],
  );
  if (ids.length === 0) return group;
  const templates = await loadStructureTemplates(ids, opts, root);
  for (const [structureId, list] of groupPlacementsByStructure(placements, templates)) {
    const tpl = templates.get(structureId)!;
    if (list.length < 2) {
      mountSingleStructure(tpl, list[0]!, root, group);
      continue;
    }
    const instGroup = buildInstancedShellGroup(structureId, tpl.scene, list);
    if (instGroup) group.add(instGroup);
    for (const p of list) {
      const holder = cloneInteriorOnlyNode(tpl.scene, p, tpl.playable, root);
      if (holder) group.add(holder);
    }
  }
  return group;
};
