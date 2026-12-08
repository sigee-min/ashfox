import assert from 'node:assert/strict';
import * as THREE from 'three';

interface WorldTri {
  readonly c: THREE.Vector3;
  readonly n: THREE.Vector3;
  readonly a: THREE.Vector3;
  readonly b: THREE.Vector3;
  readonly v3: THREE.Vector3;
}

export interface MountedArmorPiece {
  readonly slot: string;
  readonly pieceRoot: THREE.Object3D;
}

const MAX_RAY_DISTANCE_U = 6.0;
const RAY_BACKOFF_U = 0.05;
const NORMAL_ALIGNMENT_MIN = 0.5;
const NEIGHBOR_BOX_MARGIN_U = 2.0;

const hasExcludedAncestor = (
  obj: THREE.Object3D,
  exclude: ReadonlySet<THREE.Object3D> | undefined,
): boolean => {
  if (!exclude) return false;
  let current: THREE.Object3D | null = obj;
  while (current) {
    if (exclude.has(current)) return true;
    current = current.parent;
  }
  return false;
};

const isMesh = (obj: THREE.Object3D): obj is THREE.Mesh =>
  obj instanceof THREE.Mesh || Reflect.get(obj, 'isMesh') === true;

const isSkinnedMesh = (obj: THREE.Object3D): obj is THREE.SkinnedMesh =>
  obj instanceof THREE.SkinnedMesh || Reflect.get(obj, 'isSkinnedMesh') === true;

const collectMeshTriangles = (mesh: THREE.Mesh, out: WorldTri[]): void => {
  if (isSkinnedMesh(mesh)) mesh.skeleton.update();
  const pos = mesh.geometry.getAttribute('position');
  if (!pos) return;
  const index = mesh.geometry.getIndex();
  const triCount = Math.floor((index ? index.count : pos.count) / 3);
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  for (let t = 0; t < triCount; t += 1) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    mesh.getVertexPosition(i0, va).applyMatrix4(mesh.matrixWorld);
    mesh.getVertexPosition(i1, vb).applyMatrix4(mesh.matrixWorld);
    mesh.getVertexPosition(i2, vc).applyMatrix4(mesh.matrixWorld);
    ab.subVectors(vb, va);
    ac.subVectors(vc, va);
    const n = new THREE.Vector3().crossVectors(ab, ac);
    if (n.lengthSq() < 1e-10) continue;
    n.normalize();
    const c = new THREE.Vector3()
      .add(va)
      .add(vb)
      .add(vc)
      .multiplyScalar(1 / 3);
    out.push({ c, n, a: va.clone(), b: vb.clone(), v3: vc.clone() });
  }
};

const collectWorldTriangles = (
  root: THREE.Object3D,
  exclude?: ReadonlySet<THREE.Object3D>,
): WorldTri[] => {
  const tris: WorldTri[] = [];
  root.traverse((obj) => {
    if (!isMesh(obj) || hasExcludedAncestor(obj, exclude)) return;
    collectMeshTriangles(obj, tris);
  });
  return tris;
};

const measureHostTriClearance = (
  ht: WorldTri,
  armorTris: readonly WorldTri[],
  ray: THREE.Ray,
  hit: THREE.Vector3,
): number | null => {
  ray.origin.copy(ht.c).addScaledVector(ht.n, -RAY_BACKOFF_U);
  ray.direction.copy(ht.n);
  let outer = -Infinity;
  for (const at of armorTris) {
    if (at.n.dot(ht.n) < NORMAL_ALIGNMENT_MIN) continue;
    if (!ray.intersectTriangle(at.a, at.b, at.v3, false, hit)) continue;
    const d = hit.distanceTo(ray.origin) - RAY_BACKOFF_U;
    if (d > MAX_RAY_DISTANCE_U) continue;
    if (d > outer) outer = d;
  }
  return outer > -Infinity ? outer : null;
};

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

const assertPosedSurfaceClearance = (
  hostTris: readonly WorldTri[],
  armorTris: readonly WorldTri[],
  minClearanceU: number,
  label: string,
): void => {
  const armorBox = new THREE.Box3();
  for (const tri of armorTris) {
    armorBox.expandByPoint(tri.a);
    armorBox.expandByPoint(tri.b);
    armorBox.expandByPoint(tri.v3);
  }
  armorBox.expandByScalar(NEIGHBOR_BOX_MARGIN_U);
  const ray = new THREE.Ray();
  const hit = new THREE.Vector3();
  const outers: number[] = [];
  for (const ht of hostTris) {
    if (!armorBox.containsPoint(ht.c)) continue;
    const sample = measureHostTriClearance(ht, armorTris, ray, hit);
    if (sample !== null) outers.push(sample);
  }
  assert.ok(outers.length > 0, `${label}: posed armor must cover host surface geometry`);
  const medOuter = median(outers);
  assert.ok(
    medOuter >= minClearanceU,
    `${label}: posed surface clearance ${medOuter.toFixed(3)}u < ${minClearanceU}u`,
  );
};

export const assertMountedPoseClearance = (
  hostRoot: THREE.Object3D,
  mounted: readonly MountedArmorPiece[],
  minClearanceU: number,
  labelPrefix: string,
): void => {
  const exclude = new Set(mounted.map((item) => item.pieceRoot));
  const hostTris = collectWorldTriangles(hostRoot, exclude);
  assert.ok(hostTris.length > 0, `${labelPrefix}: expected host surface triangles`);
  for (const item of mounted) {
    const armorTris = collectWorldTriangles(item.pieceRoot);
    assertPosedSurfaceClearance(hostTris, armorTris, minClearanceU, `${labelPrefix}/${item.slot}`);
  }
};

export const verifyFlushClearanceNegative = (): void => {
  const hostGeo = new THREE.BoxGeometry(8, 8, 8);
  const plateGeo = new THREE.BoxGeometry(6, 6, 1);
  try {
    const host = new THREE.Mesh(hostGeo);
    host.position.set(0, 4, 0);
    host.updateMatrixWorld(true);
    const hostTris = collectWorldTriangles(host);

    const makePlate = (zCenter: number): WorldTri[] => {
      const plate = new THREE.Mesh(plateGeo);
      plate.position.set(0, 4, zCenter);
      plate.updateMatrixWorld(true);
      return collectWorldTriangles(plate);
    };

    // Host +Z face is at z=4.0: cleared plate (outer face at z=5.0, +1.0u) passes.
    assertPosedSurfaceClearance(hostTris, makePlate(4.5), 0.35, 'fixture/cleared');
    // Flush plate (outer face coplanar with host at z=4.0, 0.0u separation) must fail.
    assert.throws(
      () => assertPosedSurfaceClearance(hostTris, makePlate(3.5), 0.35, 'fixture/flush'),
      /posed surface clearance/,
    );
    // Sub-threshold plate (outer face at z=4.1, 0.1u < 0.35u) must fail.
    assert.throws(
      () => assertPosedSurfaceClearance(hostTris, makePlate(3.6), 0.35, 'fixture/sub-clearance'),
      /posed surface clearance/,
    );
  } finally {
    hostGeo.dispose();
    plateGeo.dispose();
  }
};
