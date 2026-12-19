import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import { disposeMaterialWithTextures } from './glbLoad';
import { isThreeBone, isThreeMesh, isThreeSkinnedMesh } from './threeGuards';

interface SceneOverlayOptions {
  readonly document?: ProjectDocument;
  readonly showSkeleton?: boolean;
  readonly showTextures?: boolean;
  readonly showWireframe?: boolean;
  readonly untexturedColor?: string;
  readonly helperScale?: number;
}

const resolveUntexturedMaterial = (
  source: THREE.Material,
  cache: Map<THREE.Side, THREE.MeshStandardMaterial>,
  color: string,
): THREE.MeshStandardMaterial => {
  let mat = cache.get(source.side);
  if (!mat) {
    mat = new THREE.MeshStandardMaterial({ color, roughness: 0.9, side: source.side });
    cache.set(source.side, mat);
  }
  return mat;
};

const resolveHelperKind = (
  obj: THREE.Object3D,
  document?: ProjectDocument,
): 'bone' | 'locator' | null => {
  const ashfoxId = typeof obj.userData?.ashfoxId === 'string' ? obj.userData.ashfoxId : null;
  const kind =
    (ashfoxId ? document?.scene.nodes[ashfoxId]?.kind : undefined) ?? obj.userData?.ashfoxKind;
  if (kind === 'bone' || kind === 'locator') return kind;
  return isThreeBone(obj) ? 'bone' : null;
};

const resolveNearestAshfoxId = (obj: THREE.Object3D): string | undefined => {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    const id = cur.userData?.ashfoxId;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return undefined;
};

const attachWireframeOverlay = (
  mesh: THREE.Mesh,
  wireMat: THREE.MeshBasicMaterial,
  lineMat: THREE.LineBasicMaterial,
  disposables: (() => void)[],
): void => {
  if (isThreeSkinnedMesh(mesh) && mesh.skeleton) {
    const wire = new THREE.SkinnedMesh(mesh.geometry, wireMat);
    wire.bind(mesh.skeleton, mesh.bindMatrix);
    wire.userData.overlay = true;
    mesh.parent?.add(wire);
    return;
  }
  const edgesGeometry = new THREE.EdgesGeometry(mesh.geometry);
  const edges = new THREE.LineSegments(edgesGeometry, lineMat);
  edges.userData.overlay = true;
  mesh.add(edges);
  disposables.push(() => edgesGeometry.dispose());
};

const decorateSkeleton = (
  hosts: readonly {
    readonly obj: THREE.Object3D;
    readonly id: string;
    readonly kind: 'bone' | 'locator';
  }[],
  helperScale: number,
  selectable: THREE.Object3D[],
  disposables: (() => void)[],
): void => {
  if (hosts.length === 0) return;
  const boneGeo = new THREE.OctahedronGeometry(0.32, 0);
  const boneMat = new THREE.MeshBasicMaterial({ color: '#e4a851', depthTest: false });
  for (const host of hosts) {
    let helper: THREE.Object3D;
    if (host.kind === 'locator') {
      const axes = new THREE.AxesHelper(1.5 * helperScale);
      disposables.push(() => axes.dispose());
      helper = axes;
    } else {
      helper = new THREE.Mesh(boneGeo, boneMat);
      helper.scale.setScalar(helperScale);
    }
    helper.renderOrder = 5;
    helper.userData.nodeId = host.id;
    helper.userData.kind = host.kind;
    helper.userData.overlay = true;
    host.obj.add(helper);
    selectable.push(helper);
  }
  disposables.push(() => {
    boneGeo.dispose();
    boneMat.dispose();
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
  const meshes: THREE.Mesh[] = [];
  const skeletonHosts: {
    readonly obj: THREE.Object3D;
    readonly id: string;
    readonly kind: 'bone' | 'locator';
  }[] = [];
  root.traverse((obj) => {
    if (obj.userData?.overlay) return;
    if (isThreeMesh(obj)) meshes.push(obj);
    if (!options.showSkeleton) return;
    const kind = resolveHelperKind(obj, options.document);
    const id = typeof obj.userData?.ashfoxId === 'string' ? obj.userData.ashfoxId : obj.name;
    if (kind && id) skeletonHosts.push({ obj, id, kind });
  });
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
      const original = mesh.material;
      const list = Array.isArray(original) ? original : [original];
      const color = options.untexturedColor ?? '#808892';
      mesh.material = Array.isArray(original)
        ? list.map((m) => resolveUntexturedMaterial(m, untexturedCache, color))
        : resolveUntexturedMaterial(original, untexturedCache, color);
      list.forEach((entry) => disposeMaterialWithTextures(entry));
    }
    if (wireMat && lineMat) attachWireframeOverlay(mesh, wireMat, lineMat, disposables);
    selectable.push(mesh);
  }
  disposables.push(() => {
    for (const mat of untexturedCache.values()) mat.dispose();
    wireMat?.dispose();
    lineMat?.dispose();
  });
  if (options.showSkeleton)
    decorateSkeleton(skeletonHosts, options.helperScale ?? 1, selectable, disposables);
  return { selectable, dispose: () => disposables.forEach((fn) => fn()) };
};
