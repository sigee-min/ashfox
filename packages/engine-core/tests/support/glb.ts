/**
 * Canonical test-side GLB oracle independent of production GLB writers/readers.
 * Parses GLB chunks directly, decodes accessors (nonzero byteOffset, stride, all glTF component
 * types, normalization, EXT_meshopt_compression via MeshoptDecoder), and wraps gltf-validator.
 */

import assert from 'node:assert/strict';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { MeshoptDecoder } from 'meshoptimizer';

const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;

export interface GlbAccessor {
  readonly bufferView?: number;
  readonly byteOffset?: number;
  readonly componentType: number;
  readonly normalized?: boolean;
  readonly count: number;
  readonly type: string;
  readonly min?: readonly number[];
  readonly max?: readonly number[];
}

export interface GlbBufferView {
  readonly buffer?: number;
  readonly byteOffset?: number;
  readonly byteLength: number;
  readonly byteStride?: number;
  readonly target?: number;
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
}

export interface GlbNode {
  readonly skin?: number;
  readonly name?: string;
  readonly mesh?: number;
  readonly children?: readonly number[];
  readonly translation?: readonly number[];
  readonly scale?: readonly number[];
  readonly rotation?: readonly number[];
  readonly matrix?: readonly number[];
  readonly extras?: {
    readonly ashfoxRole?: string;
    readonly cullDistanceM?: number;
    readonly castShadowInWorld?: boolean;
    readonly ashfoxTier?: number;
    readonly ashfoxCastShadow?: boolean;
    readonly ashfoxLod?: { readonly distances?: readonly number[]; readonly hysteresis?: number };
  };
  readonly extensions?: {
    readonly EXT_mesh_gpu_instancing?: {
      readonly attributes: { readonly TRANSLATION: number; readonly [key: string]: number };
    };
  };
}

export interface GlbDoc {
  readonly extensionsUsed?: readonly string[];
  readonly extensionsRequired?: readonly string[];
  readonly scenes?: readonly { readonly nodes?: readonly number[] }[];
  readonly nodes: readonly GlbNode[];
  readonly meshes: readonly {
    readonly name?: string;
    readonly extras?: { readonly ashfoxRole?: string };
    readonly primitives: readonly {
      readonly attributes: Readonly<Record<string, number>>;
      readonly indices?: number;
      readonly material?: number;
      readonly mode?: number;
    }[];
  }[];
  readonly materials?: readonly {
    readonly name?: string;
    readonly alphaMode?: string;
    readonly alphaCutoff?: number;
    readonly doubleSided?: boolean;
    readonly emissiveTexture?: { readonly index: number };
    readonly emissiveFactor?: readonly number[];
    readonly normalTexture?: { readonly index: number };
    readonly occlusionTexture?: {
      readonly index: number;
      readonly texCoord?: number;
      readonly strength?: number;
    };
    readonly extras?: {
      readonly ashfoxTerrainArray?: {
        readonly uvScale?: number;
        readonly rects?: readonly (readonly [number, number, number, number])[];
      };
      readonly ashfoxFlora?: { readonly windSway?: boolean };
      readonly ashfoxPane?: true;
      readonly ashfoxBackingRoom?: string;
      readonly ashfoxBlendMode?: string;
      readonly ashfoxWater?: { readonly bodyIndex?: number; readonly flowSpeed?: number };
      readonly pomDepthM?: number;
      readonly ashfoxMaterialEffects?: import('../../../library/sdk/spec/materialEffects').MaterialEffects;
      readonly ashfoxEffect?: { readonly count: number; readonly pixels: readonly number[] };
    };
    readonly extensions?: { readonly KHR_materials_unlit?: unknown };
    readonly pbrMetallicRoughness?: {
      readonly baseColorFactor?: readonly number[];
      readonly baseColorTexture?: {
        readonly index: number;
        readonly extensions?: {
          readonly KHR_texture_transform?: {
            readonly offset?: readonly [number, number];
            readonly scale?: readonly [number, number];
          };
        };
      };
      readonly metallicRoughnessTexture?: { readonly index: number };
    };
  }[];
  readonly textures?: readonly { readonly source?: number; readonly sampler?: number }[];
  readonly images?: readonly {
    readonly uri?: string;
    readonly name?: string;
    readonly bufferView?: number;
  }[];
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
  readonly buffers?: readonly { readonly byteLength: number }[];
  readonly accessors: readonly GlbAccessor[];
  readonly bufferViews: readonly GlbBufferView[];
  readonly skins?: readonly { joints: number[]; inverseBindMatrices: number }[];
}

export interface ParsedGlb<T = GlbDoc> {
  readonly doc: T;
  readonly bin: DataView;
  readonly binBytes: Uint8Array;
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

/** Await before decoding GLBs whose buffer views use EXT_meshopt_compression. */
export const glbDecoderReady: Promise<void> = MeshoptDecoder.ready;

const COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT4: 16,
};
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

export type BufferViewCache = Map<number, { readonly view: DataView; readonly stride?: number }>;

const resolveBufferViewData = (
  doc: Pick<GlbDoc, 'bufferViews'>,
  bin: DataView,
  bvIdx: number,
  cache: BufferViewCache,
): { readonly view: DataView; readonly stride?: number } => {
  const hit = cache.get(bvIdx);
  if (hit) return hit;
  const bv = doc.bufferViews[bvIdx]!;
  const ext = bv.extensions?.EXT_meshopt_compression;
  const res = ext
    ? (() => {
        const src = new Uint8Array(
          bin.buffer,
          bin.byteOffset + (ext.byteOffset ?? 0),
          ext.byteLength,
        );
        const dst = new Uint8Array(ext.count * ext.byteStride);
        MeshoptDecoder.decodeGltfBuffer(dst, ext.count, ext.byteStride, src, ext.mode, ext.filter);
        return {
          view: new DataView(dst.buffer, dst.byteOffset, dst.byteLength),
          stride: ext.byteStride,
        };
      })()
    : {
        view: new DataView(bin.buffer, bin.byteOffset + (bv.byteOffset ?? 0), bv.byteLength),
        stride: bv.byteStride,
      };
  cache.set(bvIdx, res);
  return res;
};

/** Splits a GLB container into its validated JSON document and optional BIN chunk views. */
export const parseGlb = <T = GlbDoc>(glb: Uint8Array): ParsedGlb<T> => {
  assert.ok(glb.byteLength >= 20, 'GLB shorter than header + JSON chunk header');
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  assert.equal(view.getUint32(0, true), GLB_MAGIC, 'GLB magic mismatch');
  assert.equal(view.getUint32(4, true), 2, 'GLB version must be 2');
  const totalLen = view.getUint32(8, true);
  assert.ok(totalLen <= glb.byteLength && totalLen >= 20, 'GLB length out of bounds');
  const jsonLen = view.getUint32(12, true);
  assert.equal(view.getUint32(16, true), GLB_CHUNK_JSON, 'first GLB chunk must be JSON');
  assert.ok(20 + jsonLen <= totalLen, 'GLB JSON chunk out of bounds');
  const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as T;
  const binHeader = 20 + jsonLen;
  if (binHeader + 8 > totalLen) {
    return { doc, bin: new DataView(glb.buffer, glb.byteOffset, 0), binBytes: new Uint8Array(0) };
  }
  const binLen = view.getUint32(binHeader, true);
  assert.equal(view.getUint32(binHeader + 4, true), GLB_CHUNK_BIN, 'second GLB chunk must be BIN');
  const binStart = binHeader + 8;
  assert.ok(binStart + binLen <= totalLen, 'GLB BIN chunk out of bounds');
  return {
    doc,
    bin: new DataView(glb.buffer, glb.byteOffset + binStart, binLen),
    binBytes: glb.subarray(binStart, binStart + binLen),
  };
};

/** Parses and returns only the JSON chunk of a GLB container. */
export const parseGlbJson = <T = GlbDoc>(glb: Uint8Array): T => parseGlb<T>(glb).doc;

/** Reads an accessor as decoded numbers (handling byteOffset, stride, normalization and Meshopt). */
export const readAccessor = (
  doc: Pick<GlbDoc, 'accessors' | 'bufferViews'>,
  bin: DataView,
  idx: number,
  bvCache: BufferViewCache = new Map(),
): Float64Array => {
  const acc = doc.accessors[idx]!;
  const resolved = resolveBufferViewData(doc, bin, acc.bufferView!, bvCache);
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

/** Returns packed accessor element bytes, after Meshopt decompression and without stride padding. */
export const readAccessorBytes = (
  doc: Pick<GlbDoc, 'accessors' | 'bufferViews'>,
  bin: DataView,
  idx: number,
): Uint8Array => {
  const acc = doc.accessors[idx]!;
  const { view, stride } = resolveBufferViewData(doc, bin, acc.bufferView!, new Map());
  const size = COMPONENTS[acc.type]! * COMPONENT_BYTES[acc.componentType]!;
  const src = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  const out = new Uint8Array(acc.count * size);
  for (let i = 0; i < acc.count; i += 1) {
    const offset = (acc.byteOffset ?? 0) + i * (stride ?? size);
    out.set(src.subarray(offset, offset + size), i * size);
  }
  return out;
};

export const applyNodeTransform = (positions: Float64Array, node: GlbNode): Float64Array => {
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
  node: GlbNode,
  primIdx: number,
  rotations: ReadonlyMap<string, Quaternion> = new Map(),
): BlockMesh => {
  const bvCache: BufferViewCache = new Map();
  const prim = doc.meshes[node.mesh!]!.primitives[primIdx]!;
  const attr = prim.attributes;
  const positions = applyNodeTransform(readAccessor(doc, bin, attr.POSITION!, bvCache), node);
  if (node.skin !== undefined) {
    const skin = doc.skins![node.skin]!;
    const binds = readAccessor(doc, bin, skin.inverseBindMatrices, bvCache);
    const ids = readAccessor(doc, bin, attr.JOINTS_0!, bvCache);
    const weights = readAccessor(doc, bin, attr.WEIGHTS_0!, bvCache);
    const world = (i: number): Matrix4 => {
      const n = doc.nodes[i]!,
        parent = doc.nodes.findIndex((p) => p.children?.includes(i));
      const m = new Matrix4().compose(
        new Vector3().fromArray(n.translation ?? [0, 0, 0]),
        rotations.get(n.name!) ?? new Quaternion().fromArray(n.rotation ?? [0, 0, 0, 1]),
        new Vector3().fromArray(n.scale ?? [1, 1, 1]),
      );
      return parent < 0 ? m : world(parent).multiply(m);
    };
    const matrices = skin.joints.map((j, k) =>
      world(j).multiply(new Matrix4().fromArray(binds, k * 16)),
    );
    for (let i = 0; i < positions.length / 3; i++) {
      assert.equal(weights[i * 4], 1);
      new Vector3()
        .fromArray(positions, i * 3)
        .applyMatrix4(matrices[ids[i * 4]!]!)
        .toArray(positions, i * 3);
    }
  }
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

export interface GltfValidatorReport {
  readonly issues: {
    readonly numErrors: number;
    readonly numWarnings: number;
    readonly messages: readonly {
      readonly code?: string;
      readonly severity?: number;
      readonly message?: string;
    }[];
  };
}

export interface GltfValidatorOptions {
  readonly externalResourceFunction?: (uri: string) => Promise<Uint8Array>;
}

export const SELF_CONTAINED_GLB_OPTIONS: GltfValidatorOptions = {
  externalResourceFunction: async () => {
    throw new Error('GLB must be self-contained');
  },
};

const gltfValidator = require('gltf-validator') as {
  validateBytes(data: Uint8Array, options?: GltfValidatorOptions): Promise<GltfValidatorReport>;
};

export const validateGlbBytes = (
  data: Uint8Array,
  options?: GltfValidatorOptions,
): Promise<GltfValidatorReport> => gltfValidator.validateBytes(data, options);

export const assertValidGlb = async (
  data: Uint8Array,
  label: string,
  options?: GltfValidatorOptions & { readonly allowWarnings?: boolean },
): Promise<GltfValidatorReport> => {
  const report = await validateGlbBytes(data, options);
  assert.equal(
    report.issues.numErrors,
    0,
    `${label} gltf-validator errors: ${JSON.stringify(report.issues.messages)}`,
  );
  if (options?.allowWarnings === false) {
    assert.equal(
      report.issues.numWarnings,
      0,
      `${label} gltf-validator warnings: ${JSON.stringify(report.issues.messages)}`,
    );
  }
  return report;
};
