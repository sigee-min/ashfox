import { encodeUtf8 } from '@ashfox/internal-contracts';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { canonicalJsonString } from '../../../../canonicalJson';
import type {
  CompiledGltf,
  GltfAccessor,
  GltfBufferView,
  GltfDocument,
  GltfPrimitive,
} from '../contract';
import {
  ACCESSOR_COMPONENT_COUNTS,
  componentByteSize,
  createAlignedChunker,
  glbByteLength,
  type AlignedByteChunker,
} from './binary';
import { canEncodeMeshoptView, meshoptDecodedSize, type MeshoptViewSpec } from './meshoptSpec';
import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
} from '../../../../../../../packages/library/sdk/spec/surface';
import {
  WORLD_FACE_EDGE,
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../packages/library/sdk/spec/worldManifest';

export { MAX_DECODED_VIEW_BYTES, meshoptDecodedSize, type MeshoptViewSpec } from './meshoptSpec';

const EXTENSION_JSON_COST = 144;

interface ReorderCandidate {
  vertexView: number;
  auxiliary: ReadonlyMap<string, number>;
  indexView: number;
  vertexCount: number;
  vertexStride: number;
  indexCount: number;
  indexComponentType: 5123 | 5125;
}

interface EncodedBufferView {
  layout: MeshoptViewSpec;
  bytes: Uint8Array;
}

interface DocumentViewIndex {
  readonly uses: ReadonlyMap<number, number>;
  readonly layouts: ReadonlyMap<number, MeshoptViewSpec>;
  readonly poolExcluded: ReadonlySet<number>;
  readonly sliceView: (id: number) => Uint8Array | null;
}

type Overrides = ReadonlyMap<number, Uint8Array>;

const AUX_LAYOUTS = new Map<
  string,
  { componentType: number; byteStride: number; normalized: boolean }
>([
  [
    WORLD_LIGHT_ST_ATTRIBUTE,
    { componentType: 5121, byteStride: WORLD_FACE_EDGE.viewByteStride, normalized: false },
  ],
  [
    WORLD_SKY_EDGE_ATTRIBUTE,
    { componentType: 5121, byteStride: WORLD_FACE_EDGE.viewByteStride, normalized: true },
  ],
  [POM_BOUNDS_ATTRIBUTE, POM_BOUNDS_LAYOUT],
]);

const inc = (counts: Map<number, number>, key: number): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

const markAliasedViews = (views: readonly GltfBufferView[], uses: Map<number, number>): void => {
  const ids = views
    .map((_, id) => id)
    .filter((id) => views[id]!.buffer === 0 && views[id]!.byteLength > 0)
    .sort((a, b) => (views[a]!.byteOffset ?? 0) - (views[b]!.byteOffset ?? 0));
  let [farthest, end] = [-1, 0];
  for (const id of ids) {
    const offset = views[id]!.byteOffset ?? 0;
    if (farthest >= 0 && offset < end) (inc(uses, farthest), inc(uses, id));
    if (offset + views[id]!.byteLength > end)
      [farthest, end] = [id, offset + views[id]!.byteLength];
  }
};

const recordExternalUses = (
  document: GltfDocument,
  accessors: readonly GltfAccessor[],
  uses: Map<number, number>,
  poolExcluded: Set<number>,
): void => {
  const recordAcc = (id: number | undefined, excludePool = false) => {
    const bv = id !== undefined ? accessors[id]?.bufferView : undefined;
    if (bv === undefined) return;
    inc(uses, bv);
    if (excludePool) poolExcluded.add(bv);
  };
  document.nodes.forEach((node) => {
    const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
    if (attrs) Object.values(attrs).forEach((id) => recordAcc(id));
  });
  document.skins?.forEach((s) => recordAcc(s.inverseBindMatrices, true));
  document.animations?.forEach((anim) =>
    anim.samplers.forEach((s) => (recordAcc(s.input), recordAcc(s.output))),
  );
  document.images?.forEach((im) => {
    if ('bufferView' in im) (inc(uses, im.bufferView), poolExcluded.add(im.bufferView));
  });
};

const recordPrimitiveUses = (
  prim: GltfPrimitive,
  accessors: readonly GltfAccessor[],
  uses: Map<number, number>,
  triangleIndexAccessors: Set<number>,
): void => {
  const seen = new Set<number>();
  for (const a of Object.values(prim.attributes)) {
    if (accessors[a]) seen.add(accessors[a].bufferView);
  }
  seen.forEach((id) => inc(uses, id));
  if (prim.indices !== undefined && accessors[prim.indices]) {
    inc(uses, accessors[prim.indices]!.bufferView);
    if (prim.mode === 4) triangleIndexAccessors.add(prim.indices);
  }
};

const makeViewSlicer =
  (views: readonly GltfBufferView[], binary: Uint8Array) =>
  (id: number): Uint8Array | null => {
    const v = views[id];
    const start = v?.byteOffset ?? 0;
    if (!v || !Number.isSafeInteger(start) || start < 0 || start + v.byteLength > binary.byteLength)
      return null;
    return binary.subarray(start, start + v.byteLength);
  };

const layoutForBufferView = (
  view: GltfBufferView,
  accessors: readonly [number, GltfAccessor][],
  triangles: ReadonlySet<number>,
): MeshoptViewSpec | null => {
  if (view.buffer !== 0 || view.byteLength === 0 || accessors.length === 0) return null;
  const count = accessors[0]![1].count;
  if (count === 0 || accessors.some(([, a]) => a.count !== count)) return null;
  if (view.target === 34963) {
    if (accessors.length !== 1) return null;
    const [idx, acc] = accessors[0]!;
    return {
      count,
      byteStride: componentByteSize(acc.componentType),
      mode: triangles.has(idx) ? 'TRIANGLES' : 'INDICES',
    };
  }
  const stride = view.byteStride ?? view.byteLength / count;
  const fits = accessors.every(
    ([, a]) =>
      (a.byteOffset ?? 0) +
        componentByteSize(a.componentType) * ACCESSOR_COMPONENT_COUNTS[a.type] <=
      stride,
  );
  return fits ? { count, byteStride: stride, mode: 'ATTRIBUTES' } : null;
};

const analyzeDocumentViews = ({ document, binary }: CompiledGltf): DocumentViewIndex => {
  const accessors = document.accessors ?? [];
  const views = document.bufferViews ?? [];
  const uses = new Map<number, number>();
  const poolExcluded = new Set<number>();
  const triangleIndexAccessors = new Set<number>();
  const accessorsByView = new Map<number, [number, GltfAccessor][]>();

  accessors.forEach((acc, i) => {
    const list = accessorsByView.get(acc.bufferView);
    if (list) list.push([i, acc]);
    else accessorsByView.set(acc.bufferView, [[i, acc]]);
  });
  recordExternalUses(document, accessors, uses, poolExcluded);
  document.meshes?.forEach((mesh) =>
    mesh.primitives.forEach((prim) =>
      recordPrimitiveUses(prim, accessors, uses, triangleIndexAccessors),
    ),
  );
  markAliasedViews(views, uses);
  const layouts = new Map<number, MeshoptViewSpec>();
  views.forEach((view, i) => {
    const layout = layoutForBufferView(view, accessorsByView.get(i) ?? [], triangleIndexAccessors);
    if (layout && canEncodeMeshoptView(layout, view.byteLength)) layouts.set(i, layout);
  });
  return { uses, layouts, poolExcluded, sliceView: makeViewSlicer(views, binary) };
};

const auxiliaryViews = (
  primitive: GltfPrimitive,
  accessors: readonly GltfAccessor[],
  views: readonly GltfBufferView[],
  position: GltfAccessor,
): Map<string, number> | null => {
  const result = new Map<string, number>();
  for (const [name, layout] of AUX_LAYOUTS) {
    const id = primitive.attributes[name as keyof typeof primitive.attributes];
    if (id === undefined) continue;
    const acc = accessors[id];
    const view = acc ? views[acc.bufferView] : undefined;
    if (
      !acc ||
      acc.bufferView === position.bufferView ||
      acc.type !== 'VEC4' ||
      acc.componentType !== layout.componentType ||
      Boolean(acc.normalized) !== layout.normalized ||
      (acc.byteOffset ?? 0) !== 0 ||
      view?.buffer !== 0 ||
      view.target !== 34962 ||
      view.byteStride !== layout.byteStride ||
      view.byteLength !== position.count * layout.byteStride
    ) {
      return null;
    }
    result.set(name, acc.bufferView);
  }
  return result;
};

const primitiveReorderCandidate = (
  primitive: GltfPrimitive,
  accessors: readonly GltfAccessor[],
  views: readonly GltfBufferView[],
  index: DocumentViewIndex,
): ReorderCandidate | null => {
  if (primitive.mode !== 4 || primitive.indices === undefined) return null;
  const position = accessors[primitive.attributes.POSITION];
  const idx = accessors[primitive.indices];
  if (!position || !idx || (idx.componentType !== 5123 && idx.componentType !== 5125)) return null;
  const vLayout = index.layouts.get(position.bufferView);
  const iLayout = index.layouts.get(idx.bufferView);
  const auxiliary = auxiliaryViews(primitive, accessors, views, position);
  if (
    !auxiliary ||
    vLayout?.mode !== 'ATTRIBUTES' ||
    iLayout?.mode !== 'TRIANGLES' ||
    views[position.bufferView]?.target !== 34962 ||
    views[idx.bufferView]?.target !== 34963 ||
    (idx.byteOffset ?? 0) !== 0 ||
    index.uses.get(position.bufferView) !== 1 ||
    index.uses.get(idx.bufferView) !== 1 ||
    [...auxiliary.values()].some((id) => index.uses.get(id) !== 1)
  ) {
    return null;
  }
  const attrsOk = Object.entries(primitive.attributes).every(([name, accIdx]) => {
    const acc = accessors[accIdx];
    return (
      acc !== undefined &&
      acc.bufferView === (auxiliary.get(name) ?? position.bufferView) &&
      acc.count === position.count
    );
  });
  return attrsOk
    ? {
        vertexView: position.bufferView,
        auxiliary,
        indexView: idx.bufferView,
        vertexCount: position.count,
        vertexStride: vLayout.byteStride,
        indexCount: idx.count,
        indexComponentType: idx.componentType,
      }
    : null;
};

const groupFaceTriangles = (indices: Uint32Array, sky: DataView, light: DataView): Uint32Array => {
  const offsets = new Map<number, { cursor: number }>();
  const buckets = new Array<{ cursor: number }>(indices.length / 3);
  for (let i = 0; i < indices.length; i += 3) {
    const off = indices[i]! * WORLD_FACE_EDGE.viewByteStride + 2;
    const key = sky.getUint16(off, true) | (light.getUint16(off, true) << 16);
    let bucket = offsets.get(key);
    if (!bucket) {
      bucket = { cursor: 0 };
      offsets.set(key, bucket);
    }
    bucket.cursor += 3;
    buckets[i / 3] = bucket;
  }
  if (offsets.size < 2) return indices;
  let start = 0;
  for (const bucket of offsets.values()) {
    const size = bucket.cursor;
    bucket.cursor = start;
    start += size;
  }
  const grouped = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i += 3) {
    const bucket = buckets[i / 3]!;
    grouped[bucket.cursor] = indices[i]!;
    grouped[bucket.cursor + 1] = indices[i + 1]!;
    grouped[bucket.cursor + 2] = indices[i + 2]!;
    bucket.cursor += 3;
  }
  return grouped;
};

const readIndices = (
  source: Uint8Array,
  { indexCount, indexComponentType, vertexCount }: ReorderCandidate,
): Uint32Array | null => {
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const indices = new Uint32Array(indexCount);
  for (let i = 0; i < indexCount; i += 1) {
    const v =
      indexComponentType === 5125 ? view.getUint32(i * 4, true) : view.getUint16(i * 2, true);
    if (v >= vertexCount) return null;
    indices[i] = v;
  }
  return indices;
};

const writeIndices = (
  target: Uint8Array,
  indices: Uint32Array,
  componentType: 5123 | 5125,
): void => {
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  for (let i = 0; i < indices.length; i += 1) {
    if (componentType === 5125) view.setUint32(i * 4, indices[i]!, true);
    else view.setUint16(i * 2, indices[i]!, true);
  }
};

const reorderVertices = (
  src: Uint8Array,
  remap: Uint32Array,
  vertexCount: number,
  stride: number,
): Uint8Array => {
  const out = new Uint8Array(src.byteLength);
  if (stride % 4 === 0 && (src.byteOffset & 3) === 0) {
    const srcW = new Uint32Array(src.buffer, src.byteOffset, src.byteLength >>> 2);
    const dstW = new Uint32Array(out.buffer);
    const ws = stride >>> 2;
    for (let oldV = 0; oldV < vertexCount; oldV += 1) {
      const newV = remap[oldV]!;
      if (newV === 0xffffffff) continue;
      for (let w = 0; w < ws; w += 1) dstW[newV * ws + w] = srcW[oldV * ws + w]!;
    }
    return out;
  }
  for (let oldV = 0; oldV < vertexCount; oldV += 1) {
    const newV = remap[oldV]!;
    if (newV === 0xffffffff) continue;
    for (let b = 0; b < stride; b += 1) out[newV * stride + b] = src[oldV * stride + b]!;
  }
  return out;
};

const groupIndices = (
  sliceView: (id: number) => Uint8Array | null,
  candidate: ReorderCandidate,
  original: Uint32Array,
): Uint32Array => {
  const faceId = candidate.auxiliary.get(WORLD_SKY_EDGE_ATTRIBUTE);
  const lightId = candidate.auxiliary.get(WORLD_LIGHT_ST_ATTRIBUTE);
  if (faceId === undefined || lightId === undefined) return original;
  const toDataView = (id: number) => {
    const bytes = sliceView(id)!;
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  return groupFaceTriangles(original, toDataView(faceId), toDataView(lightId));
};

const findPoolableViews = (
  document: GltfDocument,
  encoded: ReadonlyMap<number, EncodedBufferView>,
  poolExcluded: ReadonlySet<number>,
): ReadonlySet<number> => {
  const views = document.bufferViews!;
  const poolable = new Set<number>();
  if (!document.accessors || views.length < 2) return poolable;
  views.forEach((view, i) => {
    if (
      !encoded.has(i) &&
      view.target === undefined &&
      view.byteStride === undefined &&
      view.extensions === undefined &&
      view.byteLength > 0 &&
      !poolExcluded.has(i)
    ) {
      poolable.add(i);
    }
  });
  if (poolable.size < 2) poolable.clear();
  return poolable;
};

const emitPooledViews = (
  document: GltfDocument,
  poolable: ReadonlySet<number>,
  bufferViews: GltfBufferView[],
  viewRemap: ReadonlyMap<number, number>,
  chunker: AlignedByteChunker,
  rawBytes: (i: number) => Uint8Array,
): GltfDocument => {
  const pooledIndex = bufferViews.length;
  const offsets = new Map<number, number>();
  let start: number | undefined;
  let end = 0;
  for (const i of poolable) {
    const bytes = rawBytes(i);
    const offset = chunker.append(bytes);
    start ??= offset;
    end = offset + bytes.byteLength;
    offsets.set(i, offset - start);
  }
  bufferViews.push({ buffer: 0, byteOffset: start!, byteLength: end - start! });
  const accessors = document.accessors!.map((acc) => {
    const sub = offsets.get(acc.bufferView);
    return sub === undefined
      ? { ...acc, bufferView: viewRemap.get(acc.bufferView)! }
      : { ...acc, bufferView: pooledIndex, byteOffset: (acc.byteOffset ?? 0) + sub };
  });
  const images = document.images?.map((im) =>
    'bufferView' in im ? { ...im, bufferView: viewRemap.get(im.bufferView)! } : im,
  );
  return { ...document, bufferViews, accessors, ...(images ? { images } : {}) };
};

const planMeshoptLayout = (
  optimized: CompiledGltf,
  index: DocumentViewIndex,
  encoded: ReadonlyMap<number, EncodedBufferView>,
  overrides: Overrides,
) => {
  const views = optimized.document.bufferViews!;
  const poolable = findPoolableViews(optimized.document, encoded, index.poolExcluded);
  const chunker = createAlignedChunker();
  const bufferViews: GltfBufferView[] = [];
  const viewRemap = new Map<number, number>();
  const rawBytes = (i: number) => overrides.get(i) ?? index.sliceView(i)!;

  views.forEach((view, i) => {
    if (poolable.has(i)) return;
    viewRemap.set(i, bufferViews.length);
    const comp = encoded.get(i);
    if (!comp) {
      bufferViews.push({ ...view, buffer: 0, byteOffset: chunker.append(rawBytes(i)) });
      return;
    }
    const { byteOffset: _omitted, ...rest } = view;
    bufferViews.push({
      ...rest,
      buffer: 1,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: chunker.append(comp.bytes),
          byteLength: comp.bytes.byteLength,
          byteStride: comp.layout.byteStride,
          count: comp.layout.count,
          mode: comp.layout.mode,
        },
      },
    });
  });

  const document = poolable.size
    ? emitPooledViews(optimized.document, poolable, bufferViews, viewRemap, chunker, rawBytes)
    : { ...optimized.document, bufferViews };
  return { document, chunker };
};

const jsonBytes = (value: object) => encodeUtf8(canonicalJsonString(value)).byteLength;

const isSmaller = (source: CompiledGltf, candidate: GltfDocument, byteLength: number): boolean => {
  const [shared, before, after]: Record<string, unknown>[] = [{}, {}, {}];
  for (const key of Object.keys(source.document) as (keyof GltfDocument)[]) {
    if (source.document[key] === candidate[key]) shared[key] = source.document[key];
    else before[key] = source.document[key];
  }
  for (const key of Object.keys(candidate) as (keyof GltfDocument)[]) {
    if (candidate[key] !== source.document[key]) after[key] = candidate[key];
  }
  const common = jsonBytes(shared) - 1;
  return (
    glbByteLength(common + jsonBytes(after), byteLength) <
    glbByteLength(common + jsonBytes(before), source.binary.byteLength)
  );
};

const applyUncompressedOverrides = (source: CompiledGltf, overrides: Overrides): CompiledGltf => {
  if (!overrides.size) return source;
  const binary = new Uint8Array(source.binary);
  for (const [index, bytes] of overrides) {
    binary.set(bytes, source.document.bufferViews![index]!.byteOffset ?? 0);
  }
  return { ...source, binary };
};

const withMeshoptExtension = (
  values: GltfDocument['extensionsUsed'],
): NonNullable<GltfDocument['extensionsUsed']> => [
  ...new Set([...(values ?? []), 'EXT_meshopt_compression' as const]),
];

const collectEncodedViews = (
  index: DocumentViewIndex,
  overrides: Overrides,
): Map<number, EncodedBufferView> => {
  const encoded = new Map<number, EncodedBufferView>();
  for (const [i, layout] of index.layouts) {
    const source = overrides.get(i) ?? index.sliceView(i);
    if (!source || !canEncodeMeshoptView(layout, source.byteLength)) continue;
    const bytes = MeshoptEncoder.encodeGltfBuffer(
      source,
      layout.count,
      layout.byteStride,
      layout.mode,
    );
    if (source.byteLength - bytes.byteLength > EXTENSION_JSON_COST)
      encoded.set(i, { layout, bytes });
  }
  return encoded;
};

/** Encodes eligible buffer views with EXT_meshopt_compression when net GLB size shrinks. */
const encodeMeshoptBufferViews = (
  optimized: CompiledGltf,
  index: DocumentViewIndex,
  overrides: Overrides,
): CompiledGltf => {
  const encoded = collectEncodedViews(index, overrides);
  if (!encoded.size) return applyUncompressedOverrides(optimized, overrides);
  const { document, chunker } = planMeshoptLayout(optimized, index, encoded, overrides);
  const physical = document.buffers?.[0];
  const candidate: GltfDocument = {
    ...document,
    extensionsUsed: withMeshoptExtension(document.extensionsUsed),
    extensionsRequired: withMeshoptExtension(document.extensionsRequired),
    buffers: [
      { byteLength: chunker.byteLength, ...(physical?.uri ? { uri: physical.uri } : {}) },
      { byteLength: optimized.binary.byteLength },
    ],
  };
  return isSmaller(optimized, candidate, chunker.byteLength)
    ? { ...optimized, document: candidate, binary: chunker.assemble() }
    : applyUncompressedOverrides(optimized, overrides);
};

const reorderPrimitive = (
  c: ReorderCandidate,
  views: readonly GltfBufferView[],
  index: DocumentViewIndex,
  overrides: Map<number, Uint8Array>,
): boolean => {
  const indexSlice = index.sliceView(c.indexView);
  const vertexSlice = index.sliceView(c.vertexView);
  if (!indexSlice || !vertexSlice || [...c.auxiliary.values()].some((id) => !index.sliceView(id)))
    return true;
  const original = readIndices(indexSlice, c);
  if (!original) return false;
  const indices = groupIndices(index.sliceView, c, original);
  const [remap, unique] = MeshoptEncoder.reorderMesh(indices, true, false);
  if (unique !== c.vertexCount || remap.length !== c.vertexCount) return true;
  overrides.set(c.vertexView, reorderVertices(vertexSlice, remap, c.vertexCount, c.vertexStride));
  c.auxiliary.forEach((id) =>
    overrides.set(
      id,
      reorderVertices(index.sliceView(id)!, remap, c.vertexCount, views[id]!.byteStride!),
    ),
  );
  const target = new Uint8Array(indexSlice.byteLength);
  writeIndices(target, indices, c.indexComponentType);
  overrides.set(c.indexView, target);
  return true;
};

const optimizeMeshData = (compiled: CompiledGltf): CompiledGltf => {
  const { accessors, bufferViews: views, meshes } = compiled.document;
  const index = analyzeDocumentViews(compiled);
  const overrides = new Map<number, Uint8Array>();

  for (const mesh of meshes ?? []) {
    for (const primitive of mesh.primitives) {
      const c = primitiveReorderCandidate(primitive, accessors!, views!, index);
      if (c && !reorderPrimitive(c, views!, index, overrides)) return compiled;
    }
  }
  return encodeMeshoptBufferViews(compiled, index, overrides);
};

const meshoptInit = { encoderReady: false, decoderReady: false, promise: Promise.resolve() };
const trackReady = (
  codec: { readonly supported: boolean; readonly ready: Promise<unknown> },
  key: 'encoderReady' | 'decoderReady',
): Promise<void> =>
  codec.supported
    ? codec.ready.then(
        () => {
          meshoptInit[key] = true;
        },
        () => {
          meshoptInit[key] = false;
        },
      )
    : Promise.resolve();
meshoptInit.promise = Promise.all([
  trackReady(MeshoptEncoder, 'encoderReady'),
  trackReady(MeshoptDecoder, 'decoderReady'),
]).then(() => undefined);

/** Awaits Meshopt WASM encoder & decoder initialization so sync GLB builders can run directly. */
export const waitForMeshoptEncoder = (): Promise<void> => meshoptInit.promise;

const probeCodec = (key: 'encoderReady' | 'decoderReady', probe: () => void): boolean => {
  if (meshoptInit[key]) return true;
  try {
    probe();
    meshoptInit[key] = true;
    return true;
  } catch {
    return false;
  }
};

/** Returns whether Meshopt WASM encoder is initialized for synchronous compression. */
export const isMeshoptEncoderReady = (): boolean =>
  MeshoptEncoder.supported &&
  probeCodec('encoderReady', () => {
    MeshoptEncoder.encodeGltfBuffer(new Uint8Array(4), 1, 4, 'ATTRIBUTES');
  });

const isMeshoptDecoderReady = (): boolean =>
  MeshoptDecoder.supported &&
  isMeshoptEncoderReady() &&
  probeCodec('decoderReady', () => {
    const probe = MeshoptEncoder.encodeGltfBuffer(new Uint8Array(4), 1, 4, 'ATTRIBUTES');
    MeshoptDecoder.decodeGltfBuffer(new Uint8Array(4), 1, 4, probe, 'ATTRIBUTES');
  });

/** Decodes an `EXT_meshopt_compression` glTF bufferView slice into raw unpacked bytes. */
export const decodeMeshoptGltfView = (
  compressed: Uint8Array,
  spec: MeshoptViewSpec,
): Uint8Array | null => {
  const size = meshoptDecodedSize(spec);
  if (!size || !compressed.byteLength || !isMeshoptDecoderReady()) return null;
  const decoded = new Uint8Array(size);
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
  if (!canEncodeMeshoptView(spec, raw.byteLength) || !isMeshoptEncoderReady()) return null;
  try {
    return new Uint8Array(
      MeshoptEncoder.encodeGltfBuffer(raw, spec.count, spec.byteStride, spec.mode),
    );
  } catch {
    return null;
  }
};

const canOptimize = (compiled: CompiledGltf): boolean =>
  compiled.binary.byteLength > 0 &&
  Boolean(compiled.document.bufferViews) &&
  Boolean(compiled.document.accessors);

/** Synchronously reorders and compresses eligible buffer views when Meshopt is pre-warmed. */
export const compressGltfWithMeshoptSync = (compiled: CompiledGltf): CompiledGltf =>
  canOptimize(compiled) && isMeshoptEncoderReady() ? optimizeMeshData(compiled) : compiled;

/** Reorders triangle vertex/index streams and compresses eligible glTF buffer views with meshopt. */
export const compressGltfWithMeshopt = async (compiled: CompiledGltf): Promise<CompiledGltf> => {
  if (!canOptimize(compiled) || !MeshoptEncoder.supported) return compiled;
  await waitForMeshoptEncoder();
  return meshoptInit.encoderReady ? optimizeMeshData(compiled) : compiled;
};
