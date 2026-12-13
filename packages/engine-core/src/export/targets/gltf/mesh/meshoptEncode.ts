import { encodeUtf8 } from '@ashfox/internal-contracts';
import { MeshoptEncoder } from 'meshoptimizer';

import { canonicalJsonString } from '../../../../canonicalJson';
import type { CompiledGltf } from '../build';
import type { GltfAccessor, GltfBufferView, GltfDocument } from '../contract';
import { planMeshoptLayout, type MeshoptViewPayload } from './meshoptLayout';

import { canEncodeMeshoptView, type MeshoptViewSpec } from './meshoptSpec';
import { glbByteLength } from './glb';

interface EncodedBufferView {
  layout: MeshoptViewSpec;
  bytes: Uint8Array;
}

const EXTENSION_JSON_COST = 144;

const componentByteSize = (accessor: GltfAccessor): number => {
  switch (accessor.componentType) {
    case 5120:
    case 5121:
      return 1;
    case 5122:
    case 5123:
      return 2;
    case 5125:
    case 5126:
      return 4;
  }
};

const componentCount = (accessor: GltfAccessor): number => {
  switch (accessor.type) {
    case 'SCALAR':
      return 1;
    case 'VEC2':
      return 2;
    case 'VEC3':
      return 3;
    case 'VEC4':
      return 4;
    case 'MAT4':
      return 16;
  }
};

const triangleAccessorIndices = (document: GltfDocument): ReadonlySet<number> =>
  new Set(
    document.meshes?.flatMap((mesh) =>
      mesh.primitives.flatMap((primitive) =>
        primitive.indices === undefined || primitive.mode !== 4 ? [] : [primitive.indices],
      ),
    ) ?? [],
  );

const accessorsByBufferView = (
  document: GltfDocument,
): ReadonlyMap<number, Array<[number, GltfAccessor]>> => {
  const result = new Map<number, Array<[number, GltfAccessor]>>();
  document.accessors?.forEach((accessor, index) => {
    const entries = result.get(accessor.bufferView) ?? [];
    entries.push([index, accessor]);
    result.set(accessor.bufferView, entries);
  });
  return result;
};

const indexViewLayout = (
  accessors: readonly [number, GltfAccessor][],
  triangles: ReadonlySet<number>,
  count: number,
): MeshoptViewSpec | null => {
  if (accessors.length !== 1) return null;
  const [accessorIndex, accessor] = accessors[0];
  const stride = componentByteSize(accessor);
  const mode = triangles.has(accessorIndex) ? 'TRIANGLES' : 'INDICES';
  return { count, byteStride: stride, mode };
};

const attributeViewLayout = (
  view: GltfBufferView,
  accessors: readonly [number, GltfAccessor][],
  count: number,
): MeshoptViewSpec | null => {
  const stride = view.byteStride ?? view.byteLength / count;
  const fits = accessors.every(
    ([, accessor]) =>
      (accessor.byteOffset ?? 0) + componentByteSize(accessor) * componentCount(accessor) <= stride,
  );
  return fits ? { count, byteStride: stride, mode: 'ATTRIBUTES' } : null;
};

const layoutForBufferView = (
  view: GltfBufferView,
  accessors: readonly [number, GltfAccessor][],
  triangles: ReadonlySet<number>,
): MeshoptViewSpec | null => {
  if (view.buffer !== 0 || view.byteLength === 0 || accessors.length === 0) {
    return null;
  }
  const counts = new Set(accessors.map(([, accessor]) => accessor.count));
  if (counts.size !== 1) return null;
  const count = accessors[0][1].count;
  if (count === 0) return null;

  return view.target === 34963
    ? indexViewLayout(accessors, triangles, count)
    : attributeViewLayout(view, accessors, count);
};

const compressedPayload = (
  view: GltfBufferView,
  encoded: EncodedBufferView,
): MeshoptViewPayload => {
  const { byteOffset: _omitted, ...rest } = view;
  return {
    bytes: encoded.bytes,
    view: {
      ...rest,
      buffer: 1,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: 0,
          byteLength: encoded.bytes.byteLength,
          byteStride: encoded.layout.byteStride,
          count: encoded.layout.count,
          mode: encoded.layout.mode,
        },
      },
    },
  };
};

const withExtension = (
  values: GltfDocument['extensionsUsed'],
): NonNullable<GltfDocument['extensionsUsed']> => [
  ...new Set([...(values ?? []), 'EXT_meshopt_compression' as const]),
];

// Canonical JSON sorts keys, so splitting a nonempty object in two adds
// exactly one byte (two braces replace one comma), independent of key order.
const jsonBytes = (value: object) => encodeUtf8(canonicalJsonString(value)).byteLength;
const isSmaller = (source: CompiledGltf, candidate: GltfDocument, byteLength: number): boolean => {
  const shared: Record<string, unknown> = {};
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const key of Object.keys(source.document) as (keyof GltfDocument)[]) {
    if (source.document[key] === candidate[key]) shared[key] = source.document[key];
    else before[key] = source.document[key];
  }
  for (const key of Object.keys(candidate) as (keyof GltfDocument)[]) {
    if (candidate[key] !== source.document[key]) after[key] = candidate[key];
  }
  // asset is shared and bufferViews changes for every candidate.
  const common = jsonBytes(shared) - 1;
  return (
    glbByteLength(common + jsonBytes(after), byteLength) <
    glbByteLength(common + jsonBytes(before), source.binary.byteLength)
  );
};

type Overrides = ReadonlyMap<number, Uint8Array>;

const viewBytes = (
  binary: Uint8Array,
  view: GltfBufferView,
  index: number,
  overrides: Overrides,
) => {
  const start = view.byteOffset ?? 0;
  return overrides.get(index) ?? binary.subarray(start, start + view.byteLength);
};

// Reordering also applies when the uncompressed layout wins. Preserve its
// gaps and trailing bytes, and allocate that output only after selection.
const uncompressed = (source: CompiledGltf, overrides: Overrides): CompiledGltf => {
  if (!overrides.size) return source;
  const binary = new Uint8Array(source.binary);
  for (const [index, bytes] of overrides)
    binary.set(bytes, source.document.bufferViews![index]!.byteOffset ?? 0);
  return { ...source, binary };
};

const selectLayout = (
  optimized: CompiledGltf,
  encoded: ReadonlyMap<number, EncodedBufferView>,
  overrides: Overrides,
): CompiledGltf => {
  const payloads = optimized.document.bufferViews!.map((view, index): MeshoptViewPayload => {
    const compressed = encoded.get(index);
    if (compressed) return compressedPayload(view, compressed);
    return {
      view: { ...view, buffer: 0 },
      bytes: viewBytes(optimized.binary, view, index, overrides),
    };
  });
  const { document, byteLength, assemble } = planMeshoptLayout(optimized.document, payloads);
  const physicalBuffer = document.buffers?.[0];
  const candidate: GltfDocument = {
    ...document,
    extensionsUsed: withExtension(document.extensionsUsed),
    extensionsRequired: withExtension(document.extensionsRequired),
    buffers: [
      {
        byteLength,
        ...(physicalBuffer?.uri ? { uri: physicalBuffer.uri } : {}),
      },
      { byteLength: optimized.binary.byteLength },
    ],
  };
  return isSmaller(optimized, candidate, byteLength)
    ? { ...optimized, document: candidate, binary: assemble() }
    : uncompressed(optimized, overrides);
};

/** Encodes eligible buffer views with EXT_meshopt_compression when net GLB size shrinks. */
export const encodeMeshoptBufferViews = (
  optimized: CompiledGltf,
  overrides: Overrides = new Map(),
): CompiledGltf => {
  const triangles = triangleAccessorIndices(optimized.document);
  const accessors = accessorsByBufferView(optimized.document);
  const encoded = new Map<number, EncodedBufferView>();
  optimized.document.bufferViews?.forEach((view, index) => {
    const layout = layoutForBufferView(view, accessors.get(index) ?? [], triangles);
    if (!layout) return;
    const source = viewBytes(optimized.binary, view, index, overrides);
    if (source.byteLength !== view.byteLength || !canEncodeMeshoptView(layout, source.byteLength))
      return;
    const bytes = MeshoptEncoder.encodeGltfBuffer(
      source,
      layout.count,
      layout.byteStride,
      layout.mode,
    );
    if (source.byteLength - bytes.byteLength > EXTENSION_JSON_COST) {
      encoded.set(index, { layout, bytes });
    }
  });
  return encoded.size
    ? selectLayout(optimized, encoded, overrides)
    : uncompressed(optimized, overrides);
};
