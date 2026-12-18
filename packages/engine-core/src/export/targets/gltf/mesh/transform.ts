import { cofactors3x3, multiplyMat4, trsMat4, type Mat4 } from '../../../../math/affine';
export { multiplyMat4, trsMat4 };
import { GrowableFloat64, GrowableUint32 } from '../../../../math/typedBuffer';
import {
  cubeGeometryRotation,
  type ProjectDocument,
  type SceneNode,
  type Vec3,
} from '../../../../model';
import type { GltfPrimitiveData } from '../contract';
import type { GltfPrimitiveEmitOptions } from './binary';
import { compileGltfCubePrimitiveData } from './cube';
import { compileGltfPlanePrimitiveData } from './plane';
import { compileGltfCustomPrimitiveData } from './primMesh';

/** A canonical plane basis already maps its chart into model space. Its
 * transform rotation must never be applied a second time by glTF. */
export const gltfNodeGeometryRotation = (node: SceneNode): Vec3 =>
  node.kind === 'plane'
    ? [0, 0, 0]
    : node.kind === 'cube'
      ? cubeGeometryRotation(node)
      : node.transform.rotation;

/** Lowers a drawable scene node into raw glTF primitive buffers. */
export const primitiveDataForGltfNode = (
  document: ProjectDocument,
  node: SceneNode,
  options: GltfPrimitiveEmitOptions,
): GltfPrimitiveData[] => {
  switch (node.kind) {
    case 'cube':
      return compileGltfCubePrimitiveData(document, node, options);
    case 'plane':
      return compileGltfPlanePrimitiveData(document, node, options);
    case 'taper':
    case 'wedge':
    case 'cylinder':
      return compileGltfCustomPrimitiveData(document, node, options);
    case 'bone':
    case 'locator':
      return [];
  }
};

/** Bakes a world matrix into primitive positions, normals, and triangle winding. */
export const transformPrimitiveByWorldMat4 = (
  primitive: GltfPrimitiveData,
  world: Mat4,
  jointId: string | null,
): GltfPrimitiveData & { jointId: string | null } => {
  const { cof, det } = cofactors3x3(world, 4);
  const sign = det < 0 ? -1 : 1;
  const positions = new GrowableFloat64(primitive.positions.length);
  const normals = new GrowableFloat64(primitive.normals.length);
  for (let i = 0; i < primitive.positions.length; i += 3) {
    const px = primitive.positions[i]!;
    const py = primitive.positions[i + 1]!;
    const pz = primitive.positions[i + 2]!;
    positions.push3(
      world[0]! * px + world[4]! * py + world[8]! * pz + world[12]!,
      world[1]! * px + world[5]! * py + world[9]! * pz + world[13]!,
      world[2]! * px + world[6]! * py + world[10]! * pz + world[14]!,
    );
    const nx = primitive.normals[i]!;
    const ny = primitive.normals[i + 1]!;
    const nz = primitive.normals[i + 2]!;
    const rnx = (cof[0] * nx + cof[3] * ny + cof[6] * nz) * sign;
    const rny = (cof[1] * nx + cof[4] * ny + cof[7] * nz) * sign;
    const rnz = (cof[2] * nx + cof[5] * ny + cof[8] * nz) * sign;
    const len = Math.hypot(rnx, rny, rnz);
    if (len <= 1e-6) normals.push3(0, 1, 0);
    else normals.push3(rnx / len, rny / len, rnz / len);
  }
  const indices = new GrowableUint32(primitive.indices.length);
  indices.pushArray(primitive.indices);
  if (det < 0) {
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const tmp = indices.at(i + 1);
      indices.set(i + 1, indices.at(i + 2));
      indices.set(i + 2, tmp);
    }
  }
  return {
    positions: positions.subarray(),
    normals: normals.subarray(),
    ...(primitive.uvs ? { uvs: primitive.uvs } : {}),
    ...(primitive.material === undefined ? {} : { material: primitive.material }),
    indices: indices.subarray(),
    jointId,
  };
};

/** Walks ancestors to find the nearest bone or animated node driving `node`. */
export const findDrivingJointId = (
  document: ProjectDocument,
  node: SceneNode,
  animated: ReadonlySet<string>,
): string | null => {
  let cur: SceneNode | undefined = node;
  while (cur) {
    if (cur.kind === 'bone' || animated.has(cur.id)) return cur.id;
    cur = cur.parentId ? document.scene.nodes[cur.parentId] : undefined;
  }
  return null;
};
