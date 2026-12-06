import type * as THREE from 'three';
import { isThreeInstancedMesh } from './threeGuards';

export interface MeshGeomStats {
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

export const measureNodesGeometry = (nodes: readonly THREE.Object3D[]): MeshGeomStats => {
  const acc: MeshGeomStats = { triangles: 0, vertices: 0 };
  for (const root of nodes) root.traverse((obj) => addMeshStats(obj, acc));
  return acc;
};

export const measureBaseGeometry = (
  root: THREE.Object3D | undefined,
  excluded: ReadonlySet<THREE.Object3D>,
): MeshGeomStats => {
  const acc: MeshGeomStats = { triangles: 0, vertices: 0 };
  if (!root) return acc;
  const stack: THREE.Object3D[] = [root];
  while (stack.length > 0) {
    const obj = stack.pop();
    if (!obj || !obj.visible || excluded.has(obj)) continue;
    addMeshStats(obj, acc);
    for (const child of obj.children) stack.push(child);
  }
  return acc;
};
