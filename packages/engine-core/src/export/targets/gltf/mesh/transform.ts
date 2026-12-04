import { GrowableFloat64, GrowableUint32 } from '../../../../math/typedBuffer';
import type { ProjectDocument, SceneNode, Vec3 } from '../../../../model';
import { cubeGeometryRotation } from '../../../../model';
import type { GltfPrimitiveData } from '../data';
import type { GltfSceneCompileOptions } from '../graph';
import { compileGltfCubePrimitiveData } from './cube';
import { compileGltfPlanePrimitiveData } from './plane';
import { compileGltfCustomPrimitiveData } from './primMesh';

/** Column-major 4x4 affine transform matrix in glTF layout. */
export type Mat4 = readonly number[];

/** A canonical plane basis already maps its chart into model space. Its
 * transform rotation is a basis-less lowering hint for consumers that cannot
 * read the basis and must never be applied a second time by glTF. */
export const gltfNodeGeometryRotation = (node: SceneNode): Vec3 =>
  node.kind === 'plane' && node.basis !== undefined
    ? [0, 0, 0]
    : node.kind === 'cube'
      ? cubeGeometryRotation(node)
      : node.transform.rotation;

/** Returns node IDs targeted by at least one non-empty animation channel. */
export const animatedNodeIds = (document: ProjectDocument): ReadonlySet<string> =>
  new Set(
    Object.values(document.animations).flatMap((clip) =>
      Object.values(clip.channels).flatMap((channel) =>
        channel.keys.length > 0 ? [channel.targetNodeId] : [],
      ),
    ),
  );

/** Lowers a drawable scene node into raw glTF primitive buffers. */
export const primitiveDataForGltfNode = (
  document: ProjectDocument,
  node: SceneNode,
  options: GltfSceneCompileOptions,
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

/** Returns a fresh 4x4 identity matrix. */
export const identityMat4 = (): Mat4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Composes a column-major 4x4 matrix from translation, quaternion rotation, and scale. */
export const trsMat4 = (
  t: readonly [number, number, number],
  q: readonly [number, number, number, number],
  s: readonly [number, number, number],
): number[] => {
  const [x, y, z, w] = q;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  return [
    (1 - (yy + zz)) * s[0],
    (xy + wz) * s[0],
    (xz - wy) * s[0],
    0,
    (xy - wz) * s[1],
    (1 - (xx + zz)) * s[1],
    (yz + wx) * s[1],
    0,
    (xz + wy) * s[2],
    (yz - wx) * s[2],
    (1 - (xx + yy)) * s[2],
    0,
    t[0],
    t[1],
    t[2],
    1,
  ];
};

/** Multiplies two column-major 4x4 matrices (`a * b`). */
export const multiplyMat4 = (a: Mat4, b: Mat4): number[] => {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] = a[row]! * b0 + a[4 + row]! * b1 + a[8 + row]! * b2 + a[12 + row]! * b3;
    }
  }
  return out;
};

const upper3x3Cofactors = (m: Mat4) => {
  const a00 = m[0]!;
  const a10 = m[1]!;
  const a20 = m[2]!;
  const a01 = m[4]!;
  const a11 = m[5]!;
  const a21 = m[6]!;
  const a02 = m[8]!;
  const a12 = m[9]!;
  const a22 = m[10]!;
  const c00 = a11 * a22 - a12 * a21;
  const c01 = a02 * a21 - a01 * a22;
  const c02 = a01 * a12 - a02 * a11;
  const c10 = a12 * a20 - a10 * a22;
  const c11 = a00 * a22 - a02 * a20;
  const c12 = a02 * a10 - a00 * a12;
  const c20 = a10 * a21 - a11 * a20;
  const c21 = a01 * a20 - a00 * a21;
  const c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c10 + a02 * c20;
  return { c00, c01, c02, c10, c11, c12, c20, c21, c22, det };
};

/** Inverts an affine 4x4 matrix, returning identity when the upper 3x3 is singular. */
export const invertAffineMat4 = (m: Mat4): number[] => {
  const c = upper3x3Cofactors(m);
  if (Math.abs(c.det) <= 1e-12) return [...identityMat4()];
  const d = 1 / c.det;
  const tx = m[12]!;
  const ty = m[13]!;
  const tz = m[14]!;
  return [
    c.c00 * d,
    c.c10 * d,
    c.c20 * d,
    0,
    c.c01 * d,
    c.c11 * d,
    c.c21 * d,
    0,
    c.c02 * d,
    c.c12 * d,
    c.c22 * d,
    0,
    -(c.c00 * tx + c.c01 * ty + c.c02 * tz) * d,
    -(c.c10 * tx + c.c11 * ty + c.c12 * tz) * d,
    -(c.c20 * tx + c.c21 * ty + c.c22 * tz) * d,
    1,
  ];
};

/** Bakes a world matrix into primitive positions, normals, and triangle winding. */
export const transformPrimitiveByWorldMat4 = (
  primitive: GltfPrimitiveData,
  world: Mat4,
  jointId: string | null,
): GltfPrimitiveData & { jointId: string | null } => {
  const cof = upper3x3Cofactors(world);
  const sign = cof.det < 0 ? -1 : 1;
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
    const rnx = (cof.c00 * nx + cof.c10 * ny + cof.c20 * nz) * sign;
    const rny = (cof.c01 * nx + cof.c11 * ny + cof.c21 * nz) * sign;
    const rnz = (cof.c02 * nx + cof.c12 * ny + cof.c22 * nz) * sign;
    const len = Math.hypot(rnx, rny, rnz);
    if (len <= 1e-6) normals.push3(0, 1, 0);
    else normals.push3(rnx / len, rny / len, rnz / len);
  }
  const indices = new GrowableUint32(primitive.indices.length);
  indices.pushArray(primitive.indices);
  if (cof.det < 0) {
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

/** Appends elements of a typed or array-like sequence into a plain number array. */
export const appendNumbers = (dst: number[], src: ArrayLike<number>): void => {
  for (let i = 0; i < src.length; i += 1) dst.push(src[i]!);
};
