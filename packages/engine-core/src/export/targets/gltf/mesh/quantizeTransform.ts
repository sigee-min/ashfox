import { align4 } from '@ashfox/internal-contracts';
import type { GltfBufferView, GltfDocument, GltfNode } from '../contract';
import type { GltfBinaryWriter } from './binary';
import type { PositionBounds } from './vertexLayout';

const COMP_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 } as const;

const compByteSize = (type: number): number =>
  type === 5120 || type === 5121 ? 1 : type === 5122 || type === 5123 ? 2 : 4;

const readScalar = (view: DataView, offset: number, type: number, normalized?: boolean): number => {
  switch (type) {
    case 5120:
      return normalized ? Math.max(-1, view.getInt8(offset) / 127) : view.getInt8(offset);
    case 5121:
      return normalized ? view.getUint8(offset) / 255 : view.getUint8(offset);
    case 5122:
      return normalized
        ? Math.max(-1, view.getInt16(offset, true) / 32767)
        : view.getInt16(offset, true);
    case 5123:
      return normalized ? view.getUint16(offset, true) / 65535 : view.getUint16(offset, true);
    case 5125:
      return view.getUint32(offset, true);
    default:
      return view.getFloat32(offset, true);
  }
};

/** Decodes a glTF accessor into a flat numeric array. */
export const readAccessorValues = (
  doc: GltfDocument,
  binary: Uint8Array,
  accIndex: number,
): number[] => {
  const acc = doc.accessors?.[accIndex];
  const bv = acc ? doc.bufferViews?.[acc.bufferView] : undefined;
  if (!acc || !bv) return [];
  const k = COMP_COMPONENTS[acc.type];
  const byteSize = compByteSize(acc.componentType);
  const stride = bv.byteStride ?? k * byteSize;
  const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const out = new Array<number>(acc.count * k);
  for (let i = 0; i < acc.count; i += 1) {
    const row = baseOffset + i * stride;
    for (let c = 0; c < k; c += 1) {
      out[i * k + c] = readScalar(view, row + c * byteSize, acc.componentType, acc.normalized);
    }
  }
  return out;
};

const rotateVec3ByQuat = (
  v: readonly [number, number, number],
  q: readonly [number, number, number, number],
): [number, number, number] => {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const tx = qy * vz - qz * vy + qw * vx;
  const ty = qz * vx - qx * vz + qw * vy;
  const tz = qx * vy - qy * vx + qw * vz;
  return [vx + 2 * (qy * tz - qz * ty), vy + 2 * (qz * tx - qx * tz), vz + 2 * (qx * ty - qy * tx)];
};

/** Maps child node indices to their parent node. */
export const parentTransformMap = (nodes: readonly GltfNode[]): ReadonlyMap<number, GltfNode> => {
  const parents = new Map<number, GltfNode>();
  for (const n of nodes) for (const c of n.children ?? []) parents.set(c, n);
  return parents;
};

const transformInstancedNode = (
  node: GltfNode,
  c: readonly [number, number, number],
  h: readonly [number, number, number],
  doc: GltfDocument,
  binary: Uint8Array,
  writer: GltfBinaryWriter,
): GltfNode => {
  const inst = node.extensions!.EXT_mesh_gpu_instancing!;
  const tr = readAccessorValues(doc, binary, inst.attributes.TRANSLATION);
  const ro =
    inst.attributes.ROTATION !== undefined
      ? readAccessorValues(doc, binary, inst.attributes.ROTATION)
      : undefined;
  const sc =
    inst.attributes.SCALE !== undefined
      ? readAccessorValues(doc, binary, inst.attributes.SCALE)
      : undefined;
  const nextTr = new Array<number>(tr.length);
  const nextSc = new Array<number>(tr.length);
  for (let i = 0; i < tr.length / 3; i += 1) {
    const [sx, sy, sz] = sc ? [sc[i * 3]!, sc[i * 3 + 1]!, sc[i * 3 + 2]!] : [1, 1, 1];
    const q: [number, number, number, number] = ro
      ? [ro[i * 4]!, ro[i * 4 + 1]!, ro[i * 4 + 2]!, ro[i * 4 + 3]!]
      : [0, 0, 0, 1];
    const d = rotateVec3ByQuat([sx * c[0], sy * c[1], sz * c[2]], q);
    [nextTr[i * 3], nextTr[i * 3 + 1], nextTr[i * 3 + 2]] = [
      tr[i * 3]! + d[0],
      tr[i * 3 + 1]! + d[1],
      tr[i * 3 + 2]! + d[2],
    ];
    [nextSc[i * 3], nextSc[i * 3 + 1], nextSc[i * 3 + 2]] = [sx * h[0], sy * h[1], sz * h[2]];
  }
  const rotAttr =
    inst.attributes.ROTATION === undefined ? {} : { ROTATION: inst.attributes.ROTATION };
  return {
    ...node,
    extensions: {
      ...node.extensions,
      EXT_mesh_gpu_instancing: {
        attributes: {
          TRANSLATION: writer.addFloatAccessor(nextTr, 3, false),
          ...rotAttr,
          SCALE: writer.addFloatAccessor(nextSc, 3, false),
        },
      },
    },
  };
};

/** Adjusts a node or GPU-instanced node transform for normalized `INT16` position bounds. */
export const transformNodeForBounds = (
  node: GltfNode,
  bounds: PositionBounds,
  doc: GltfDocument,
  binary: Uint8Array,
  writer: GltfBinaryWriter,
  parent?: GltfNode,
): GltfNode => {
  const pt = parent?.translation ?? [0, 0, 0];
  const ps = parent?.scale ?? [1, 1, 1];
  const c: readonly [number, number, number] = [
    (bounds.center[0] - pt[0]) / ps[0],
    (bounds.center[1] - pt[1]) / ps[1],
    (bounds.center[2] - pt[2]) / ps[2],
  ];
  const h: readonly [number, number, number] = [
    bounds.halfExtent[0] / ps[0],
    bounds.halfExtent[1] / ps[1],
    bounds.halfExtent[2] / ps[2],
  ];
  if (node.extensions?.EXT_mesh_gpu_instancing) {
    return transformInstancedNode(node, c, h, doc, binary, writer);
  }
  const s = node.scale ?? [1, 1, 1];
  const t = node.translation ?? [0, 0, 0];
  const d = rotateVec3ByQuat(
    [s[0] * c[0], s[1] * c[1], s[2] * c[2]],
    node.rotation ?? [0, 0, 0, 1],
  );
  return {
    ...node,
    translation: [t[0] + d[0], t[1] + d[1], t[2] + d[2]],
    scale: [s[0] * h[0], s[1] * h[1], s[2] * h[2]],
  };
};

const usedBufferViewSet = (doc: GltfDocument): Set<number> => {
  const used = new Set<number>();
  for (const acc of doc.accessors ?? []) used.add(acc.bufferView);
  for (const im of doc.images ?? []) if ('bufferView' in im) used.add(im.bufferView);
  return used;
};

/** Packs referenced bufferViews into a tight 4-byte-aligned GLB binary chunk. */
export const compactBufferViews = (
  doc: GltfDocument,
  allViews: readonly GltfBufferView[],
  origBinary: Uint8Array,
  extraBinary: Uint8Array,
  extraStartIndex: number,
): { readonly document: GltfDocument; readonly binary: Uint8Array } => {
  const used = usedBufferViewSet(doc);
  const chunks: { readonly offset: number; readonly bytes: Uint8Array }[] = [];
  const nextViews: GltfBufferView[] = [];
  const remap = new Map<number, number>();
  let cursor = 0;
  allViews.forEach((v, idx) => {
    if (!used.has(idx)) return;
    const src = idx < extraStartIndex ? origBinary : extraBinary;
    const start = v.byteOffset ?? 0;
    const offset = align4(cursor);
    if (v.byteLength > 0) chunks.push({ offset, bytes: src.subarray(start, start + v.byteLength) });
    cursor = offset + v.byteLength;
    remap.set(idx, nextViews.length);
    nextViews.push({ ...v, byteOffset: offset });
  });
  const binary = new Uint8Array(cursor);
  for (const c of chunks) binary.set(c.bytes, c.offset);
  const images = doc.images?.map((im) =>
    'bufferView' in im ? { ...im, bufferView: remap.get(im.bufferView)! } : im,
  );
  const accessors = doc.accessors?.map((a) => ({ ...a, bufferView: remap.get(a.bufferView)! }));
  const buffers = doc.buffers?.map((b, i) =>
    i === 0 ? { ...b, byteLength: binary.byteLength } : b,
  );
  return {
    binary,
    document: { ...doc, buffers, bufferViews: nextViews, accessors, ...(images ? { images } : {}) },
  };
};
