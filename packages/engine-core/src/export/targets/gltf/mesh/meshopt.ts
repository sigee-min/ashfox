import { align4, encodeUtf8 } from '@ashfox/internal-contracts';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { canonicalJsonString } from '../../../../canonicalJson';
import type {
  CompiledGltf,
  GltfAccessor,
  GltfBufferView,
  GltfDocument,
  GltfPrimitive,
} from '../contract';
import { glbByteLength } from './binary';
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
const COMPONENT_COUNTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 } as const;
const componentByteSize = (t: GltfAccessor['componentType']): number =>
  t === 5120 || t === 5121 ? 1 : t === 5122 || t === 5123 ? 2 : 4;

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

interface ViewPayload {
  readonly view: GltfBufferView;
  readonly bytes: Uint8Array;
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

const recordPrimitiveUses = (
  prim: GltfPrimitive,
  accessors: readonly GltfAccessor[],
  uses: Map<number, number>,
): void => {
  const seen = new Set<number>();
  for (const a of Object.values(prim.attributes))
    if (accessors[a]) seen.add(accessors[a].bufferView);
  for (const id of seen) inc(uses, id);
  if (prim.indices !== undefined && accessors[prim.indices])
    inc(uses, accessors[prim.indices]!.bufferView);
};

const recordExternalUses = (
  document: GltfDocument,
  accessors: readonly GltfAccessor[],
  uses: Map<number, number>,
): void => {
  const recordAcc = (id: number | undefined) => {
    if (id !== undefined && accessors[id]) inc(uses, accessors[id].bufferView);
  };
  for (const node of document.nodes) {
    const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
    if (attrs) Object.values(attrs).forEach(recordAcc);
  }
  document.skins?.forEach((s) => recordAcc(s.inverseBindMatrices));
  for (const anim of document.animations ?? []) {
    for (const s of anim.samplers) (recordAcc(s.input), recordAcc(s.output));
  }
  for (const im of document.images ?? []) if ('bufferView' in im) inc(uses, im.bufferView);
};

const viewUses = (
  document: GltfDocument,
  accessors: readonly GltfAccessor[],
): Map<number, number> => {
  const uses = new Map<number, number>();
  recordExternalUses(document, accessors, uses);
  for (const mesh of document.meshes ?? []) {
    for (const prim of mesh.primitives) recordPrimitiveUses(prim, accessors, uses);
  }
  markAliasedViews(document.bufferViews ?? [], uses);
  return uses;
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
  const auxiliary = auxiliaryViews(primitive, accessors, views, position);
  if (
    !auxiliary ||
    !vertexView ||
    !indexView ||
    vertexView.buffer !== 0 ||
    indexView.buffer !== 0 ||
    vertexView.target !== 34962 ||
    indexView.target !== 34963 ||
    (index.byteOffset ?? 0) !== 0 ||
    !canEncodeMeshoptView(
      { mode: 'ATTRIBUTES', count: position.count, byteStride: stride },
      vertexView.byteLength,
    ) ||
    !canEncodeMeshoptView(
      { mode: 'TRIANGLES', count: index.count, byteStride: index.componentType === 5125 ? 4 : 2 },
      indexView.byteLength,
    )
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
  if (!attrsOk) return null;
  return {
    vertexView: position.bufferView,
    auxiliary,
    indexView: index.bufferView,
    vertexCount: position.count,
    vertexStride: stride,
    indexCount: index.count,
    indexComponentType: index.componentType,
  };
};

const reorderCandidates = (document: GltfDocument): ReorderCandidate[] => {
  const { accessors, bufferViews: views } = document;
  if (!accessors || !views) return [];
  const uses = viewUses(document, accessors);
  const candidates: ReorderCandidate[] = [];
  for (const mesh of document.meshes ?? []) {
    for (const primitive of mesh.primitives) {
      const c = primitiveReorderCandidate(primitive, accessors, views);
      if (
        c &&
        uses.get(c.vertexView) === 1 &&
        uses.get(c.indexView) === 1 &&
        [...c.auxiliary.values()].every((id) => uses.get(id) === 1)
      ) {
        candidates.push(c);
      }
    }
  }
  return candidates;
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
  compiled: CompiledGltf,
  candidate: ReorderCandidate,
  original: Uint32Array,
): Uint32Array => {
  const views = compiled.document.bufferViews!;
  const faceView = candidate.auxiliary.get(WORLD_SKY_EDGE_ATTRIBUTE);
  const lightView = candidate.auxiliary.get(WORLD_LIGHT_ST_ATTRIBUTE);
  if (faceView === undefined || lightView === undefined) return original;
  const viewData = (id: number) => {
    const v = views[id]!;
    return new DataView(
      compiled.binary.buffer,
      compiled.binary.byteOffset + (v.byteOffset ?? 0),
      v.byteLength,
    );
  };
  return groupFaceTriangles(original, viewData(faceView), viewData(lightView));
};

const poolableBufferViews = (
  document: GltfDocument,
  payloads: readonly ViewPayload[],
): ReadonlySet<number> => {
  const poolable = new Set<number>();
  if (!document.accessors || payloads.length < 2) return poolable;
  const excluded = new Set(
    (document.images ?? []).flatMap((im) => ('bufferView' in im ? [im.bufferView] : [])),
  );
  for (const skin of document.skins ?? []) {
    if (skin.inverseBindMatrices === undefined) continue;
    const bv = document.accessors[skin.inverseBindMatrices]?.bufferView;
    if (bv !== undefined) excluded.add(bv);
  }
  payloads.forEach(({ view }, i) => {
    if (
      view.buffer === 0 &&
      view.target === undefined &&
      view.byteStride === undefined &&
      view.extensions === undefined &&
      view.byteLength > 0 &&
      !excluded.has(i)
    ) {
      poolable.add(i);
    }
  });
  if (poolable.size < 2) poolable.clear();
  return poolable;
};

const appendPooledViews = (
  document: GltfDocument,
  payloads: readonly ViewPayload[],
  poolable: ReadonlySet<number>,
  bufferViews: GltfBufferView[],
  viewRemap: ReadonlyMap<number, number>,
  append: (bytes: Uint8Array) => number,
): GltfDocument => {
  const pooledIndex = bufferViews.length;
  const offsets = new Map<number, number>();
  let start: number | undefined;
  let end = 0;
  for (const i of poolable) {
    const { bytes } = payloads[i]!;
    const offset = append(bytes);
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

const planMeshoptLayout = (document: GltfDocument, payloads: readonly ViewPayload[]) => {
  const poolable = poolableBufferViews(document, payloads);
  const chunks: { readonly offset: number; readonly bytes: Uint8Array }[] = [];
  let length = 0;
  const append = (bytes: Uint8Array): number => {
    const offset = align4(length);
    chunks.push({ offset, bytes });
    length = offset + bytes.byteLength;
    return offset;
  };
  const bufferViews: GltfBufferView[] = [];
  const viewRemap = new Map<number, number>();
  payloads.forEach(({ view, bytes }, i) => {
    if (poolable.has(i)) return;
    viewRemap.set(i, bufferViews.length);
    const byteOffset = append(bytes);
    const meshopt = view.extensions?.EXT_meshopt_compression;
    bufferViews.push(
      view.buffer === 1 && meshopt
        ? { ...view, extensions: { EXT_meshopt_compression: { ...meshopt, byteOffset } } }
        : { ...view, byteOffset },
    );
  });
  const nextDoc = poolable.size
    ? appendPooledViews(document, payloads, poolable, bufferViews, viewRemap, append)
    : { ...document, bufferViews };
  const assemble = () => {
    const binary = new Uint8Array(length);
    for (const { offset, bytes } of chunks) binary.set(bytes, offset);
    return binary;
  };
  return { document: nextDoc, byteLength: length, assemble };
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
      (a.byteOffset ?? 0) + componentByteSize(a.componentType) * COMPONENT_COUNTS[a.type] <= stride,
  );
  return fits ? { count, byteStride: stride, mode: 'ATTRIBUTES' } : null;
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

const viewBytes = (
  binary: Uint8Array,
  view: GltfBufferView,
  index: number,
  overrides: Overrides,
) => {
  const start = view.byteOffset ?? 0;
  return overrides.get(index) ?? binary.subarray(start, start + view.byteLength);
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

const buildMeshoptPayloads = (
  optimized: CompiledGltf,
  encoded: ReadonlyMap<number, EncodedBufferView>,
  overrides: Overrides,
): ViewPayload[] =>
  optimized.document.bufferViews!.map((view, i): ViewPayload => {
    const comp = encoded.get(i);
    if (!comp)
      return {
        view: { ...view, buffer: 0 },
        bytes: viewBytes(optimized.binary, view, i, overrides),
      };
    const { byteOffset: _omitted, ...rest } = view;
    return {
      bytes: comp.bytes,
      view: {
        ...rest,
        buffer: 1,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteOffset: 0,
            byteLength: comp.bytes.byteLength,
            byteStride: comp.layout.byteStride,
            count: comp.layout.count,
            mode: comp.layout.mode,
          },
        },
      },
    };
  });

const collectEncodedViews = (
  optimized: CompiledGltf,
  overrides: Overrides,
): Map<number, EncodedBufferView> => {
  const triangles = new Set(
    optimized.document.meshes?.flatMap((m) =>
      m.primitives.flatMap((p) => (p.indices === undefined || p.mode !== 4 ? [] : [p.indices])),
    ) ?? [],
  );
  const accessors = new Map<number, Array<[number, GltfAccessor]>>();
  optimized.document.accessors?.forEach((acc, i) => {
    const list = accessors.get(acc.bufferView) ?? [];
    list.push([i, acc]);
    accessors.set(acc.bufferView, list);
  });
  const encoded = new Map<number, EncodedBufferView>();
  optimized.document.bufferViews?.forEach((view, i) => {
    const layout = layoutForBufferView(view, accessors.get(i) ?? [], triangles);
    if (!layout) return;
    const source = viewBytes(optimized.binary, view, i, overrides);
    if (source.byteLength !== view.byteLength || !canEncodeMeshoptView(layout, source.byteLength))
      return;
    const bytes = MeshoptEncoder.encodeGltfBuffer(
      source,
      layout.count,
      layout.byteStride,
      layout.mode,
    );
    if (source.byteLength - bytes.byteLength > EXTENSION_JSON_COST)
      encoded.set(i, { layout, bytes });
  });
  return encoded;
};

/** Encodes eligible buffer views with EXT_meshopt_compression when net GLB size shrinks. */
const encodeMeshoptBufferViews = (
  optimized: CompiledGltf,
  overrides: Overrides = new Map(),
): CompiledGltf => {
  const encoded = collectEncodedViews(optimized, overrides);
  if (!encoded.size) return applyUncompressedOverrides(optimized, overrides);
  const payloads = buildMeshoptPayloads(optimized, encoded, overrides);
  const { document, byteLength, assemble } = planMeshoptLayout(optimized.document, payloads);
  const physical = document.buffers?.[0];
  const candidate: GltfDocument = {
    ...document,
    extensionsUsed: withMeshoptExtension(document.extensionsUsed),
    extensionsRequired: withMeshoptExtension(document.extensionsRequired),
    buffers: [
      { byteLength, ...(physical?.uri ? { uri: physical.uri } : {}) },
      { byteLength: optimized.binary.byteLength },
    ],
  };
  return isSmaller(optimized, candidate, byteLength)
    ? { ...optimized, document: candidate, binary: assemble() }
    : applyUncompressedOverrides(optimized, overrides);
};

const optimizeMeshData = (compiled: CompiledGltf): CompiledGltf => {
  const views = compiled.document.bufferViews!;
  const overrides = new Map<number, Uint8Array>();
  const fits = (id: number) => {
    const v = views[id]!;
    const start = v.byteOffset ?? 0;
    return (
      Number.isSafeInteger(start) &&
      start >= 0 &&
      start + v.byteLength <= compiled.binary.byteLength
    );
  };
  for (const c of reorderCandidates(compiled.document)) {
    if (![c.indexView, c.vertexView, ...c.auxiliary.values()].every(fits)) continue;
    const indexView = views[c.indexView]!;
    const original = readIndices(
      compiled.binary.subarray(
        indexView.byteOffset ?? 0,
        (indexView.byteOffset ?? 0) + indexView.byteLength,
      ),
      c,
    );
    if (!original) return compiled;
    const indices = groupIndices(compiled, c, original);
    const [remap, unique] = MeshoptEncoder.reorderMesh(indices, true, false);
    if (unique !== c.vertexCount || remap.length !== c.vertexCount) continue;
    const reorder = (id: number, stride: number) => {
      const v = views[id]!;
      const off = v.byteOffset ?? 0;
      overrides.set(
        id,
        reorderVertices(
          compiled.binary.subarray(off, off + v.byteLength),
          remap,
          c.vertexCount,
          stride,
        ),
      );
    };
    reorder(c.vertexView, c.vertexStride);
    for (const id of c.auxiliary.values()) reorder(id, views[id]!.byteStride!);
    const target = new Uint8Array(indexView.byteLength);
    writeIndices(target, indices, c.indexComponentType);
    overrides.set(c.indexView, target);
  }
  return encodeMeshoptBufferViews(compiled, overrides);
};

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
  return optimizeMeshData(compiled);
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
  return meshoptInit.encoderReady ? optimizeMeshData(compiled) : compiled;
};
