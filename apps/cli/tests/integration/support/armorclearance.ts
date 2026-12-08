import assert from 'node:assert/strict';
import * as THREE from 'three';

interface WorldTri {
  readonly c: THREE.Vector3;
  readonly n: THREE.Vector3;
  readonly a: THREE.Vector3;
  readonly b: THREE.Vector3;
  readonly v3: THREE.Vector3;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

interface Vec2 {
  readonly x: number;
  readonly y: number;
}

export interface MountedArmorPiece {
  readonly slot: string;
  readonly pieceRoot: THREE.Object3D;
}

const MAX_RAY_DISTANCE_U = 6.0;
const RAY_BACKOFF_U = 0.05;
const NORMAL_ALIGNMENT_MIN = 0.5;
const COPLANAR_NORMAL_MIN = 0.99;
const COPLANAR_TOLERANCE_U = 0.01;
const COPLANAR_OVERLAP_AREA_MIN = 1e-4;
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

const makeWorldTri = (va: THREE.Vector3, vb: THREE.Vector3, vc: THREE.Vector3): WorldTri | null => {
  const ab = new THREE.Vector3().subVectors(vb, va);
  const ac = new THREE.Vector3().subVectors(vc, va);
  const n = new THREE.Vector3().crossVectors(ab, ac);
  if (n.lengthSq() < 1e-10) return null;
  n.normalize();
  const c = new THREE.Vector3()
    .add(va)
    .add(vb)
    .add(vc)
    .multiplyScalar(1 / 3);
  return {
    c,
    n,
    a: va.clone(),
    b: vb.clone(),
    v3: vc.clone(),
    minX: Math.min(va.x, vb.x, vc.x),
    maxX: Math.max(va.x, vb.x, vc.x),
    minY: Math.min(va.y, vb.y, vc.y),
    maxY: Math.max(va.y, vb.y, vc.y),
    minZ: Math.min(va.z, vb.z, vc.z),
    maxZ: Math.max(va.z, vb.z, vc.z),
  };
};

const collectMeshTriangles = (mesh: THREE.Mesh, out: WorldTri[]): void => {
  if (isSkinnedMesh(mesh)) mesh.skeleton.update();
  const pos = mesh.geometry.getAttribute('position');
  if (!pos) return;
  const index = mesh.geometry.getIndex();
  const triCount = Math.floor((index ? index.count : pos.count) / 3);
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  for (let t = 0; t < triCount; t += 1) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    mesh.getVertexPosition(i0, va).applyMatrix4(mesh.matrixWorld);
    mesh.getVertexPosition(i1, vb).applyMatrix4(mesh.matrixWorld);
    mesh.getVertexPosition(i2, vc).applyMatrix4(mesh.matrixWorld);
    const tri = makeWorldTri(va, vb, vc);
    if (tri) out.push(tri);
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

const triIntersectsBox = (tri: WorldTri, box: THREE.Box3): boolean =>
  tri.maxX >= box.min.x &&
  tri.minX <= box.max.x &&
  tri.maxY >= box.min.y &&
  tri.minY <= box.max.y &&
  tri.maxZ >= box.min.z &&
  tri.minZ <= box.max.z;

const triBoxesOverlap = (a: WorldTri, b: WorldTri, margin: number): boolean =>
  a.maxX + margin >= b.minX &&
  a.minX - margin <= b.maxX &&
  a.maxY + margin >= b.minY &&
  a.minY - margin <= b.maxY &&
  a.maxZ + margin >= b.minZ &&
  a.minZ - margin <= b.maxZ;

const clipPolygonHalfPlane = (poly: readonly Vec2[], evalSigned: (p: Vec2) => number): Vec2[] => {
  if (poly.length === 0) return [];
  const out: Vec2[] = [];
  let prev = poly[poly.length - 1]!;
  let prevVal = evalSigned(prev);
  for (const curr of poly) {
    const currVal = evalSigned(curr);
    const prevIn = prevVal >= 0;
    const currIn = currVal >= 0;
    if (currIn !== prevIn) {
      const denom = prevVal - currVal;
      const t = Math.abs(denom) > 1e-12 ? prevVal / denom : 0;
      out.push({
        x: prev.x + t * (curr.x - prev.x),
        y: prev.y + t * (curr.y - prev.y),
      });
    }
    if (currIn) out.push(curr);
    prev = curr;
    prevVal = currVal;
  }
  return out;
};

const polygonArea2D = (poly: readonly Vec2[]): number => {
  if (poly.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) * 0.5;
};

const measureCoplanarOverlap = (
  ht: WorldTri,
  at: WorldTri,
  u: THREE.Vector3,
  v: THREE.Vector3,
  tmp: THREE.Vector3,
): number | null => {
  const dot = ht.n.dot(at.n);
  if (dot < COPLANAR_NORMAL_MIN) return null;
  if (!triBoxesOverlap(ht, at, COPLANAR_TOLERANCE_U)) return null;
  const d0 = tmp.subVectors(at.a, ht.a).dot(ht.n);
  const d1 = tmp.subVectors(at.b, ht.a).dot(ht.n);
  const d2 = tmp.subVectors(at.v3, ht.a).dot(ht.n);
  if (Math.min(d0, d1, d2) > COPLANAR_TOLERANCE_U || Math.max(d0, d1, d2) < -COPLANAR_TOLERANCE_U) {
    return null;
  }
  u.subVectors(ht.b, ht.a).normalize();
  v.crossVectors(ht.n, u);
  const project = (p: THREE.Vector3): Vec2 => {
    tmp.subVectors(p, ht.a);
    return { x: tmp.dot(u), y: tmp.dot(v) };
  };
  const h0: Vec2 = { x: 0, y: 0 };
  const h1 = project(ht.b);
  const h2 = project(ht.v3);
  let poly: Vec2[] = [project(at.a), project(at.b), project(at.v3)];
  const edges: readonly (readonly [Vec2, Vec2])[] = [
    [h0, h1],
    [h1, h2],
    [h2, h0],
  ];
  for (const [e0, e1] of edges) {
    const ex = e1.x - e0.x;
    const ey = e1.y - e0.y;
    poly = clipPolygonHalfPlane(poly, (p) => ex * (p.y - e0.y) - ey * (p.x - e0.x));
    if (poly.length < 3) return null;
  }
  const alpha = -u.dot(at.n) / dot;
  const beta = -v.dot(at.n) / dot;
  const gamma = tmp.subVectors(at.a, ht.a).dot(at.n) / dot;
  poly = clipPolygonHalfPlane(
    poly,
    (p) => COPLANAR_TOLERANCE_U - (alpha * p.x + beta * p.y + gamma),
  );
  if (poly.length < 3) return null;
  poly = clipPolygonHalfPlane(poly, (p) => alpha * p.x + beta * p.y + gamma + COPLANAR_TOLERANCE_U);
  if (poly.length < 3) return null;
  if (polygonArea2D(poly) <= COPLANAR_OVERLAP_AREA_MIN) return null;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of poly) {
    const z = alpha * p.x + beta * p.y + gamma;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (minZ <= 0 && maxZ >= 0) return 0;
  return Math.min(Math.abs(minZ), Math.abs(maxZ));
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
    if (d <= MAX_RAY_DISTANCE_U && d > outer) outer = d;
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
  const nearbyHostTris = hostTris.filter((ht) => triIntersectsBox(ht, armorBox));
  const ray = new THREE.Ray();
  const hit = new THREE.Vector3();
  const u = new THREE.Vector3();
  const v = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const outers: number[] = [];
  let coplanarCount = 0;
  let minCoplanarAbsD = Infinity;
  for (const ht of nearbyHostTris) {
    const outer = measureHostTriClearance(ht, armorTris, ray, hit);
    if (outer !== null) outers.push(outer);
    for (const at of armorTris) {
      const absD = measureCoplanarOverlap(ht, at, u, v, tmp);
      if (absD !== null) {
        coplanarCount += 1;
        minCoplanarAbsD = Math.min(minCoplanarAbsD, absD);
      }
    }
  }
  assert.equal(
    coplanarCount,
    0,
    `${label}: localized coplanar overlap detected (${coplanarCount} hit(s), min |d|=${minCoplanarAbsD.toFixed(4)}u <= ${COPLANAR_TOLERANCE_U}u)`,
  );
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

const makeBoxTris = (
  geo: THREE.BoxGeometry,
  x: number,
  y: number,
  z: number,
  rotY = 0,
): WorldTri[] => {
  const mesh = new THREE.Mesh(geo);
  mesh.position.set(x, y, z);
  mesh.rotation.y = rotY;
  mesh.updateMatrixWorld(true);
  return collectWorldTriangles(mesh);
};

export const verifyFlushClearanceNegative = (): void => {
  const hostGeo = new THREE.BoxGeometry(8, 8, 8);
  const plateGeo = new THREE.BoxGeometry(6, 6, 1);
  const patchGeo = new THREE.BoxGeometry(2, 2, 1);
  try {
    const hostTris = makeBoxTris(hostGeo, 0, 4, 0);
    const clearedFront = makeBoxTris(plateGeo, 0, 4, 4.5);
    const flushFront = makeBoxTris(plateGeo, 0, 4, 3.5);
    const subClearedFront = makeBoxTris(plateGeo, 0, 4, 3.6);

    // Host +Z face is at z=4.0: cleared plate (outer face at z=5.0, +1.0u) passes.
    assertPosedSurfaceClearance(hostTris, clearedFront, 0.35, 'fixture/cleared');
    // Flush plate (outer face coplanar with host at z=4.0, 0.0u separation) must fail.
    assert.throws(
      () => assertPosedSurfaceClearance(hostTris, flushFront, 0.35, 'fixture/flush'),
      /coplanar overlap/,
    );
    // Sub-threshold plate (outer face at z=4.1, 0.1u < 0.35u) must fail.
    assert.throws(
      () => assertPosedSurfaceClearance(hostTris, subClearedFront, 0.35, 'fixture/sub-clearance'),
      /posed surface clearance/,
    );
    // Mixed clear-and-flush: mostly cleared armor on 4 sides (+1.0u) plus one localized flush patch at corner.
    const clearedFourSides = [
      ...clearedFront,
      ...makeBoxTris(plateGeo, 0, 4, -4.5),
      ...makeBoxTris(plateGeo, 4.5, 4, 0, Math.PI / 2),
      ...makeBoxTris(plateGeo, -4.5, 4, 0, Math.PI / 2),
    ];
    const mixedArmor = [...clearedFourSides, ...makeBoxTris(patchGeo, 2.5, 6.5, 3.5)];
    assert.throws(
      () =>
        assertPosedSurfaceClearance(hostTris, mixedArmor, 0.35, 'fixture/mixed-localized-flush'),
      /coplanar overlap/,
    );
    // Offset coplanar overlap containing NEITHER triangle centroid: overlaps host +Z corner at z=4.0
    // with area 1.0u^2 while armor centroid (4.67, 8, 4) lies outside host x in [-4, 4] and both
    // host +Z centroids (-1.33, 5.33, 4) and (1.33, 2.67, 4) lie outside the armor triangle.
    const edgeOverlapTri = makeWorldTri(
      new THREE.Vector3(2, 8, 4),
      new THREE.Vector3(6, 6, 4),
      new THREE.Vector3(6, 10, 4),
    )!;
    const probeRay = new THREE.Ray();
    const probeHit = new THREE.Vector3();
    for (const ht of hostTris) {
      if (ht.n.dot(edgeOverlapTri.n) < COPLANAR_NORMAL_MIN) continue;
      probeRay.origin.copy(ht.c).addScaledVector(ht.n, -RAY_BACKOFF_U);
      probeRay.direction.copy(ht.n);
      assert.equal(
        probeRay.intersectTriangle(
          edgeOverlapTri.a,
          edgeOverlapTri.b,
          edgeOverlapTri.v3,
          false,
          probeHit,
        ),
        null,
        'fixture/edge-overlap-no-centroid: host centroid must lie outside offset armor triangle',
      );
      probeRay.origin.copy(edgeOverlapTri.c).addScaledVector(edgeOverlapTri.n, RAY_BACKOFF_U);
      probeRay.direction.copy(edgeOverlapTri.n).negate();
      assert.equal(
        probeRay.intersectTriangle(ht.a, ht.b, ht.v3, false, probeHit),
        null,
        'fixture/edge-overlap-no-centroid: armor centroid must lie outside host triangle',
      );
    }
    assert.throws(
      () =>
        assertPosedSurfaceClearance(
          hostTris,
          [...clearedFourSides, edgeOverlapTri],
          0.35,
          'fixture/edge-overlap-no-centroid',
        ),
      /coplanar overlap/,
    );
    // Zero-area edge-touching coplanar triangle on z=4.0 (x >= 4) must not trigger false positive.
    const edgeTouchingTri = makeWorldTri(
      new THREE.Vector3(4, 0, 4),
      new THREE.Vector3(6, 0, 4),
      new THREE.Vector3(4, 8, 4),
    )!;
    assertPosedSurfaceClearance(
      hostTris,
      [...clearedFourSides, edgeTouchingTri],
      0.35,
      'fixture/edge-touching-zero-area',
    );
    // Occluded flush: raised cleared plate (+1.0u) directly over a coplanar flush plate (0.0u) on the same rays.
    assert.throws(
      () =>
        assertPosedSurfaceClearance(
          hostTris,
          [...clearedFront, ...flushFront],
          0.35,
          'fixture/occluded-flush',
        ),
      /coplanar overlap/,
    );
  } finally {
    hostGeo.dispose();
    plateGeo.dispose();
    patchGeo.dispose();
  }
};
