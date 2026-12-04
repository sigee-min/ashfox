/**
 * Test-side reader for world chunk GLBs: decodes each chunk's per-LOD terrain primitive into world
 * space so block-grid gates (worldblock.test.ts) measure the bytes the exporter actually ships.
 */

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
    readonly translation?: readonly number[];
    readonly scale?: readonly number[];
    readonly rotation?: readonly number[];
  }[];
  readonly meshes: readonly {
    readonly primitives: readonly {
      readonly attributes: Readonly<Record<string, number>>;
      readonly indices?: number;
      readonly material?: number;
    }[];
  }[];
  readonly materials?: readonly { readonly name?: string }[];
  readonly accessors: readonly GlbAccessor[];
  readonly bufferViews: readonly {
    readonly byteOffset?: number;
    readonly byteLength: number;
    readonly byteStride?: number;
  }[];
}

/** One decoded triangle mesh in world space (positions already carry the node transform). */
export interface BlockMesh {
  readonly positions: Float64Array;
  readonly normals: Float64Array;
  readonly uvs: Float64Array;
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

const readAccessor = (doc: GlbDoc, bin: DataView, idx: number): Float64Array => {
  const acc = doc.accessors[idx]!;
  const bv = doc.bufferViews[acc.bufferView]!;
  const comps = COMPONENTS[acc.type]!;
  const size = COMPONENT_BYTES[acc.componentType]!;
  const stride = bv.byteStride ?? comps * size;
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const out = new Float64Array(acc.count * comps);
  for (let i = 0; i < acc.count; i += 1) {
    for (let c = 0; c < comps; c += 1) {
      out[i * comps + c] = readComponent(
        bin,
        base + i * stride + c * size,
        acc.componentType,
        acc.normalized === true,
      );
    }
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

const applyNodeTransform = (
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
  const prim = doc.meshes[node.mesh!]!.primitives[primIdx]!;
  const attr = prim.attributes;
  const positions = applyNodeTransform(readAccessor(doc, bin, attr.POSITION!), node);
  return {
    positions,
    normals: readAccessor(doc, bin, attr.NORMAL!),
    uvs:
      attr.TEXCOORD_0 === undefined ? new Float64Array(0) : readAccessor(doc, bin, attr.TEXCOORD_0),
    tangents: attr.TANGENT === undefined ? null : readAccessor(doc, bin, attr.TANGENT),
    indices: Uint32Array.from(readAccessor(doc, bin, prim.indices!)),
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
  const tangents = anyTangent ? new Float64Array(verts * 4).fill(NaN) : null;
  const indices = new Uint32Array(parts.reduce((s, p) => s + p.indices.length, 0));
  let [v0, i0] = [0, 0];
  for (const p of parts) {
    positions.set(p.positions, v0 * 3);
    normals.set(p.normals, v0 * 3);
    if (p.uvs.length > 0) uvs.set(p.uvs, v0 * 2);
    if (tangents && p.tangents) tangents.set(p.tangents, v0 * 4);
    for (let i = 0; i < p.indices.length; i += 1) indices[i0 + i] = p.indices[i]! + v0;
    v0 += p.positions.length / 3;
    i0 += p.indices.length;
  }
  const hasColor = parts.some((p) => p.hasColor);
  return { positions, normals, uvs, tangents, indices, hasColor };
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
