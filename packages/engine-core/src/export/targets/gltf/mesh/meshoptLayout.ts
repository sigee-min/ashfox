import { align4 } from '@ashfox/internal-contracts';
import type { GltfAccessor, GltfBufferView, GltfDocument } from '../contract';

export interface MeshoptViewPayload {
  readonly view: GltfBufferView;
  readonly bytes: Uint8Array;
}

const excludedBufferViews = (
  document: GltfDocument,
  accessors: readonly GltfAccessor[],
): ReadonlySet<number> => {
  const excluded = new Set(
    (document.images ?? []).flatMap((im) => ('bufferView' in im ? [im.bufferView] : [])),
  );
  for (const skin of document.skins ?? []) {
    if (skin.inverseBindMatrices === undefined) continue;
    const bv = accessors[skin.inverseBindMatrices]?.bufferView;
    if (bv !== undefined) excluded.add(bv);
  }
  return excluded;
};

const poolableBufferViews = (
  document: GltfDocument,
  payloads: readonly MeshoptViewPayload[],
): ReadonlySet<number> => {
  const poolable = new Set<number>();
  if (!document.accessors || payloads.length < 2) return poolable;
  const excluded = excludedBufferViews(document, document.accessors);
  payloads.forEach(({ view }, index) => {
    if (
      view.buffer === 0 &&
      view.target === undefined &&
      view.byteStride === undefined &&
      view.extensions === undefined &&
      view.byteLength > 0 &&
      !excluded.has(index)
    ) {
      poolable.add(index);
    }
  });
  if (poolable.size < 2) poolable.clear();
  return poolable;
};

const withPayloadOffset = (view: GltfBufferView, byteOffset: number): GltfBufferView => {
  const meshopt = view.extensions?.EXT_meshopt_compression;
  return view.buffer === 1 && meshopt
    ? { ...view, extensions: { EXT_meshopt_compression: { ...meshopt, byteOffset } } }
    : { ...view, byteOffset };
};

type AppendPayload = (bytes: Uint8Array) => number;

const appendPool = (
  document: GltfDocument,
  payloads: readonly MeshoptViewPayload[],
  poolable: ReadonlySet<number>,
  bufferViews: GltfBufferView[],
  viewRemap: ReadonlyMap<number, number>,
  append: AppendPayload,
): GltfDocument => {
  const pooledIndex = bufferViews.length;
  const offsets = new Map<number, number>();
  let start: number | undefined;
  let end = 0;
  for (const index of poolable) {
    const { bytes } = payloads[index]!;
    const offset = append(bytes);
    start ??= offset;
    end = offset + bytes.byteLength;
    offsets.set(index, offset - start);
  }
  bufferViews.push({ buffer: 0, byteOffset: start!, byteLength: end - start! });
  const accessors = document.accessors!.map((accessor) => {
    const sub = offsets.get(accessor.bufferView);
    return sub === undefined
      ? { ...accessor, bufferView: viewRemap.get(accessor.bufferView)! }
      : { ...accessor, bufferView: pooledIndex, byteOffset: (accessor.byteOffset ?? 0) + sub };
  });
  const images = document.images?.map((image) =>
    'bufferView' in image ? { ...image, bufferView: viewRemap.get(image.bufferView)! } : image,
  );
  return { ...document, bufferViews, accessors, ...(images ? { images } : {}) };
};

/** Plans the final view order before allocating the physical BIN buffer. */
export const planMeshoptLayout = (
  document: GltfDocument,
  payloads: readonly MeshoptViewPayload[],
): {
  readonly document: GltfDocument;
  readonly byteLength: number;
  readonly assemble: () => Uint8Array;
} => {
  const poolable = poolableBufferViews(document, payloads);
  const chunks: { readonly offset: number; readonly bytes: Uint8Array }[] = [];
  let length = 0;
  const append: AppendPayload = (bytes) => {
    const offset = align4(length);
    chunks.push({ offset, bytes });
    length = offset + bytes.byteLength;
    return offset;
  };
  const bufferViews: GltfBufferView[] = [];
  const viewRemap = new Map<number, number>();
  payloads.forEach(({ view, bytes }, index) => {
    if (poolable.has(index)) return;
    viewRemap.set(index, bufferViews.length);
    bufferViews.push(withPayloadOffset(view, append(bytes)));
  });
  const nextDocument = poolable.size
    ? appendPool(document, payloads, poolable, bufferViews, viewRemap, append)
    : { ...document, bufferViews };
  const assemble = () => {
    const binary = new Uint8Array(length);
    for (const { offset, bytes } of chunks) binary.set(bytes, offset);
    return binary;
  };
  return { document: nextDocument, byteLength: length, assemble };
};
