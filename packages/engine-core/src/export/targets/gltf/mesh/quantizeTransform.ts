import { align4 } from '@ashfox/internal-contracts';
import type { GltfBufferView, GltfDocument, GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from './binary';
import { addSkyEdgeAttributes } from './primitive';
import {
  WORLD_FACE_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../library/sdk/spec/worldManifest';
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

const transformInstancedNode = (
  node: GltfNode,
  bounds: PositionBounds,
  pt: readonly [number, number, number],
  ps: readonly [number, number, number],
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
    const [sx, sy, sz] = sc
      ? [sc[i * 3]! / ps[0], sc[i * 3 + 1]! / ps[1], sc[i * 3 + 2]! / ps[2]]
      : [1 / ps[0], 1 / ps[1], 1 / ps[2]];
    const q: [number, number, number, number] = ro
      ? [ro[i * 4]!, ro[i * 4 + 1]!, ro[i * 4 + 2]!, ro[i * 4 + 3]!]
      : [0, 0, 0, 1];
    const d = rotateVec3ByQuat(
      [sx * bounds.center[0], sy * bounds.center[1], sz * bounds.center[2]],
      q,
    );
    [nextTr[i * 3], nextTr[i * 3 + 1], nextTr[i * 3 + 2]] = [
      (tr[i * 3]! - pt[0]) / ps[0] + d[0],
      (tr[i * 3 + 1]! - pt[1]) / ps[1] + d[1],
      (tr[i * 3 + 2]! - pt[2]) / ps[2] + d[2],
    ];
    [nextSc[i * 3], nextSc[i * 3 + 1], nextSc[i * 3 + 2]] = [
      sx * bounds.halfExtent[0],
      sy * bounds.halfExtent[1],
      sz * bounds.halfExtent[2],
    ];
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
  const pt: readonly [number, number, number] = parent?.translation ?? [0, 0, 0];
  const ps: readonly [number, number, number] = parent?.scale ?? [1, 1, 1];
  if (node.extensions?.EXT_mesh_gpu_instancing) {
    return transformInstancedNode(node, bounds, pt, ps, doc, binary, writer);
  }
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

const addMeshUsedAccessors = (meshes: GltfDocument['meshes'], used: Set<number>): void => {
  for (const m of meshes ?? []) {
    for (const p of m.primitives) {
      if (p.indices !== undefined) used.add(p.indices);
      for (const a of Object.values(p.attributes)) if (a !== undefined) used.add(a);
    }
  }
};

const addInstancingUsedAccessors = (nodes: GltfDocument['nodes'], used: Set<number>): void => {
  for (const n of nodes ?? []) {
    const inst = n.extensions?.EXT_mesh_gpu_instancing?.attributes;
    if (!inst) continue;
    for (const a of Object.values(inst)) if (typeof a === 'number') used.add(a);
  }
};

const collectUsedAccessors = (doc: GltfDocument): Set<number> => {
  const used = new Set<number>();
  addMeshUsedAccessors(doc.meshes, used);
  addInstancingUsedAccessors(doc.nodes, used);
  for (const s of doc.skins ?? []) {
    if (s.inverseBindMatrices !== undefined) used.add(s.inverseBindMatrices);
  }
  for (const anim of doc.animations ?? []) {
    for (const sp of anim.samplers) (used.add(sp.input), used.add(sp.output));
  }
  return used;
};

const mapAcc = (remap: ReadonlyMap<number, number>, a: number | undefined): number | undefined =>
  a === undefined ? undefined : (remap.get(a) ?? a);

const remapNodeAccessors = (node: GltfNode, remap: ReadonlyMap<number, number>): GltfNode => {
  const inst = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
  if (!inst) return node;
  return {
    ...node,
    extensions: {
      ...node.extensions,
      EXT_mesh_gpu_instancing: {
        attributes: {
          TRANSLATION: mapAcc(remap, inst.TRANSLATION)!,
          ...(inst.ROTATION !== undefined ? { ROTATION: mapAcc(remap, inst.ROTATION)! } : {}),
          ...(inst.SCALE !== undefined ? { SCALE: mapAcc(remap, inst.SCALE)! } : {}),
        },
      },
    },
  };
};

const remapMeshAccessors = (
  meshes: GltfDocument['meshes'],
  remap: ReadonlyMap<number, number>,
): GltfDocument['meshes'] =>
  meshes?.map((m) => ({
    ...m,
    primitives: m.primitives.map((p) => {
      const attrs: Record<string, number> = {};
      for (const [k, v] of Object.entries(p.attributes)) {
        if (v !== undefined) attrs[k] = mapAcc(remap, v)!;
      }
      return {
        ...p,
        ...(p.indices !== undefined ? { indices: mapAcc(remap, p.indices)! } : {}),
        attributes: attrs as typeof p.attributes,
      };
    }),
  }));

const remapDocumentAccessors = (
  doc: GltfDocument,
  accRemap: ReadonlyMap<number, number>,
): GltfDocument => {
  const meshes = remapMeshAccessors(doc.meshes, accRemap);
  const nodes = doc.nodes?.map((n) => remapNodeAccessors(n, accRemap));
  const skins = doc.skins?.map((s) =>
    s.inverseBindMatrices !== undefined
      ? { ...s, inverseBindMatrices: mapAcc(accRemap, s.inverseBindMatrices)! }
      : s,
  );
  const animations = doc.animations?.map((a) => ({
    ...a,
    samplers: a.samplers.map((sp) => ({
      ...sp,
      input: mapAcc(accRemap, sp.input)!,
      output: mapAcc(accRemap, sp.output)!,
    })),
  }));
  return {
    ...doc,
    ...(meshes ? { meshes } : {}),
    ...(nodes ? { nodes } : {}),
    ...(skins ? { skins } : {}),
    ...(animations ? { animations } : {}),
  };
};

const usedBufferViewSet = (
  accessors: NonNullable<GltfDocument['accessors']>,
  images: GltfDocument['images'],
): Set<number> => {
  const used = new Set<number>();
  for (const acc of accessors) used.add(acc.bufferView);
  for (const im of images ?? []) if ('bufferView' in im) used.add(im.bufferView);
  return used;
};

const packFilteredBufferViews = (
  allViews: readonly GltfBufferView[],
  used: ReadonlySet<number>,
  origBinary: Uint8Array,
  extraBinary: Uint8Array,
  extraStartIndex: number,
) => {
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
  return { binary, nextViews, remap };
};

/** Packs referenced bufferViews and accessors into a tight 4-byte-aligned GLB binary chunk. */
export const compactBufferViews = (
  doc: GltfDocument,
  allViews: readonly GltfBufferView[],
  origBinary: Uint8Array,
  extraBinary: Uint8Array,
  extraStartIndex: number,
): { readonly document: GltfDocument; readonly binary: Uint8Array } => {
  const usedAcc = collectUsedAccessors(doc);
  const accRemap = new Map<number, number>();
  const keptAccessors = (doc.accessors ?? []).flatMap((a, idx) => {
    if (!usedAcc.has(idx)) return [];
    accRemap.set(idx, accRemap.size);
    return [a];
  });
  const remappedDoc = remapDocumentAccessors(doc, accRemap);
  const used = usedBufferViewSet(keptAccessors, remappedDoc.images);
  const { binary, nextViews, remap } = packFilteredBufferViews(
    allViews,
    used,
    origBinary,
    extraBinary,
    extraStartIndex,
  );
  const images = remappedDoc.images?.map((im) =>
    'bufferView' in im ? { ...im, bufferView: remap.get(im.bufferView)! } : im,
  );
  const accessors = keptAccessors.map((a) => ({ ...a, bufferView: remap.get(a.bufferView)! }));
  const buffers = remappedDoc.buffers?.map((b, i) =>
    i === 0 ? { ...b, byteLength: binary.byteLength } : b,
  );
  return {
    binary,
    document: {
      ...remappedDoc,
      buffers,
      bufferViews: nextViews,
      accessors,
      ...(images ? { images } : {}),
    },
  };
};

const canonicalAxisBounds = (
  minV: number,
  maxV: number,
  isVertical: boolean,
): { readonly c: number; readonly h: number } => {
  const c =
    isVertical && Math.max(Math.abs(minV), Math.abs(maxV)) <= 127
      ? 0
      : Math.round((minV + maxV) * 0.5);
  const req = Math.max(Math.abs(minV - c), Math.abs(maxV - c), 1e-4);
  const divs = isVertical
    ? [256, 128, 64, 32, 16, 8, 4, 2, 1]
    : [512, 256, 128, 64, 32, 16, 8, 4, 2, 1, 0.5, 0.25];
  for (const div of divs) {
    const h = 32767 / div;
    if (req <= h - 1e-4) return { c, h };
  }
  return { c, h: Math.max(req, 1e-4) };
};

/** Computes chunk-grid-aligned canonical bounds so shared chunk borders quantize bit-identically. */
export const computeCanonicalWaterBounds = (
  doc: GltfDocument,
  binary: Uint8Array,
  mesh: GltfMesh,
): PositionBounds => {
  const mins = [Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity];
  for (const prim of mesh.primitives) {
    const pos = readAccessorValues(doc, binary, prim.attributes.POSITION);
    for (let i = 0; i < pos.length; i += 3) {
      for (let a = 0; a < 3; a += 1) {
        const v = pos[i + a]!;
        mins[a] = Math.min(mins[a]!, v);
        maxs[a] = Math.max(maxs[a]!, v);
      }
    }
  }
  if (!Number.isFinite(mins[0]!)) return { center: [0, 0, 0], halfExtent: [1, 1, 1] };
  const bx = canonicalAxisBounds(mins[0]!, maxs[0]!, false);
  const by = canonicalAxisBounds(mins[1]!, maxs[1]!, true);
  const bz = canonicalAxisBounds(mins[2]!, maxs[2]!, false);
  return { center: [bx.c, by.c, bz.c], halfExtent: [bx.h, by.h, bz.h] };
};

/** Re-packs normalized `_SKY_EDGE` and `_FACE_ST` streams into the shared stride-8 vertex view. */
export const writeSkyEdgeAccessors = (
  writer: GltfBinaryWriter,
  skyEdge: number[] | undefined,
  st: number[] | undefined,
  vCount: number,
): Partial<GltfPrimitive['attributes']> => {
  if (!skyEdge && !st) return {};
  const skyAccess = skyEdge ? new Array<number>(vCount) : undefined;
  const skyExposure = skyEdge ? new Array<number>(vCount) : undefined;
  const faceEdge = skyEdge ? new Array<number>(vCount * 2) : undefined;
  if (skyEdge && skyAccess && skyExposure && faceEdge) {
    for (let i = 0; i < vCount; i += 1) {
      skyAccess[i] = skyEdge[i * 4]!;
      skyExposure[i] = skyEdge[i * 4 + 1]!;
      faceEdge[i * 2] = Math.round(skyEdge[i * 4 + 2]! * 255);
      faceEdge[i * 2 + 1] = Math.round(skyEdge[i * 4 + 3]! * 255);
    }
  }
  const packed = addSkyEdgeAttributes(writer, vCount, skyAccess, skyExposure, faceEdge, st);
  return {
    [WORLD_SKY_EDGE_ATTRIBUTE]: packed.skyEdge,
    ...(packed.faceSt === undefined ? {} : { [WORLD_FACE_ST_ATTRIBUTE]: packed.faceSt }),
  };
};
