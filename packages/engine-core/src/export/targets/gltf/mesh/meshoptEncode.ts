import { encodeUtf8 } from '@ashfox/internal-contracts';
import { MeshoptEncoder } from 'meshoptimizer';

import { canonicalJsonString } from '../../../../canonicalJson';
import type { CompiledGltf } from '../build';
import type { GltfAccessor, GltfBufferView, GltfDocument } from '../contract';
import { assembleMeshoptLayout, type MeshoptViewPayload } from './meshoptLayout';
import {
  WORLD_FACE_EDGE,
  WORLD_FACE_ST_ATTRIBUTE,
  WORLD_LIGHT_BAKE_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../library/sdk/spec/worldManifest';

export interface AuxiliaryVertexView {
  readonly view: number;
  readonly stride: number;
}

type MeshoptMode = 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';

interface BufferViewLayout {
  count: number;
  stride: number;
  mode: MeshoptMode;
}

interface EncodedBufferView {
  layout: BufferViewLayout;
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
  view: GltfBufferView,
  accessors: readonly [number, GltfAccessor][],
  triangles: ReadonlySet<number>,
  count: number,
): BufferViewLayout | null => {
  if (accessors.length !== 1) return null;
  const [accessorIndex, accessor] = accessors[0];
  const stride = componentByteSize(accessor);
  const mode = triangles.has(accessorIndex) ? 'TRIANGLES' : 'INDICES';
  return view.byteLength === count * stride && (mode !== 'TRIANGLES' || count % 3 === 0)
    ? { count, stride, mode }
    : null;
};

const attributeViewLayout = (
  view: GltfBufferView,
  accessors: readonly [number, GltfAccessor][],
  count: number,
): BufferViewLayout | null => {
  const stride = view.byteStride ?? view.byteLength / count;
  if (
    !Number.isSafeInteger(stride) ||
    stride <= 0 ||
    stride > 256 ||
    stride % 4 !== 0 ||
    view.byteLength !== count * stride
  ) {
    return null;
  }
  const fits = accessors.every(
    ([, accessor]) =>
      (accessor.byteOffset ?? 0) + componentByteSize(accessor) * componentCount(accessor) <= stride,
  );
  return fits ? { count, stride, mode: 'ATTRIBUTES' } : null;
};

const layoutForBufferView = (
  view: GltfBufferView,
  accessors: readonly [number, GltfAccessor][],
  triangles: ReadonlySet<number>,
): BufferViewLayout | null => {
  if (view.buffer !== 0 || view.byteLength === 0 || accessors.length === 0) {
    return null;
  }
  const counts = new Set(accessors.map(([, accessor]) => accessor.count));
  if (counts.size !== 1) return null;
  const count = accessors[0][1].count;
  if (count === 0) return null;

  return view.target === 34963
    ? indexViewLayout(view, accessors, triangles, count)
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
          byteStride: encoded.layout.stride,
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

const compiledByteLength = (compiled: CompiledGltf): number =>
  encodeUtf8(canonicalJsonString(compiled.document)).byteLength + compiled.binary.byteLength;

const buildCompressedResult = (
  optimized: CompiledGltf,
  encoded: ReadonlyMap<number, EncodedBufferView>,
): CompiledGltf => {
  const payloads = optimized.document.bufferViews!.map((view, index): MeshoptViewPayload => {
    const compressed = encoded.get(index);
    if (compressed) return compressedPayload(view, compressed);
    const start = view.byteOffset ?? 0;
    return {
      view: { ...view, buffer: 0 },
      bytes: optimized.binary.subarray(start, start + view.byteLength),
    };
  });
  const { document, binary } = assembleMeshoptLayout(optimized.document, payloads);
  const physicalBuffer = document.buffers?.[0];
  return {
    ...optimized,
    binary,
    document: {
      ...document,
      extensionsUsed: withExtension(document.extensionsUsed),
      extensionsRequired: withExtension(document.extensionsRequired),
      buffers: [
        {
          byteLength: binary.byteLength,
          ...(physicalBuffer?.uri ? { uri: physicalBuffer.uri } : {}),
        },
        { byteLength: optimized.binary.byteLength },
      ],
    },
  };
};

/** Encodes eligible buffer views with EXT_meshopt_compression when net GLB size shrinks. */
export const encodeMeshoptBufferViews = (optimized: CompiledGltf): CompiledGltf => {
  const triangles = triangleAccessorIndices(optimized.document);
  const accessors = accessorsByBufferView(optimized.document);
  const encoded = new Map<number, EncodedBufferView>();
  optimized.document.bufferViews?.forEach((view, index) => {
    const layout = layoutForBufferView(view, accessors.get(index) ?? [], triangles);
    if (!layout) return;
    const start = view.byteOffset ?? 0;
    const source = optimized.binary.subarray(start, start + view.byteLength);
    const bytes = MeshoptEncoder.encodeGltfBuffer(source, layout.count, layout.stride, layout.mode);
    if (source.byteLength - bytes.byteLength > EXTENSION_JSON_COST) {
      encoded.set(index, { layout, bytes });
    }
  });
  if (encoded.size === 0) return optimized;
  const finalResult = buildCompressedResult(optimized, encoded);
  return compiledByteLength(finalResult) < compiledByteLength(optimized) ? finalResult : optimized;
};

type MeshPrimitive = NonNullable<GltfDocument['meshes']>[number]['primitives'][number];

const isAuxBufferView = (
  view: GltfBufferView | undefined,
  count: number,
  stride: number,
): boolean =>
  view?.buffer === 0 &&
  view.target === 34962 &&
  view.byteStride === stride &&
  view.byteLength === count * stride;

const resolveLightBakeView = (
  prim: MeshPrimitive,
  accessors: readonly GltfAccessor[],
  views: readonly GltfBufferView[],
  pos: GltfAccessor,
): number | undefined => {
  const id = prim.attributes[WORLD_LIGHT_BAKE_ATTRIBUTE];
  const acc = id !== undefined ? accessors[id] : undefined;
  const ok =
    acc !== undefined &&
    acc.bufferView !== pos.bufferView &&
    acc.count === pos.count &&
    acc.type === 'VEC4' &&
    acc.componentType === 5121 &&
    acc.normalized === true &&
    (acc.byteOffset ?? 0) === 0 &&
    isAuxBufferView(views[acc.bufferView], pos.count, 4);
  return ok ? acc.bufferView : undefined;
};

const resolveSkyEdgeView = (
  prim: MeshPrimitive,
  accessors: readonly GltfAccessor[],
  views: readonly GltfBufferView[],
  pos: GltfAccessor,
): number | undefined => {
  const skyId = prim.attributes[WORLD_SKY_EDGE_ATTRIBUTE];
  const sky = skyId !== undefined ? accessors[skyId] : undefined;
  if (!sky) return undefined;
  const stId = prim.attributes[WORLD_FACE_ST_ATTRIBUTE];
  const st = stId !== undefined ? accessors[stId] : undefined;
  const stride = WORLD_FACE_EDGE.viewByteStride;
  const stOk =
    stId === undefined ||
    (st !== undefined &&
      st.bufferView === sky.bufferView &&
      st.count === pos.count &&
      st.type === 'VEC2' &&
      st.componentType === 5121 &&
      (st.byteOffset ?? 0) === WORLD_FACE_EDGE.stByteOffset);
  const ok =
    stOk &&
    sky.bufferView !== pos.bufferView &&
    sky.count === pos.count &&
    sky.type === 'VEC4' &&
    sky.componentType === 5121 &&
    sky.normalized === true &&
    (sky.byteOffset ?? 0) === WORLD_FACE_EDGE.skyEdgeByteOffset &&
    isAuxBufferView(views[sky.bufferView], pos.count, stride);
  return ok ? sky.bufferView : undefined;
};

/** Additive terrain views (`_LIGHT_BAKE`, `_SKY_EDGE`/`_FACE_ST`) follow the legacy reorder without changing eligibility. */
export const resolveAdditiveTerrainViews = (
  prim: MeshPrimitive,
  accessors: readonly GltfAccessor[],
  views: readonly GltfBufferView[],
  pos: GltfAccessor,
): {
  readonly lightBakeView?: number;
  readonly skyEdgeView?: number;
  readonly extraViews: readonly AuxiliaryVertexView[];
} => {
  const extraViews: AuxiliaryVertexView[] = [];
  const lightBakeView = resolveLightBakeView(prim, accessors, views, pos);
  if (lightBakeView !== undefined) extraViews.push({ view: lightBakeView, stride: 4 });
  const skyEdgeView = resolveSkyEdgeView(prim, accessors, views, pos);
  if (skyEdgeView !== undefined) {
    extraViews.push({ view: skyEdgeView, stride: WORLD_FACE_EDGE.viewByteStride });
  }
  return { lightBakeView, skyEdgeView, extraViews };
};
