import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import { isThreeBone, isThreeMesh, isThreeSkinnedMesh, isThreeTexture } from './threeGuards';

interface SceneOverlayOptions {
  readonly document?: ProjectDocument;
  readonly showSkeleton?: boolean;
  readonly showTextures?: boolean;
  readonly showWireframe?: boolean;
  readonly untexturedColor?: string;
  readonly helperScale?: number;
}

interface SkeletonHost {
  readonly obj: THREE.Object3D;
  readonly id: string;
  readonly kind: 'bone' | 'locator';
}

const disposeMaterial = (material: THREE.Material): void => {
  const keys = ['map', 'roughnessMap', 'metalnessMap', 'normalMap', 'aoMap', 'emissiveMap'];
  for (const key of keys) {
    const candidate = Reflect.get(material, key);
    if (isThreeTexture(candidate)) candidate.dispose();
  }
  material.dispose();
};

const disposeMeshMaterials = (material: THREE.Material | THREE.Material[]): void => {
  const list = Array.isArray(material) ? material : [material];
  for (const entry of list) disposeMaterial(entry);
};

const resolveUntexturedMaterial = (
  source: THREE.Material,
  cache: Map<THREE.Side, THREE.MeshStandardMaterial>,
  color: string,
): THREE.MeshStandardMaterial => {
  const side = source.side;
  const hit = cache.get(side);
  if (hit) return hit;
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.9, side });
  cache.set(side, mat);
  return mat;
};

const applyUntexturedMaterials = (
  mesh: THREE.Mesh,
  cache: Map<THREE.Side, THREE.MeshStandardMaterial>,
  color: string,
): void => {
  const original = mesh.material;
  mesh.material = Array.isArray(original)
    ? original.map((m) => resolveUntexturedMaterial(m, cache, color))
    : resolveUntexturedMaterial(original, cache, color);
  disposeMeshMaterials(original);
};

const addMeshWireframeOverlay = (
  mesh: THREE.Mesh,
  wireMaterial: THREE.MeshBasicMaterial,
  lineMaterial: THREE.LineBasicMaterial,
  disposables: (() => void)[],
): void => {
  if (isThreeSkinnedMesh(mesh) && mesh.skeleton) {
    const wire = new THREE.SkinnedMesh(mesh.geometry, wireMaterial);
    wire.bind(mesh.skeleton, mesh.bindMatrix);
    wire.userData.overlay = true;
    mesh.parent?.add(wire);
    return;
  }
  const edgesGeometry = new THREE.EdgesGeometry(mesh.geometry);
  const edges = new THREE.LineSegments(edgesGeometry, lineMaterial);
  edges.userData.overlay = true;
  mesh.add(edges);
  disposables.push(() => edgesGeometry.dispose());
};

const createNodeHelper = (
  nodeId: string,
  kind: 'bone' | 'locator',
  scale: number,
  boneGeo: THREE.OctahedronGeometry,
  boneMat: THREE.MeshBasicMaterial,
  disposables: (() => void)[],
): THREE.Object3D => {
  let helper: THREE.Object3D;
  if (kind === 'locator') {
    const axes = new THREE.AxesHelper(1.5 * scale);
    disposables.push(() => axes.dispose());
    helper = axes;
  } else {
    helper = new THREE.Mesh(boneGeo, boneMat);
    helper.scale.setScalar(scale);
  }
  helper.renderOrder = 5;
  helper.userData.nodeId = nodeId;
  helper.userData.kind = kind;
  helper.userData.overlay = true;
  return helper;
};

const resolveHelperKind = (
  obj: THREE.Object3D,
  document?: ProjectDocument,
): 'bone' | 'locator' | null => {
  const ashfoxId = typeof obj.userData?.ashfoxId === 'string' ? obj.userData.ashfoxId : null;
  const docKind = ashfoxId ? document?.scene.nodes[ashfoxId]?.kind : undefined;
  const kind = docKind ?? obj.userData?.ashfoxKind;
  if (kind === 'bone' || kind === 'locator') return kind;
  return isThreeBone(obj) ? 'bone' : null;
};

const resolveNearestAshfoxId = (obj: THREE.Object3D): string | undefined => {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    const id = cur.userData?.ashfoxId;
    if (typeof id === 'string' && id.length > 0) return id;
    cur = cur.parent;
  }
  return undefined;
};

const collectOverlayTargets = (
  root: THREE.Object3D,
  document: ProjectDocument | undefined,
  includeSkeleton: boolean,
): { readonly meshes: THREE.Mesh[]; readonly skeletonHosts: SkeletonHost[] } => {
  const meshes: THREE.Mesh[] = [];
  const skeletonHosts: SkeletonHost[] = [];
  root.traverse((obj) => {
    if (obj.userData?.overlay) return;
    if (isThreeMesh(obj)) meshes.push(obj);
    if (!includeSkeleton) return;
    const kind = resolveHelperKind(obj, document);
    const id = typeof obj.userData?.ashfoxId === 'string' ? obj.userData.ashfoxId : obj.name;
    if (kind && id) skeletonHosts.push({ obj, id, kind });
  });
  return { meshes, skeletonHosts };
};

const decorateSkeletonHosts = (
  hosts: readonly SkeletonHost[],
  helperScale: number,
  selectable: THREE.Object3D[],
  disposables: (() => void)[],
): void => {
  const boneGeo = new THREE.OctahedronGeometry(0.32, 0);
  const boneMat = new THREE.MeshBasicMaterial({ color: '#e4a851', depthTest: false });
  for (const host of hosts) {
    const helper = createNodeHelper(host.id, host.kind, helperScale, boneGeo, boneMat, disposables);
    host.obj.add(helper);
    selectable.push(helper);
  }
  disposables.push(() => {
    boneGeo.dispose();
    boneMat.dispose();
  });
};

const decorateMeshes = (
  meshes: readonly THREE.Mesh[],
  options: SceneOverlayOptions,
  selectable: THREE.Object3D[],
  disposables: (() => void)[],
): void => {
  const untexturedCache = new Map<THREE.Side, THREE.MeshStandardMaterial>();
  const wireMat = options.showWireframe
    ? new THREE.MeshBasicMaterial({
        color: '#172028',
        wireframe: true,
        transparent: true,
        opacity: 0.45,
      })
    : null;
  const lineMat = options.showWireframe
    ? new THREE.LineBasicMaterial({ color: '#172028', transparent: true, opacity: 0.66 })
    : null;
  for (const mesh of meshes) {
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const nodeId = resolveNearestAshfoxId(mesh);
    if (nodeId) mesh.userData.nodeId = nodeId;
    if (options.showTextures === false) {
      applyUntexturedMaterials(mesh, untexturedCache, options.untexturedColor ?? '#808892');
    }
    if (wireMat && lineMat) addMeshWireframeOverlay(mesh, wireMat, lineMat, disposables);
    selectable.push(mesh);
  }
  disposables.push(() => {
    for (const mat of untexturedCache.values()) mat.dispose();
    wireMat?.dispose();
    lineMat?.dispose();
  });
};

/**
 * Decorates a loaded canonical `.glb` scene with optional debug bone/locator gizmos,
 * wireframe overlays, untextured neutral clay overrides, and selectable part links.
 */
export const decorateAshfoxSceneOverlay = (
  root: THREE.Object3D,
  options: SceneOverlayOptions,
): { readonly selectable: THREE.Object3D[]; readonly dispose: () => void } => {
  const selectable: THREE.Object3D[] = [];
  const disposables: (() => void)[] = [];
  const { meshes, skeletonHosts } = collectOverlayTargets(
    root,
    options.document,
    Boolean(options.showSkeleton),
  );
  decorateMeshes(meshes, options, selectable, disposables);
  if (options.showSkeleton && skeletonHosts.length > 0) {
    decorateSkeletonHosts(skeletonHosts, options.helperScale ?? 1, selectable, disposables);
  }
  return { selectable, dispose: () => disposables.forEach((fn) => fn()) };
};
