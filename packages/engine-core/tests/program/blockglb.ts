/**
 * Test-side reader for world chunk GLBs: decodes each chunk's per-LOD terrain primitive into world
 * space so block-grid gates (worldblock.test.ts) measure the bytes the exporter actually ships.
 */

import { MeshoptDecoder } from 'meshoptimizer';

interface GlbAccessor {
  readonly bufferView: number;
  readonly byteOffset?: number;
  readonly componentType: number;
  readonly normalized?: boolean;
  readonly count: number;
  readonly type: string;
}

interface GlbDoc {
  readonly nodes: readonly {
    readonly name?: string;
    readonly mesh?: number;
    readonly children?: readonly number[];
    readonly extensions?: {
      readonly EXT_mesh_gpu_instancing?: {
        readonly attributes: { readonly TRANSLATION: number };
      };
    };
    readonly translation?: readonly number[];
    readonly scale?: readonly number[];
    readonly rotation?: readonly number[];
  }[];
  readonly meshes: readonly {
    readonly extras?: { readonly ashfoxRole?: string };
    readonly primitives: readonly {
      readonly attributes: Readonly<Record<string, number>>;
      readonly indices?: number;
      readonly material?: number;
    }[];
  }[];
  readonly materials?: readonly {
    readonly name?: string;
    readonly alphaMode?: string;
    readonly alphaCutoff?: number;
    readonly doubleSided?: boolean;
    readonly occlusionTexture?: {
      readonly index: number;
      readonly texCoord?: number;
      readonly strength?: number;
    };
    readonly extras?: {
      readonly ashfoxTerrainArray?: { readonly uvScale: number };
      readonly ashfoxFlora?: { readonly windSway?: boolean };
    };
    readonly pbrMetallicRoughness?: {
      readonly baseColorTexture?: {
        readonly index?: number;
        readonly extensions?: {
          readonly KHR_texture_transform?: {
            readonly offset?: readonly [number, number];
            readonly scale?: readonly [number, number];
          };
        };
      };
    };
  }[];
  readonly textures?: readonly { readonly source?: number; readonly sampler?: number }[];
  readonly images?: readonly { readonly uri?: string; readonly name?: string }[];
  readonly samplers?: readonly {
    readonly magFilter?: number;
    readonly minFilter?: number;
    readonly wrapS?: number;
    readonly wrapT?: number;
  }[];
  readonly animations?: readonly {
    readonly name?: string;
    readonly channels: readonly {
      readonly sampler: number;
      readonly target: { readonly node: number; readonly path: string };
    }[];
    readonly samplers: readonly {
      readonly input: number;
      readonly output: number;
      readonly interpolation?: string;
    }[];
  }[];
  readonly accessors: readonly GlbAccessor[];
  readonly bufferViews: readonly {
    readonly byteOffset?: number;
    readonly byteLength: number;
    readonly byteStride?: number;
    readonly extensions?: {
      readonly EXT_meshopt_compression?: {
        readonly byteOffset?: number;
        readonly byteLength: number;
        readonly byteStride: number;
        readonly count: number;
        readonly mode: string;
        readonly filter?: string;
      };
    };
  }[];
}

/** One decoded triangle mesh in world space (positions already carry the node transform). */
export interface BlockMesh {
  readonly positions: Float64Array;
  readonly normals: Float64Array;
  readonly uvs: Float64Array;
  readonly uv1: Float64Array;
  readonly tangents: Float64Array | null;
  readonly indices: Uint32Array;
  readonly hasColor: boolean;
}

const COMPONENTS: Readonly<Record<string, number>> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const COMPONENT_BYTES: Readonly<Record<number, number>> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
};

const readComponent = (view: DataView, at: number, type: number, normalized: boolean): number => {
  switch (type) {
    case 5126:
      return view.getFloat32(at, true);
    case 5125:
      return view.getUint32(at, true);
    case 5123: {
      const v = view.getUint16(at, true);
      return normalized ? v / 65535 : v;
    }
    case 5122: {
      const v = view.getInt16(at, true);
      return normalized ? Math.max(-1, v / 32767) : v;
    }
    case 5121: {
      const v = view.getUint8(at);
      return normalized ? v / 255 : v;
    }
    case 5120: {
      const v = view.getInt8(at);
      return normalized ? Math.max(-1, v / 127) : v;
    }
    default:
      throw new Error(`unsupported componentType ${type}`);
  }
};

const resolveBufferViewData = (
  doc: GlbDoc,
  bin: DataView,
  bvIdx: number,
  cache: Map<number, { readonly view: DataView; readonly stride?: number }>,
): { readonly view: DataView; readonly stride?: number } => {
  const hit = cache.get(bvIdx);
  if (hit) return hit;
  const bv = doc.bufferViews[bvIdx]!;
  const ext = bv.extensions?.EXT_meshopt_compression;
  if (!ext) {
    const res = {
      view: new DataView(bin.buffer, bin.byteOffset + (bv.byteOffset ?? 0), bv.byteLength),
      stride: bv.byteStride,
    };
    cache.set(bvIdx, res);
    return res;
  }
  const src = new Uint8Array(bin.buffer, bin.byteOffset + (ext.byteOffset ?? 0), ext.byteLength);
  const dst = new Uint8Array(ext.count * ext.byteStride);
  MeshoptDecoder.decodeGltfBuffer(dst, ext.count, ext.byteStride, src, ext.mode, ext.filter);
  const res = {
    view: new DataView(dst.buffer, dst.byteOffset, dst.byteLength),
    stride: ext.byteStride,
  };
  cache.set(bvIdx, res);
  return res;
};

export const readAccessor = (
  doc: GlbDoc,
  bin: DataView,
  idx: number,
  bvCache = new Map<number, { readonly view: DataView; readonly stride?: number }>(),
): Float64Array => {
  const acc = doc.accessors[idx]!;
  const resolved = resolveBufferViewData(doc, bin, acc.bufferView, bvCache);
  const comps = COMPONENTS[acc.type]!;
  const size = COMPONENT_BYTES[acc.componentType]!;
  const stride = resolved.stride ?? comps * size;
  const base = acc.byteOffset ?? 0;
  const out = new Float64Array(acc.count * comps);
  for (let i = 0; i < acc.count; i += 1) {
    for (let c = 0; c < comps; c += 1) {
      out[i * comps + c] = readComponent(
        resolved.view,
        base + i * stride + c * size,
        acc.componentType,
        acc.normalized === true,
      );
    }
  }
  return out;
};

/** Returns packed accessor element bytes, after decompression and without stride padding. */
export const readAccessorBytes = (doc: GlbDoc, bin: DataView, idx: number): Uint8Array => {
  const acc = doc.accessors[idx]!;
  const { view, stride } = resolveBufferViewData(doc, bin, acc.bufferView, new Map());
  const size = COMPONENTS[acc.type]! * COMPONENT_BYTES[acc.componentType]!;
  const src = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  const out = new Uint8Array(acc.count * size);
  for (let i = 0; i < acc.count; i += 1) {
    const offset = (acc.byteOffset ?? 0) + i * (stride ?? size);
    out.set(src.subarray(offset, offset + size), i * size);
  }
  return out;
};

/** Splits a GLB into its JSON document and BIN chunk view. */
export const parseGlb = (glb: Uint8Array): { readonly doc: GlbDoc; readonly bin: DataView } => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = view.getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as GlbDoc;
  const binStart = 20 + jsonLen + 8;
  const binLen = view.getUint32(20 + jsonLen, true);
  return { doc, bin: new DataView(glb.buffer, glb.byteOffset + binStart, binLen) };
};

export const applyNodeTransform = (
  positions: Float64Array,
  node: GlbDoc['nodes'][number],
): Float64Array => {
  if (node.rotation) throw new Error(`${node.name}: rotated chunk nodes are not supported`);
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = positions[i]! * sx! + tx!;
    positions[i + 1] = positions[i + 1]! * sy! + ty!;
    positions[i + 2] = positions[i + 2]! * sz! + tz!;
  }
  return positions;
};

/** Decodes a mesh primitive; positions are mapped through `node`'s translation and scale. */
export const decodePrimitive = (
  doc: GlbDoc,
  bin: DataView,
  node: GlbDoc['nodes'][number],
  primIdx: number,
): BlockMesh => {
  const bvCache = new Map<number, { readonly view: DataView; readonly stride?: number }>();
  const prim = doc.meshes[node.mesh!]!.primitives[primIdx]!;
  const attr = prim.attributes;
  const positions = applyNodeTransform(readAccessor(doc, bin, attr.POSITION!, bvCache), node);
  const uvs =
    attr.TEXCOORD_0 === undefined
      ? new Float64Array(0)
      : readAccessor(doc, bin, attr.TEXCOORD_0, bvCache);
  const material = doc.materials?.[prim.material ?? -1];
  const arrayScale = material?.extras?.ashfoxTerrainArray?.uvScale;
  const uvTx = material?.pbrMetallicRoughness?.baseColorTexture?.extensions?.KHR_texture_transform;
  if (arrayScale !== undefined || uvTx) {
    const ox = arrayScale !== undefined ? 0 : (uvTx?.offset?.[0] ?? 0);
    const oy = arrayScale !== undefined ? 0 : (uvTx?.offset?.[1] ?? 0);
    const sx = arrayScale ?? uvTx?.scale?.[0] ?? 1;
    const sy = arrayScale ?? uvTx?.scale?.[1] ?? 1;
    for (let i = 0; i < uvs.length; i += 2) {
      uvs[i] = uvs[i]! * sx + ox;
      uvs[i + 1] = uvs[i + 1]! * sy + oy;
    }
  }
  return {
    positions,
    normals: readAccessor(doc, bin, attr.NORMAL!, bvCache),
    uvs,
    uv1:
      attr.TEXCOORD_1 === undefined
        ? new Float64Array(0)
        : readAccessor(doc, bin, attr.TEXCOORD_1, bvCache),
    tangents: attr.TANGENT === undefined ? null : readAccessor(doc, bin, attr.TANGENT, bvCache),
    indices: Uint32Array.from(readAccessor(doc, bin, prim.indices!, bvCache)),
    hasColor: attr.COLOR_0 !== undefined,
  };
};

/** Concatenates decoded primitives into one mesh; a part without tangents gets NaN tangents. */
const mergeMeshes = (parts: readonly BlockMesh[]): BlockMesh => {
  if (parts.length === 1) return parts[0]!;
  const verts = parts.reduce((s, p) => s + p.positions.length / 3, 0);
  const anyTangent = parts.some((p) => p.tangents !== null);
  const positions = new Float64Array(verts * 3);
  const normals = new Float64Array(verts * 3);
  const uvs = new Float64Array(verts * 2);
  const uv1 = new Float64Array(verts * 2);
  const tangents = anyTangent ? new Float64Array(verts * 4).fill(NaN) : null;
  const indices = new Uint32Array(parts.reduce((s, p) => s + p.indices.length, 0));
  let [v0, i0] = [0, 0];
  for (const p of parts) {
    positions.set(p.positions, v0 * 3);
    normals.set(p.normals, v0 * 3);
    if (p.uvs.length > 0) uvs.set(p.uvs, v0 * 2);
    if (p.uv1.length > 0) uv1.set(p.uv1, v0 * 2);
    if (tangents && p.tangents) tangents.set(p.tangents, v0 * 4);
    for (let i = 0; i < p.indices.length; i += 1) indices[i0 + i] = p.indices[i]! + v0;
    v0 += p.positions.length / 3;
    i0 += p.indices.length;
  }
  const hasColor = parts.some((p) => p.hasColor);
  return { positions, normals, uvs, uv1, tangents, indices, hasColor };
};

/**
 * Terrain of node `c_{cx}_{cz}_LOD{lod}` in one chunk GLB: every primitive but the water, merged
 * (LOD0 is one atlas primitive; LOD1+ adds the macro-textured tops).
 */
export const chunkTerrainMesh = (glb: Uint8Array, cx: number, cz: number, lod: number) => {
  const { doc, bin } = parseGlb(glb);
  const node = doc.nodes.find((n) => n.name === `c_${cx}_${cz}_LOD${lod}`);
  if (!node || node.mesh === undefined) throw new Error(`missing c_${cx}_${cz}_LOD${lod}`);
  const prims = doc.meshes[node.mesh]!.primitives;
  const isWater = (m: number | undefined) =>
    m !== undefined && doc.materials?.[m]?.name === 'world_water';
  const parts = prims.flatMap((p, i) =>
    isWater(p.material) ? [] : [decodePrimitive(doc, bin, node, i)],
  );
  return mergeMeshes(parts);
};

/** Counts mesh primitives that carry COLOR_0 in one GLB. */
export const countColorPrimitives = (glb: Uint8Array): number => {
  const { doc } = parseGlb(glb);
  let n = 0;
  for (const m of doc.meshes)
    for (const p of m.primitives) if (p.attributes.COLOR_0 !== undefined) n += 1;
  return n;
};

/** Axis-aligned face rectangle recovered from a triangle; `axis` is the constant (normal) axis. */
export interface FaceRect {
  readonly axis: 0 | 1 | 2;
  readonly plane: number;
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly up: boolean;
}

const EPS = 1e-4;

/**
 * Returns the axis-aligned rectangle a triangle belongs to (a right triangle of a split
 * rectangle has that rectangle as its bbox), or null for slanted geometry such as caves.
 */
export const triangleRect = (mesh: BlockMesh, t: number): FaceRect | null => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < 3; k += 1) {
    const v = mesh.indices[t * 3 + k]!;
    for (let c = 0; c < 3; c += 1) {
      const p = mesh.positions[v * 3 + c]!;
      if (p < min[c]!) min[c] = p;
      if (p > max[c]!) max[c] = p;
    }
  }
  const flat = [0, 1, 2].filter((c) => max[c]! - min[c]! < EPS) as (0 | 1 | 2)[];
  if (flat.length !== 1) return null;
  const axis = flat[0]!;
  const n0 = mesh.indices[t * 3]!;
  return {
    axis,
    plane: min[axis]!,
    min,
    max,
    up: axis === 1 && mesh.normals[n0 * 3 + 1]! > 0.5,
  };
};

/** Component vector `i` of an interleaved array with `n` components. */
export const vec = (a: Float64Array, i: number, n: number): number[] =>
  Array.from({ length: n }, (_, c) => a[i * n + c]!);

/** Integer millimetres of a world coordinate (the weld grid). */
export const mm = (v: number): number => Math.round(v * 1000);

/** Welded 1 mm grid key of a world position. */
export const weldKey = (x: number, y: number, z: number): string =>
  `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
