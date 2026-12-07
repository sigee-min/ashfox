import * as THREE from 'three';
import { resolveAshfoxLodTier, resolveRelUrl } from '../../../library/sdk/three/v185/helpers';
import {
  deduplicateWorldMaterials,
  initPartTextures,
} from '../../../library/sdk/three/v185/worldFlora';
import { bindWorldRootPom } from '../../../library/sdk/three/v185/worldWaterPom';

const INTERIOR_PROP_CULL_M = 64;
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

const cloneInteriorOnlyNode = (
  tplRoot: THREE.Object3D,
  placement: SettlementPlacement,
  playable: unknown,
  root: THREE.Group,
): THREE.Group | null => {
  const interiorNodes: THREE.Object3D[] = [];
  const collectTopInterior = (obj: THREE.Object3D): void => {
    if (isInteriorPropsGroup(obj)) {
      interiorNodes.push(obj);
      return;
    }
    for (const child of obj.children) collectTopInterior(child);
  };
  collectTopInterior(tplRoot);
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

/** Loads settlement structure GLBs, mounting complete interior nodes and culling them at 64m. */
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
    for (const p of list) {
      const holder = cloneInteriorOnlyNode(tpl.scene, p, tpl.playable, root);
      if (holder) group.add(holder);
    }
  }
  return group;
};
