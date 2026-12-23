/**
 * The model of a prop or an actor as a regional world delivers it: its images leave the GLB and
 * become the maps of its materials, and its box is measured from what it draws.
 */
import { MeshoptDecoder } from 'meshoptimizer';
import { decodePngBytesRgba } from '../../../../../audit/raster/pngDecode';
import { multiplyMat4, transformPointMat4, trsMat4, type Mat4 } from '../../../../../math/affine';
import type { GltfMaterial, GltfNode } from '../../contract';
import { encodeGlbContainer, parseGlbContainer } from '../../mesh/glb';
import type { RegionalImage } from './arrays';

interface PackedView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride: number;
  count: number;
  mode: string;
  filter?: string;
}

interface BufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  extensions?: { EXT_meshopt_compression?: PackedView };
}

interface Accessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
  normalized?: boolean;
  min?: number[];
  max?: number[];
}

interface ModelDocument {
  buffers?: { byteLength: number }[];
  bufferViews?: BufferView[];
  accessors?: Accessor[];
  images?: { bufferView?: number }[];
  textures?: { source?: number }[];
  samplers?: unknown[];
  materials?: GltfMaterial[];
  meshes?: {
    primitives: { attributes: { POSITION: number; JOINTS_0?: number; WEIGHTS_0?: number } }[];
  }[];
  nodes?: GltfNode[];
  skins?: { joints: number[]; inverseBindMatrices: number }[];
  scene?: number;
  scenes?: { nodes?: number[] }[];
}

/** The images of one material, by their numbers in the images of the model. */
interface MaterialMaps {
  readonly base: number;
  readonly mr?: number;
  readonly normal?: number;
}

interface ExternalModel {
  readonly glb: Uint8Array;
  readonly images: readonly RegionalImage[];
  /** Entry `i` belongs to material `i` of `glb`. */
  readonly maps: readonly MaterialMaps[];
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
}

/** The maps a material names, refused where the delivery could not say the same. */
const mapsOf = (document: ModelDocument, material: GltfMaterial) => {
  const image = (info: { index: number; texCoord?: number; extensions?: unknown } | undefined) => {
    if (!info) return undefined;
    if (info.texCoord || info.extensions)
      throw new Error(`Material "${material.name}" places a texture by more than TEXCOORD_0`);
    return document.textures![info.index]!.source!;
  };
  const pbr = material.pbrMetallicRoughness;
  const base = image(pbr.baseColorTexture);
  if (base === undefined) throw new Error(`Material "${material.name}" has no base texture`);
  const mr = image(pbr.metallicRoughnessTexture);
  const occlusion = material.occlusionTexture;
  if (occlusion && (image(occlusion) !== mr || (occlusion.strength ?? 1) !== 1))
    throw new Error(`Material "${material.name}" keeps occlusion outside its roughness map`);
  if (material.emissiveTexture && image(material.emissiveTexture) !== base)
    throw new Error(`Material "${material.name}" gives off another image than its base`);
  const normal = image(material.normalTexture);
  if ((material.normalTexture?.scale ?? 1) !== 1)
    throw new Error(`Material "${material.name}" scales its normal map`);
  return { base, ...(mr === undefined ? {} : { mr }), ...(normal === undefined ? {} : { normal }) };
};

/** The binary without the given views, and the views that stay, moved to their new places. */
const compact = (document: ModelDocument, binary: Uint8Array, dropped: ReadonlySet<number>) => {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const move = (range: { buffer: number; byteOffset?: number; byteLength: number }) => {
    if (range.buffer !== 0) return range;
    const from = range.byteOffset ?? 0;
    chunks.push(binary.subarray(from, from + range.byteLength));
    const moved = { ...range, byteOffset: length };
    length += (range.byteLength + 3) & ~3;
    return moved;
  };
  const numbers = new Map<number, number>();
  const bufferViews: BufferView[] = [];
  for (const [at, view] of (document.bufferViews ?? []).entries()) {
    if (dropped.has(at)) continue;
    const packed = view.extensions?.EXT_meshopt_compression;
    numbers.set(
      at,
      bufferViews.push(
        packed
          ? { ...view, extensions: { EXT_meshopt_compression: move(packed) as typeof packed } }
          : (move(view) as BufferView),
      ) - 1,
    );
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += (chunk.length + 3) & ~3;
  }
  return { out, bufferViews, numbers };
};

const COMPONENTS: Readonly<Record<string, number>> = { VEC3: 3, VEC4: 4, MAT4: 16 };
const UNIT: Readonly<Record<number, number>> = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };
const READERS: Readonly<Record<number, [number, (view: DataView, at: number) => number]>> = {
  5120: [1, (view, at) => view.getInt8(at)],
  5121: [1, (view, at) => view.getUint8(at)],
  5122: [2, (view, at) => view.getInt16(at, true)],
  5123: [2, (view, at) => view.getUint16(at, true)],
  5126: [4, (view, at) => view.getFloat32(at, true)],
};

/** The elements of an accessor as numbers. */
const elements = (document: ModelDocument, binary: Uint8Array, index: number): number[][] => {
  const accessor = document.accessors![index]!;
  const view = document.bufferViews![accessor.bufferView!]!;
  const packed = view.extensions?.EXT_meshopt_compression;
  const source = packed ?? view;
  const from = source.byteOffset ?? 0;
  let bytes = binary.subarray(from, from + source.byteLength);
  if (packed) {
    const out = new Uint8Array(packed.count * packed.byteStride);
    const { count, byteStride, mode, filter } = packed;
    MeshoptDecoder.decodeGltfBuffer(out, count, byteStride, bytes, mode, filter);
    bytes = out;
  }
  const [width, read] = READERS[accessor.componentType]!;
  const size = COMPONENTS[accessor.type]!;
  const stride = view.byteStride ?? packed?.byteStride ?? size * width;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const unit = accessor.normalized ? UNIT[accessor.componentType]! : 1;
  return Array.from({ length: accessor.count }, (_, i) =>
    Array.from(
      { length: size },
      (__, c) => read(data, (accessor.byteOffset ?? 0) + i * stride + c * width) / unit,
    ),
  );
};

/** The transform of every node of the scene. */
const worldsOf = (document: ModelDocument): ReadonlyMap<number, Mat4> => {
  const worlds = new Map<number, Mat4>();
  const place = (index: number, parent: Mat4 | null): void => {
    const node = document.nodes![index]!;
    const local = trsMat4(
      node.translation ?? [0, 0, 0],
      node.rotation ?? [0, 0, 0, 1],
      node.scale ?? [1, 1, 1],
    ) as Mat4;
    const world = parent ? (multiplyMat4(parent, local) as Mat4) : local;
    worlds.set(index, world);
    for (const child of node.children ?? []) place(child, world);
  };
  for (const root of document.scenes![document.scene ?? 0]!.nodes ?? []) place(root, null);
  return worlds;
};

/** The corners of the box an accessor states. */
const cornersOf = (accessor: Accessor): [number, number, number][] => {
  const unit = accessor.normalized ? UNIT[accessor.componentType]! : 1;
  return Array.from({ length: 8 }, (_, corner) => {
    const [x, y, z] = [0, 1, 2].map(
      (axis) => (corner & (1 << axis) ? accessor.max! : accessor.min!)[axis]! / unit,
    );
    return [x!, y!, z!];
  });
};

/** Each vertex where its joints put it at rest; the transform of its node does not apply. */
const skinned = (
  document: ModelDocument,
  binary: Uint8Array,
  poses: readonly Mat4[],
  attributes: { POSITION: number; JOINTS_0?: number; WEIGHTS_0?: number },
): number[][] => {
  const joints = elements(document, binary, attributes.JOINTS_0!);
  const weights = elements(document, binary, attributes.WEIGHTS_0!);
  return elements(document, binary, attributes.POSITION).map(([x, y, z], i) => {
    const point = [0, 0, 0];
    for (const [j, weight] of weights[i]!.entries()) {
      if (!weight) continue;
      const moved = transformPointMat4(poses[joints[i]![j]!]!, [x!, y!, z!]);
      for (let axis = 0; axis < 3; axis += 1) point[axis]! += moved[axis]! * weight;
    }
    return point;
  });
};

/** The matrices of the joints of a skin at rest. */
const posesOf = (
  document: ModelDocument,
  binary: Uint8Array,
  { joints, inverseBindMatrices }: { joints: number[]; inverseBindMatrices: number },
  worlds: ReadonlyMap<number, Mat4>,
): Mat4[] => {
  const binds = elements(document, binary, inverseBindMatrices);
  return joints.map((joint, i) => multiplyMat4(worlds.get(joint)!, binds[i]! as Mat4) as Mat4);
};

/** The box of every drawn primitive under the transforms of its nodes and joints, at rest. */
const boundsOf = (document: ModelDocument, binary: Uint8Array): ExternalModel['bounds'] => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const include = (point: readonly number[]): void => {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, point[axis]!);
      max[axis] = Math.max(max[axis]!, point[axis]!);
    }
  };
  const worlds = worldsOf(document);
  for (const [index, world] of worlds) {
    const { mesh, skin } = document.nodes![index]!;
    if (mesh === undefined) continue;
    const poses =
      skin === undefined ? undefined : posesOf(document, binary, document.skins![skin]!, worlds);
    for (const { attributes } of document.meshes![mesh]!.primitives) {
      const points = poses
        ? skinned(document, binary, poses, attributes)
        : cornersOf(document.accessors![attributes.POSITION]!).map((corner) =>
            transformPointMat4(world, corner),
          );
      points.forEach(include);
    }
  }
  return { min, max };
};

export const externalModel = async (bytes: Uint8Array): Promise<ExternalModel> => {
  await MeshoptDecoder.ready;
  const parsed = parseGlbContainer<ModelDocument>(bytes);
  if (!parsed) throw new Error('Not a GLB');
  const document = parsed.gltf;
  const materials = document.materials ?? [];
  const maps = materials.map((material) => mapsOf(document, material));
  const slots = new Map<number, RegionalImage['slot']>();
  const cutoffs = new Map<number, number>();
  for (const [at, { base, mr, normal }] of maps.entries()) {
    slots.set(base, 'base');
    if (mr !== undefined) slots.set(mr, 'mr');
    if (normal !== undefined) slots.set(normal, 'normal');
    const { alphaMode, alphaCutoff = 0.5 } = materials[at]!;
    if (alphaMode === 'MASK') cutoffs.set(base, alphaCutoff);
  }
  const views = (document.images ?? []).map((image) => image.bufferView!);
  const images = views.map((at, number): RegionalImage => {
    const view = document.bufferViews![at]!;
    const from = view.byteOffset ?? 0;
    const png = decodePngBytesRgba(parsed.binChunk.subarray(from, from + view.byteLength));
    if (!png) throw new Error('A model image is not a PNG');
    const { width, height, rgba } = png;
    const cutoff = cutoffs.get(number);
    return {
      slot: slots.get(number) ?? 'base',
      width,
      height,
      layers: [rgba],
      ...(cutoff === undefined ? {} : { cutoffs: [cutoff] }),
    };
  });
  const { out, bufferViews, numbers } = compact(document, parsed.binChunk, new Set(views));
  const { images: _images, textures, samplers, ...rest } = document;
  const stripped: ModelDocument = {
    ...rest,
    ...(rest.buffers
      ? { buffers: [{ ...rest.buffers[0]!, byteLength: out.length }, ...rest.buffers.slice(1)] }
      : {}),
    bufferViews,
    accessors: (document.accessors ?? []).map((accessor) =>
      accessor.bufferView === undefined
        ? accessor
        : { ...accessor, bufferView: numbers.get(accessor.bufferView)! },
    ),
    materials: materials.map(
      ({ normalTexture, occlusionTexture, emissiveTexture, pbrMetallicRoughness, ...material }) => {
        const { baseColorTexture, metallicRoughnessTexture, ...factors } = pbrMetallicRoughness;
        return { ...material, pbrMetallicRoughness: factors } as GltfMaterial;
      },
    ),
  };
  return {
    glb: encodeGlbContainer(stripped, out),
    images,
    maps,
    bounds: boundsOf(document, parsed.binChunk),
  };
};
