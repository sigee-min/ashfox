import { encodeUtf8 } from '@ashfox/internal-contracts';
import { CHANNEL_ENTRY_ATTRIBUTE } from '../../../../../../library/sdk/spec/channels';
import { TRIANGLE_OWNERS, type TriangleOwners } from '../contract';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { canonicalJsonString } from '../../../../canonicalJson';
import type {
  CompiledGltf,
  GltfAccessor,
  GltfBufferView,
  GltfDocument,
  GltfPrimitive,
} from '../contract';
import { accessorByteSize, componentByteSize, createAlignedChunker, glbByteLength } from './binary';
import { canEncodeMeshoptView, meshoptDecodedSize, type MeshoptViewSpec } from './meshoptSpec';
import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
  POM_BOUNDS_REPEAT_LAYOUT,
} from '../../../../../../../packages/library/sdk/spec/surface';
import {
  WORLD_FACE_EDGE,
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../packages/library/sdk/spec/lightBake';

export { MAX_DECODED_VIEW_BYTES, meshoptDecodedSize, type MeshoptViewSpec } from './meshoptSpec';

const EXTENSION_JSON_COST = 144;

interface ReorderCandidate {
  vertexView: ViewPlan;
  auxiliary: ReadonlyMap<string, ViewPlan>;
  indexView: ViewPlan;
  vertexCount: number;
  vertexStride: number;
  indexCount: number;
  indexComponentType: 5123 | 5125;
}

interface ViewPlan {
  readonly view: GltfBufferView;
  readonly accessors: GltfAccessor[];
  readonly bytes: Uint8Array | null;
  uses: number;
  triangles: boolean;
  poolable: boolean;
  layout?: MeshoptViewSpec;
  reordered?: Uint8Array;
  encoded?: Uint8Array;
  outputView?: number;
  poolOffset?: number;
}

const AUX_LAYOUTS = new Map<
  string,
  readonly { componentType: number; byteStride: number; normalized: boolean }[]
>([
  [
    WORLD_LIGHT_ST_ATTRIBUTE,
    [{ componentType: 5121, byteStride: WORLD_FACE_EDGE.viewByteStride, normalized: false }],
  ],
  [
    WORLD_SKY_EDGE_ATTRIBUTE,
    [{ componentType: 5121, byteStride: WORLD_FACE_EDGE.viewByteStride, normalized: true }],
  ],
  [POM_BOUNDS_ATTRIBUTE, [POM_BOUNDS_LAYOUT, POM_BOUNDS_REPEAT_LAYOUT]],
  [CHANNEL_ENTRY_ATTRIBUTE, [{ componentType: 5121, byteStride: 4, normalized: false }]],
]);

const layoutForBufferView = ({ view, accessors, triangles }: ViewPlan): MeshoptViewSpec | null => {
  const first = accessors[0];
  if (!first || view.buffer !== 0) return null;
  const { count } = first;
  if (view.target === 34963) {
    if (accessors.length !== 1) return null;
    return {
      count,
      byteStride: componentByteSize(first.componentType),
      mode: triangles ? 'TRIANGLES' : 'INDICES',
    };
  }
  const byteStride = view.byteStride ?? view.byteLength / count;
  const fits = accessors.every(
    (a) =>
      a.count === count &&
      (a.byteOffset ?? 0) + accessorByteSize(a.type, a.componentType) <= byteStride,
  );
  return fits ? { count, byteStride, mode: 'ATTRIBUTES' } : null;
};

const markAliasedViews = (views: readonly GltfBufferView[], inc: (k: number) => void): void => {
  const ids = views
    .map((_, id) => id)
    .filter((id) => views[id]!.buffer === 0 && views[id]!.byteLength > 0)
    .sort((a, b) => (views[a]!.byteOffset ?? 0) - (views[b]!.byteOffset ?? 0));
  let [farthest, end] = [-1, 0];
  for (const id of ids) {
    const offset = views[id]!.byteOffset ?? 0;
    if (farthest >= 0 && offset < end) (inc(farthest), inc(id));
    if (offset + views[id]!.byteLength > end)
      [farthest, end] = [id, offset + views[id]!.byteLength];
  }
};

const createViewPlan = (view: GltfBufferView, binary: Uint8Array): ViewPlan => {
  const start = view.byteOffset ?? 0;
  const end = start + view.byteLength;
  return {
    view,
    accessors: [],
    uses: 0,
    triangles: false,
    bytes:
      Number.isSafeInteger(start) && start >= 0 && end <= binary.byteLength
        ? binary.subarray(start, end)
        : null,
    poolable:
      view.target === undefined &&
      view.byteStride === undefined &&
      view.extensions === undefined &&
      view.byteLength > 0,
  };
};

const recordMeshUses = (
  document: GltfDocument,
  accessors: readonly GltfAccessor[],
  use: (id: number) => ViewPlan | undefined,
) => {
  for (const mesh of document.meshes ?? []) {
    for (const prim of mesh.primitives) {
      const seen = new Set<number>();
      for (const a of Object.values(prim.attributes))
        if (accessors[a]) seen.add(accessors[a].bufferView);
      seen.forEach((id) => use(id));
      const acc = prim.indices === undefined ? undefined : accessors[prim.indices];
      const indices = acc && use(acc.bufferView);
      if (indices && prim.mode === 4) indices.triangles = true;
    }
  }
};

const analyzeDocumentViews = ({ document, binary }: CompiledGltf): ViewPlan[] => {
  const accessors = document.accessors ?? [];
  const views = document.bufferViews ?? [];
  const plans = views.map((view) => createViewPlan(view, binary));
  for (const acc of accessors) plans[acc.bufferView]?.accessors.push(acc);
  const use = (id: number, excludePool = false) => {
    const plan = plans[id];
    if (!plan) return;
    plan.uses++;
    if (excludePool) plan.poolable = false;
    return plan;
  };
  const recordAcc = (id: number | undefined, excludePool = false) => {
    const acc = id === undefined ? undefined : accessors[id];
    if (acc) return use(acc.bufferView, excludePool);
  };
  for (const node of document.nodes) {
    const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
    if (attrs) Object.values(attrs).forEach((id) => recordAcc(id));
  }
  document.skins?.forEach((s) => recordAcc(s.inverseBindMatrices, true));
  document.animations?.forEach((a) =>
    a.samplers.forEach((s) => (recordAcc(s.input), recordAcc(s.output))),
  );
  document.images?.forEach((im) => {
    if ('bufferView' in im) use(im.bufferView, true);
  });
  recordMeshUses(document, accessors, use);
  markAliasedViews(views, use);
  for (const plan of plans) {
    const layout = layoutForBufferView(plan);
    if (layout && canEncodeMeshoptView(layout, plan.view.byteLength)) plan.layout = layout;
  }
  return plans;
};

const auxiliaryViews = (
  primitive: GltfPrimitive,
  accessors: readonly GltfAccessor[],
  plans: readonly ViewPlan[],
  position: GltfAccessor,
): Map<string, ViewPlan> | null => {
  const result = new Map<string, ViewPlan>();
  for (const [name, id] of Object.entries(primitive.attributes)) {
    const acc = accessors[id];
    if (!acc || acc.count !== position.count) return null;
    const layouts = AUX_LAYOUTS.get(name);
    if (!layouts) {
      if (acc.bufferView !== position.bufferView) return null;
      continue;
    }
    const plan = plans[acc.bufferView];
    const layout = layouts.find((entry) => entry.componentType === acc.componentType);
    if (
      !layout ||
      plan?.uses !== 1 ||
      !plan.bytes ||
      acc.bufferView === position.bufferView ||
      acc.type !== 'VEC4' ||
      Boolean(acc.normalized) !== layout.normalized ||
      (acc.byteOffset ?? 0) !== 0 ||
      plan.view.buffer !== 0 ||
      plan.view.target !== 34962 ||
      plan.view.byteStride !== layout.byteStride ||
      plan.view.byteLength !== position.count * layout.byteStride
    )
      return null;
    result.set(name, plan);
  }
  return result;
};

const primitiveReorderCandidate = (
  primitive: GltfPrimitive,
  accessors: readonly GltfAccessor[],
  plans: readonly ViewPlan[],
): ReorderCandidate | null => {
  if (primitive.mode !== 4 || primitive.indices === undefined) return null;
  const position = accessors[primitive.attributes.POSITION];
  const idx = accessors[primitive.indices];
  if (!position || !idx || (idx.componentType !== 5123 && idx.componentType !== 5125)) return null;
  const vertices = plans[position.bufferView];
  const indices = plans[idx.bufferView];
  if (
    vertices?.layout?.mode !== 'ATTRIBUTES' ||
    indices?.layout?.mode !== 'TRIANGLES' ||
    vertices.view.target !== 34962 ||
    (idx.byteOffset ?? 0) !== 0 ||
    vertices.uses !== 1 ||
    indices.uses !== 1 ||
    !vertices.bytes ||
    !indices.bytes
  )
    return null;
  const auxiliary = auxiliaryViews(primitive, accessors, plans, position);
  return (
    auxiliary && {
      vertexView: vertices,
      auxiliary,
      indexView: indices,
      vertexCount: position.count,
      vertexStride: vertices.layout.byteStride,
      indexCount: idx.count,
      indexComponentType: idx.componentType,
    }
  );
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

const planMeshoptLayout = (optimized: CompiledGltf, plans: readonly ViewPlan[]) => {
  const poolable = plans.filter((p) => p.poolable);
  const pooledAccessors = poolable.length >= 2 ? optimized.document.accessors : undefined;
  const chunker = createAlignedChunker();
  const bufferViews: GltfBufferView[] = [];
  plans.forEach((plan) => {
    const { view, encoded, layout, reordered, bytes } = plan;
    if (pooledAccessors && plan.poolable) return;
    plan.outputView = bufferViews.length;
    if (!encoded) {
      bufferViews.push({ ...view, buffer: 0, byteOffset: chunker.append(reordered ?? bytes!) });
      return;
    }
    const { byteOffset: _omitted, ...rest } = view;
    bufferViews.push({
      ...rest,
      buffer: 1,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: chunker.append(encoded),
          byteLength: encoded.byteLength,
          byteStride: layout!.byteStride,
          count: layout!.count,
          mode: layout!.mode,
        },
      },
    });
  });

  if (!pooledAccessors) return { document: { ...optimized.document, bufferViews }, chunker };
  const pooledIndex = bufferViews.length;
  let start: number | undefined;
  let end = 0;
  for (const plan of poolable) {
    const bytes = plan.reordered ?? plan.bytes!;
    const offset = chunker.append(bytes);
    start ??= offset;
    end = offset + bytes.byteLength;
    plan.poolOffset = offset - start;
  }
  bufferViews.push({ buffer: 0, byteOffset: start!, byteLength: end - start! });
  const accessors = pooledAccessors.map((acc) => {
    const plan = plans[acc.bufferView];
    const sub = plan?.poolOffset;
    return sub === undefined
      ? { ...acc, bufferView: plan?.outputView! }
      : { ...acc, bufferView: pooledIndex, byteOffset: (acc.byteOffset ?? 0) + sub };
  });
  const images = optimized.document.images?.map((im) =>
    'bufferView' in im ? { ...im, bufferView: plans[im.bufferView]?.outputView! } : im,
  );
  return {
    document: { ...optimized.document, bufferViews, accessors, ...(images ? { images } : {}) },
    chunker,
  };
};

const isSmaller = (source: CompiledGltf, candidate: GltfDocument, byteLength: number): boolean => {
  const [shared, before, after]: Record<string, unknown>[] = [{}, {}, {}];
  for (const key of Object.keys(source.document) as (keyof GltfDocument)[]) {
    if (source.document[key] === candidate[key]) shared[key] = source.document[key];
    else before[key] = source.document[key];
  }
  for (const key of Object.keys(candidate) as (keyof GltfDocument)[]) {
    if (candidate[key] !== source.document[key]) after[key] = candidate[key];
  }
  const jLen = (v: object) => encodeUtf8(canonicalJsonString(v)).byteLength;
  const common = jLen(shared) - 1;
  return (
    glbByteLength(common + jLen(after), byteLength) <
    glbByteLength(common + jLen(before), source.binary.byteLength)
  );
};

const applyUncompressedOverrides = (
  source: CompiledGltf,
  plans: readonly ViewPlan[],
): CompiledGltf => {
  let binary: Uint8Array | undefined;
  for (const { view, reordered } of plans) {
    if (!reordered) continue;
    binary ??= new Uint8Array(source.binary);
    binary.set(reordered, view.byteOffset ?? 0);
  }
  return binary ? { ...source, binary } : source;
};

const encodeMeshoptBufferViews = (
  optimized: CompiledGltf,
  plans: readonly ViewPlan[],
  required = false,
): CompiledGltf => {
  let best: { plan: ViewPlan; saving: number; bytes: Uint8Array } | undefined;
  let encoded = false;
  for (const plan of plans) {
    const { layout } = plan;
    const source = plan.reordered ?? plan.bytes;
    if (!source || !layout) continue;
    const bytes = MeshoptEncoder.encodeGltfBuffer(
      source,
      layout.count,
      layout.byteStride,
      layout.mode,
    );
    const saving = source.byteLength - bytes.byteLength;
    if (saving > EXTENSION_JSON_COST) {
      plan.poolable = false;
      plan.encoded = bytes;
      encoded = true;
    } else if (required && (!best || saving > best.saving)) best = { plan, saving, bytes };
  }
  if (!encoded) {
    if (!required) return applyUncompressedOverrides(optimized, plans);
    if (!best) throw new Error('No encodable view in regional mesh');
    best.plan.poolable = false;
    best.plan.encoded = best.bytes;
  }
  const { document, chunker } = planMeshoptLayout(optimized, plans);
  const physical = document.buffers?.[0];
  const withExt = (v: GltfDocument['extensionsUsed']) => [
    ...new Set([...(v ?? []), 'EXT_meshopt_compression' as const]),
  ];
  const candidate: GltfDocument = {
    ...document,
    extensionsUsed: withExt(document.extensionsUsed),
    extensionsRequired: withExt(document.extensionsRequired),
    buffers: [
      { byteLength: chunker.byteLength, ...(physical?.uri ? { uri: physical.uri } : {}) },
      { byteLength: optimized.binary.byteLength },
    ],
  };
  return required || isSmaller(optimized, candidate, chunker.byteLength)
    ? { ...optimized, document: candidate, binary: chunker.assemble() }
    : applyUncompressedOverrides(optimized, plans);
};

/** Pack an already optimized model without reordering its vertices or placement runs. */
export const requireMeshopt = (compiled: CompiledGltf): CompiledGltf => {
  assertMeshoptEncoderReady();
  return encodeMeshoptBufferViews(compiled, analyzeDocumentViews(compiled), true);
};

/** Track only labelled triangles. The encoder permutes triangles and renumbers vertices. */
const reorderOwners = (
  owners: TriangleOwners,
  before: Uint32Array,
  after: Uint32Array,
  remap: Uint32Array,
) => {
  const labelled = new Map<string, TriangleOwners>();
  const key = (a: number, b: number, c: number) => a + ',' + b + ',' + c;
  owners.forEach((owner, t) => {
    if (!owner) return;
    const i = 3 * t;
    const id = key(remap[before[i]!]!, remap[before[i + 1]!]!, remap[before[i + 2]!]!);
    const group = labelled.get(id);
    if (!group) labelled.set(id, [owner]);
    else if (owner.trim && !owner.key && group[0]?.trim && !group[0].key) group.push(owner);
    else throw new Error('Ambiguous emitter triangle ' + owner.key);
  });
  owners.length = 0;
  let pending = labelled.size;
  for (let i = 0; i < after.length; i += 3) {
    const id = key(after[i]!, after[i + 1]!, after[i + 2]!);
    const group = labelled.get(id);
    if (!group) continue;
    const owner = group.pop();
    if (!owner) throw new Error('Indistinguishable emitter triangle ' + id);
    owners[i / 3] = owner;
    if (!group.length) pending--;
  }
  if (pending) throw new Error('Lost emitter triangles during packing');
};

const reorderPrimitive = (owners: TriangleOwners | undefined, c: ReorderCandidate): boolean => {
  const indexSlice = c.indexView.bytes!;
  const idxView = new DataView(indexSlice.buffer, indexSlice.byteOffset, indexSlice.byteLength);
  const original = new Uint32Array(c.indexCount);
  for (let i = 0; i < c.indexCount; i += 1) {
    const v =
      c.indexComponentType === 5125
        ? idxView.getUint32(i * 4, true)
        : idxView.getUint16(i * 2, true);
    if (v >= c.vertexCount) {
      const owner = owners?.[Math.floor(i / 3)];
      if (owner) throw new Error('Invalid primitive index for emitter ' + owner.key);
      return false;
    }
    original[i] = v;
  }
  const sky = c.auxiliary.get(WORLD_SKY_EDGE_ATTRIBUTE);
  const light = c.auxiliary.get(WORLD_LIGHT_ST_ATTRIBUTE);
  const toView = (plan: ViewPlan) => {
    const b = plan.bytes!;
    return new DataView(b.buffer, b.byteOffset, b.byteLength);
  };
  const grouped =
    sky !== undefined && light !== undefined
      ? groupFaceTriangles(original, toView(sky), toView(light))
      : original;
  const indices = owners && grouped === original ? original.slice() : grouped;
  const [remap, unique] = MeshoptEncoder.reorderMesh(indices, true, false);
  if (unique !== c.vertexCount || remap.length !== c.vertexCount) return true;
  if (owners) reorderOwners(owners, original, indices, remap);
  const reorder = (plan: ViewPlan, stride: number) => {
    plan.reordered = reorderVertices(plan.bytes!, remap, c.vertexCount, stride);
  };
  reorder(c.vertexView, c.vertexStride);
  c.auxiliary.forEach((plan) => reorder(plan, plan.view.byteStride!));
  const target = new Uint8Array(indexSlice.byteLength);
  const outView = new DataView(target.buffer);
  for (let i = 0; i < indices.length; i += 1) {
    if (c.indexComponentType === 5125) outView.setUint32(i * 4, indices[i]!, true);
    else outView.setUint16(i * 2, indices[i]!, true);
  }
  c.indexView.reordered = target;
  return true;
};

const optimizeMeshData = (compiled: CompiledGltf): CompiledGltf => {
  const { accessors, meshes } = compiled.document;
  const plans = analyzeDocumentViews(compiled);
  // A later invalid index discards every override, including earlier triangle permutations.
  const labels = new Map<GltfPrimitive, TriangleOwners>();

  for (const mesh of meshes ?? []) {
    for (const primitive of mesh.primitives) {
      const c = primitiveReorderCandidate(primitive, accessors!, plans);
      if (!c) continue;
      const owners = primitive[TRIANGLE_OWNERS]?.slice();
      if (!reorderPrimitive(owners, c)) return compiled;
      if (owners) labels.set(primitive, owners);
    }
  }
  const packed = encodeMeshoptBufferViews(compiled, plans);
  for (const [primitive, owners] of labels) primitive[TRIANGLE_OWNERS] = owners;
  return packed;
};

const meshoptInit: {
  encoderReady: boolean;
  decoderReady: boolean;
  encoderRef: Promise<unknown> | undefined;
  decoderRef: Promise<unknown> | undefined;
  encoderSupported: boolean;
  decoderSupported: boolean;
  promise: Promise<void> | undefined;
} = {
  encoderReady: false,
  decoderReady: false,
  encoderRef: undefined,
  decoderRef: undefined,
  encoderSupported: MeshoptEncoder.supported,
  decoderSupported: MeshoptDecoder.supported,
  promise: undefined,
};

const codecError = (name: string, cause: unknown): Error =>
  new Error(
    `Meshopt ${name} unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause instanceof Error ? { cause } : undefined,
  );

const trackReady = (
  name: string,
  codec: { readonly supported: boolean; readonly ready: Promise<unknown> },
  key: 'encoderReady' | 'decoderReady',
  refKey: 'encoderRef' | 'decoderRef',
): Promise<void> => {
  const readyRef = codec.ready;
  if (!codec.supported) {
    meshoptInit[key] = false;
    return Promise.reject(codecError(name, 'unsupported'));
  }
  return readyRef.then(
    () => {
      if (meshoptInit[refKey] === readyRef) meshoptInit[key] = true;
    },
    (cause) => {
      if (meshoptInit[refKey] === readyRef) meshoptInit[key] = false;
      throw codecError(name, cause);
    },
  );
};

/** Awaits Meshopt WASM encoder & decoder initialization, rejecting if either is unavailable. */
export const waitForMeshoptEncoder = (): Promise<void> => {
  if (
    !meshoptInit.promise ||
    meshoptInit.encoderRef !== MeshoptEncoder.ready ||
    meshoptInit.decoderRef !== MeshoptDecoder.ready ||
    meshoptInit.encoderSupported !== MeshoptEncoder.supported ||
    meshoptInit.decoderSupported !== MeshoptDecoder.supported
  ) {
    meshoptInit.encoderReady = false;
    meshoptInit.decoderReady = false;
    meshoptInit.encoderRef = MeshoptEncoder.ready;
    meshoptInit.decoderRef = MeshoptDecoder.ready;
    meshoptInit.encoderSupported = MeshoptEncoder.supported;
    meshoptInit.decoderSupported = MeshoptDecoder.supported;
    meshoptInit.promise = Promise.all([
      trackReady('encoder', MeshoptEncoder, 'encoderReady', 'encoderRef'),
      trackReady('decoder', MeshoptDecoder, 'decoderReady', 'decoderRef'),
    ]).then(() => undefined);
  }
  return meshoptInit.promise;
};

const probeCodec = (
  key: 'encoderReady' | 'decoderReady',
  refKey: 'encoderRef' | 'decoderRef',
  codecReady: Promise<unknown>,
  probe: () => void,
): boolean => {
  if (meshoptInit[key] && meshoptInit[refKey] === codecReady) return true;
  if (meshoptInit[refKey] !== undefined) return false;
  try {
    probe();
    meshoptInit[key] = true;
    meshoptInit[refKey] = codecReady;
    return true;
  } catch {
    return false;
  }
};

/** Returns whether Meshopt WASM encoder is initialized for synchronous compression. */
const isMeshoptEncoderReady = (): boolean =>
  MeshoptEncoder.supported &&
  probeCodec('encoderReady', 'encoderRef', MeshoptEncoder.ready, () => {
    MeshoptEncoder.encodeGltfBuffer(new Uint8Array(4), 1, 4, 'ATTRIBUTES');
  });

const isMeshoptDecoderReady = (): boolean =>
  MeshoptDecoder.supported &&
  isMeshoptEncoderReady() &&
  probeCodec('decoderReady', 'decoderRef', MeshoptDecoder.ready, () => {
    const probe = MeshoptEncoder.encodeGltfBuffer(new Uint8Array(4), 1, 4, 'ATTRIBUTES');
    MeshoptDecoder.decodeGltfBuffer(new Uint8Array(4), 1, 4, probe, 'ATTRIBUTES');
  });

const assertMeshoptEncoderReady = (): void => {
  if (!MeshoptEncoder.supported) throw codecError('encoder', 'unsupported');
  if (!isMeshoptEncoderReady()) {
    throw new Error(
      'Meshopt encoder is not ready; await waitForMeshoptEncoder() before exporting GLB.',
    );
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

const canOptimize = (compiled: CompiledGltf): boolean =>
  compiled.binary.byteLength > 0 &&
  Boolean(compiled.document.bufferViews) &&
  Boolean(compiled.document.accessors);

/** Synchronously reorders and compresses eligible buffer views when Meshopt is ready. */
export const compressGltfWithMeshoptSync = (compiled: CompiledGltf): CompiledGltf => {
  if (!canOptimize(compiled)) return compiled;
  assertMeshoptEncoderReady();
  return optimizeMeshData(compiled);
};

/** Reorders triangle vertex/index streams and compresses eligible glTF buffer views with meshopt. */
export const compressGltfWithMeshopt = async (compiled: CompiledGltf): Promise<CompiledGltf> => {
  if (!canOptimize(compiled)) return compiled;
  await waitForMeshoptEncoder();
  assertMeshoptEncoderReady();
  return optimizeMeshData(compiled);
};
