import * as THREE from 'three';

/** Grows `out` by the part of one placed geometry that lies between the two heights. */
const expandBySlice = (
  out: THREE.Box3,
  { index, attributes }: THREE.BufferGeometry,
  world: THREE.Matrix4,
  floorY: number,
  cutY: number,
): void => {
  const corners = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const position = attributes.position!;
  for (let first = 0; first < (index?.count ?? position.count); first += 3) {
    corners.forEach((corner, k) => {
      corner.fromBufferAttribute(position, index ? index.getX(first + k) : first + k);
      corner.applyMatrix4(world);
    });
    const heights = corners.map((corner) => corner.y);
    if (Math.max(...heights) <= floorY || Math.min(...heights) >= cutY) continue;
    for (const corner of corners)
      out.expandByPoint(corner.setY(THREE.MathUtils.clamp(corner.y, floorY, cutY)));
  }
};

/**
 * World bounds of the geometry that survives between a floor slab and a cut plane, so a roof that
 * was cut away never takes part in framing the storey below it.
 */
export const computeSectionBounds = (
  root: THREE.Object3D,
  floorY: number,
  cutY: number,
): THREE.Box3 => {
  const out = new THREE.Box3();
  const world = new THREE.Matrix4();
  const instance = new THREE.Matrix4();
  root.updateMatrixWorld(true);
  root.traverseVisible((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const copies = obj instanceof THREE.InstancedMesh ? obj.count : 1;
    for (let copy = 0; copy < copies; copy += 1) {
      world.copy(obj.matrixWorld);
      if (obj instanceof THREE.InstancedMesh) {
        obj.getMatrixAt(copy, instance);
        world.multiply(instance);
      }
      expandBySlice(out, obj.geometry, world, floorY, cutY);
    }
  });
  return out;
};
