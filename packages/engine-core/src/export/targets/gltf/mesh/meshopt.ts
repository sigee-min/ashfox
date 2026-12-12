import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

import type { CompiledGltf } from '../build';
import type { GltfAccessor, GltfBufferView, GltfDocument } from '../contract';
import {
  encodeMeshoptBufferViews,
  resolveAdditiveTerrainViews,
  type AuxiliaryVertexView,
} from './meshoptEncode';
import {
  WORLD_FACE_EDGE,
  WORLD_FACE_ST_ATTRIBUTE,
  WORLD_LIGHT_BAKE_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../library/sdk/spec/worldManifest';

interface ReorderCandidate {
  faceView: number | undefined;
  vertexView: number;
  extraViews: readonly AuxiliaryVertexView[];
  indexView: number;
  vertexCount: number;
  vertexStride: number;
  indexCount: number;
  indexComponentType: 5123 | 5125;
}

const increment = (counts: Map<number, number>, key: number): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

const isValidReorderLayout = (
  primitive: NonNullable<GltfDocument['meshes']>[number]['primitives'][number],
  position: GltfAccessor,
  index: GltfAccessor,
  vertexView: GltfBufferView | undefined,
  indexView: GltfBufferView | undefined,
  accessors: readonly GltfAccessor[],
  stride: number,
  lightBakeView: number | undefined,
  skyEdgeView: number | undefined,
): boolean => {
  const indexSize = index.componentType === 5125 ? 4 : 2;
  if (
    !vertexView ||
    !indexView ||
    vertexView.buffer !== 0 ||
    indexView.buffer !== 0 ||
    vertexView.target !== 34962 ||
    indexView.target !== 34963
  ) {
    return false;
  }
  if (
    !Number.isSafeInteger(stride) ||
    stride <= 0 ||
    vertexView.byteLength !== position.count * stride ||
    (index.byteOffset ?? 0) !== 0 ||
    indexView.byteLength !== index.count * indexSize
  ) {
    return false;
  }
  return Object.entries(primitive.attributes).every(([name, accessorIndex]) => {
    const accessor = accessors[accessorIndex];
    const expectedView =
      name === WORLD_LIGHT_BAKE_ATTRIBUTE
        ? lightBakeView
        : name === WORLD_SKY_EDGE_ATTRIBUTE || name === WORLD_FACE_ST_ATTRIBUTE
          ? skyEdgeView
          : position.bufferView;
    return (
      accessor !== undefined &&
      accessor.bufferView === expectedView &&
      accessor.count === position.count
    );
  });
};

const primitiveReorderCandidate = (
  primitive: NonNullable<GltfDocument['meshes']>[number]['primitives'][number],
  accessors: readonly GltfAccessor[],
  views: readonly GltfBufferView[],
): ReorderCandidate | null => {
  if (primitive.mode !== 4 || primitive.indices === undefined) return null;
  const position = accessors[primitive.attributes.POSITION];
  const index = accessors[primitive.indices];
  if (!position || !index || (index.componentType !== 5123 && index.componentType !== 5125)) {
    return null;
  }
  const vertexView = views[position.bufferView];
  const indexView = views[index.bufferView];
  const stride =
    vertexView?.byteStride ?? (vertexView ? vertexView.byteLength / position.count : 0);
  const { lightBakeView, skyEdgeView, extraViews } = resolveAdditiveTerrainViews(
    primitive,
    accessors,
    views,
    position,
  );
  if (
    !isValidReorderLayout(
      primitive,
      position,
      index,
      vertexView,
      indexView,
      accessors,
      stride,
      lightBakeView,
      skyEdgeView,
    )
  ) {
    return null;
  }
  return {
    faceView: primitive.attributes[WORLD_FACE_ST_ATTRIBUTE] === undefined ? undefined : skyEdgeView,
    vertexView: position.bufferView,
    extraViews,
    indexView: index.bufferView,
    vertexCount: position.count,
    vertexStride: stride,
    indexCount: index.count,
    indexComponentType: index.componentType,
  };
};

const reorderCandidates = (document: GltfDocument): ReorderCandidate[] => {
  const accessors = document.accessors;
  const views = document.bufferViews;
  if (!accessors || !views) return [];
  const candidates: ReorderCandidate[] = [];
  const vertexUses = new Map<number, number>();
  const indexUses = new Map<number, number>();
  for (const mesh of document.meshes ?? []) {
    for (const primitive of mesh.primitives) {
      const candidate = primitiveReorderCandidate(primitive, accessors, views);
      if (!candidate) continue;
      candidates.push(candidate);
      increment(vertexUses, candidate.vertexView);
      for (const extra of candidate.extraViews) increment(vertexUses, extra.view);
      increment(indexUses, candidate.indexView);
    }
  }
  return candidates.filter(
    ({ vertexView, indexView, extraViews }) =>
      vertexUses.get(vertexView) === 1 &&
      indexUses.get(indexView) === 1 &&
      extraViews.every(({ view }) => vertexUses.get(view) === 1),
  );
};

const readIndices = (
  source: Uint8Array,
  count: number,
  componentType: 5123 | 5125,
): Uint32Array => {
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const indices = new Uint32Array(count);
  if (componentType === 5125) {
    for (let index = 0; index < count; index += 1) {
      indices[index] = view.getUint32(index * 4, true);
    }
  } else {
    for (let index = 0; index < count; index += 1) {
      indices[index] = view.getUint16(index * 2, true);
    }
  }
  return indices;
};

const writeIndices = (
  target: Uint8Array,
  indices: Uint32Array,
  componentType: 5123 | 5125,
): void => {
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  if (componentType === 5125) {
    for (let offset = 0; offset < indices.length; offset += 1) {
      view.setUint32(offset * 4, indices[offset]!, true);
    }
  } else {
    for (let offset = 0; offset < indices.length; offset += 1) {
      view.setUint16(offset * 2, indices[offset]!, true);
    }
  }
};

const reorderVerticesWords = (
  vertexSource: Uint8Array,
  remap: Uint32Array,
  vertexCount: number,
  stride: number,
): Uint8Array => {
  const reordered = new Uint8Array(vertexSource.byteLength);
  const srcWords = new Uint32Array(
    vertexSource.buffer,
    vertexSource.byteOffset,
    vertexSource.byteLength >>> 2,
  );
  const dstWords = new Uint32Array(reordered.buffer);
  const wordStride = stride >>> 2;
  for (let oldVertex = 0; oldVertex < vertexCount; oldVertex += 1) {
    const newVertex = remap[oldVertex]!;
    if (newVertex === 0xffffffff) continue;
    const srcStart = oldVertex * wordStride;
    const dstStart = newVertex * wordStride;
    for (let w = 0; w < wordStride; w += 1) {
      dstWords[dstStart + w] = srcWords[srcStart + w]!;
    }
  }
  return reordered;
};

const reorderVerticesBytes = (
  vertexSource: Uint8Array,
  remap: Uint32Array,
  vertexCount: number,
  stride: number,
): Uint8Array => {
  const reordered = new Uint8Array(vertexSource.byteLength);
  for (let oldVertex = 0; oldVertex < vertexCount; oldVertex += 1) {
    const newVertex = remap[oldVertex]!;
    if (newVertex === 0xffffffff) continue;
    const srcStart = oldVertex * stride;
    const dstStart = newVertex * stride;
    for (let b = 0; b < stride; b += 1) {
      reordered[dstStart + b] = vertexSource[srcStart + b]!;
    }
  }
  return reordered;
};

const reorderVertices = (
  vertexSource: Uint8Array,
  remap: Uint32Array,
  vertexCount: number,
  stride: number,
): Uint8Array =>
  stride % 4 === 0 && (vertexSource.byteOffset & 3) === 0
    ? reorderVerticesWords(vertexSource, remap, vertexCount, stride)
    : reorderVerticesBytes(vertexSource, remap, vertexCount, stride);

const reorderVertexView = (
  source: Uint8Array,
  target: Uint8Array,
  view: GltfBufferView,
  remap: Uint32Array,
  count: number,
  stride: number,
): void => {
  const offset = view.byteOffset ?? 0;
  const bytes = source.subarray(offset, offset + view.byteLength);
  target.set(reorderVertices(bytes, remap, count, stride), offset);
};

const reorderCandidateVertices = (
  source: Uint8Array,
  target: Uint8Array,
  views: readonly GltfBufferView[],
  candidate: ReorderCandidate,
  remap: Uint32Array,
): void => {
  reorderVertexView(
    source,
    target,
    views[candidate.vertexView],
    remap,
    candidate.vertexCount,
    candidate.vertexStride,
  );
  for (const extra of candidate.extraViews) {
    reorderVertexView(
      source,
      target,
      views[extra.view],
      remap,
      candidate.vertexCount,
      extra.stride,
    );
  }
};

// Edge kinds and extents are constant across each face. Bucket whole triangles before the
// cache reorder so meshopt's vertex deltas encode long runs of identical face data. The
// four contiguous bytes span _SKY_EDGE.zw and _FACE_ST, excluding per-corner lighting.
const groupFaceTriangles = (indices: Uint32Array, faces: DataView): Uint32Array => {
  const { viewByteStride, skyEdgeByteOffset } = WORLD_FACE_EDGE;
  const keyAt = (i: number): number =>
    faces.getUint32(indices[i]! * viewByteStride + skyEdgeByteOffset + 2, true);
  const offsets = new Map<number, number>();
  for (let i = 0; i < indices.length; i += 3) {
    const key = keyAt(i);
    offsets.set(key, (offsets.get(key) ?? 0) + 3);
  }
  if (offsets.size < 2) return indices;
  let start = 0;
  for (const [key, size] of offsets) {
    offsets.set(key, start);
    start += size;
  }
  const grouped = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i += 3) {
    const key = keyAt(i);
    const dst = offsets.get(key)!;
    grouped[dst] = indices[i]!;
    grouped[dst + 1] = indices[i + 1]!;
    grouped[dst + 2] = indices[i + 2]!;
    offsets.set(key, dst + 3);
  }
  return grouped;
};

const reorderMeshData = (compiled: CompiledGltf): CompiledGltf => {
  const views = compiled.document.bufferViews;
  if (!views) return compiled;
  let binary: Uint8Array | undefined;
  for (const candidate of reorderCandidates(compiled.document)) {
    const indexView = views[candidate.indexView];
    const indexSource = compiled.binary.subarray(
      indexView.byteOffset ?? 0,
      (indexView.byteOffset ?? 0) + indexView.byteLength,
    );
    const original = readIndices(indexSource, candidate.indexCount, candidate.indexComponentType);
    const face = candidate.faceView === undefined ? undefined : views[candidate.faceView];
    const indices = face
      ? groupFaceTriangles(
          original,
          new DataView(
            compiled.binary.buffer,
            compiled.binary.byteOffset + (face.byteOffset ?? 0),
            face.byteLength,
          ),
        )
      : original;
    const [remap, unique] = MeshoptEncoder.reorderMesh(indices, true, false);
    if (unique !== candidate.vertexCount || remap.length !== candidate.vertexCount) {
      continue;
    }
    binary ??= compiled.binary.slice();
    reorderCandidateVertices(compiled.binary, binary, views, candidate, remap);
    writeIndices(
      binary.subarray(
        indexView.byteOffset ?? 0,
        (indexView.byteOffset ?? 0) + indexView.byteLength,
      ),
      indices,
      candidate.indexComponentType,
    );
  }
  return binary ? { ...compiled, binary } : compiled;
};

/** Descriptor for encoding or decoding a single `EXT_meshopt_compression` bufferView. */
export interface MeshoptViewSpec {
  readonly count: number;
  readonly byteStride: number;
  readonly mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
  readonly filter?: 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL';
}

const meshoptInit: {
  encoderReady: boolean;
  decoderReady: boolean;
  readonly promise: Promise<void>;
} = {
  encoderReady: false,
  decoderReady: false,
  promise: Promise.all([
    MeshoptEncoder.supported
      ? MeshoptEncoder.ready.then(
          () => {
            meshoptInit.encoderReady = true;
          },
          () => {
            meshoptInit.encoderReady = false;
          },
        )
      : Promise.resolve(),
    MeshoptDecoder.supported
      ? MeshoptDecoder.ready.then(
          () => {
            meshoptInit.decoderReady = true;
          },
          () => {
            meshoptInit.decoderReady = false;
          },
        )
      : Promise.resolve(),
  ]).then(() => undefined),
};

/** Awaits Meshopt WASM encoder & decoder initialization so sync GLB builders can run directly. */
export const waitForMeshoptEncoder = (): Promise<void> => meshoptInit.promise;

/** Returns whether Meshopt WASM encoder is initialized for synchronous compression. */
export const isMeshoptEncoderReady = (): boolean => {
  if (meshoptInit.encoderReady) return true;
  if (!MeshoptEncoder.supported) return false;
  try {
    MeshoptEncoder.encodeGltfBuffer(new Uint8Array(4), 1, 4, 'ATTRIBUTES');
    meshoptInit.encoderReady = true;
    return true;
  } catch {
    return false;
  }
};

/** Returns whether Meshopt WASM decoder is initialized for synchronous decompression. */
const isMeshoptDecoderReady = (): boolean => {
  if (meshoptInit.decoderReady) return true;
  if (!MeshoptDecoder.supported || !isMeshoptEncoderReady()) return false;
  try {
    const probe = MeshoptEncoder.encodeGltfBuffer(new Uint8Array(4), 1, 4, 'ATTRIBUTES');
    MeshoptDecoder.decodeGltfBuffer(new Uint8Array(4), 1, 4, probe, 'ATTRIBUTES');
    meshoptInit.decoderReady = true;
    return true;
  } catch {
    return false;
  }
};

/** Decodes an `EXT_meshopt_compression` glTF bufferView slice into raw unpacked bytes. */
export const decodeMeshoptGltfView = (
  compressed: Uint8Array,
  spec: MeshoptViewSpec,
): Uint8Array | null => {
  if (!isMeshoptDecoderReady() || spec.count < 0 || spec.byteStride <= 0) return null;
  const decoded = new Uint8Array(spec.count * spec.byteStride);
  try {
    MeshoptDecoder.decodeGltfBuffer(
      decoded,
      spec.count,
      spec.byteStride,
      compressed,
      spec.mode,
      spec.filter ?? 'NONE',
    );
    return decoded;
  } catch {
    return null;
  }
};

/** Encodes a raw glTF bufferView payload using `EXT_meshopt_compression`. */
export const encodeMeshoptGltfView = (
  raw: Uint8Array,
  spec: MeshoptViewSpec,
): Uint8Array | null => {
  if (!isMeshoptEncoderReady() || spec.count < 0 || spec.byteStride <= 0) return null;
  try {
    return new Uint8Array(
      MeshoptEncoder.encodeGltfBuffer(raw, spec.count, spec.byteStride, spec.mode),
    );
  } catch {
    return null;
  }
};

/** Synchronously reorders and compresses eligible buffer views when Meshopt is pre-warmed. */
export const compressGltfWithMeshoptSync = (compiled: CompiledGltf): CompiledGltf => {
  if (
    compiled.binary.byteLength === 0 ||
    !compiled.document.bufferViews ||
    !compiled.document.accessors ||
    !isMeshoptEncoderReady()
  ) {
    return compiled;
  }
  return encodeMeshoptBufferViews(reorderMeshData(compiled));
};

/** Reorders triangle vertex/index streams and compresses eligible glTF buffer views with meshopt. */
export const compressGltfWithMeshopt = async (compiled: CompiledGltf): Promise<CompiledGltf> => {
  if (
    compiled.binary.byteLength === 0 ||
    !compiled.document.bufferViews ||
    !compiled.document.accessors ||
    !MeshoptEncoder.supported
  ) {
    return compiled;
  }
  await waitForMeshoptEncoder();
  return meshoptInit.encoderReady ? encodeMeshoptBufferViews(reorderMeshData(compiled)) : compiled;
};
