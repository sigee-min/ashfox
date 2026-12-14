import type { GltfAccessor, GltfBufferView, GltfDocument, GltfPrimitive } from '../contract';

const increment = (counts: Map<number, number>, key: number): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

// Count a primitive once per view, including interleaved attributes and
// consumers whose layout or mode excludes them from reordering.
const recordUses = (
  primitive: GltfPrimitive,
  accessors: readonly GltfAccessor[],
  uses: Map<number, number>,
) => {
  const ids = new Set<number>();
  for (const attribute of Object.values(primitive.attributes)) {
    const accessor = accessors[attribute];
    if (accessor) ids.add(accessor.bufferView);
  }
  for (const id of ids) increment(uses, id);
  const index = primitive.indices === undefined ? undefined : accessors[primitive.indices];
  if (index) increment(uses, index.bufferView);
};

const recordExternalUses = (
  document: GltfDocument,
  accessors: readonly GltfAccessor[],
  uses: Map<number, number>,
) => {
  const record = (id: number | undefined) => {
    if (id !== undefined && accessors[id]) increment(uses, accessors[id].bufferView);
  };
  for (const node of document.nodes) {
    const instance = node.extensions?.EXT_mesh_gpu_instancing;
    if (instance) Object.values(instance.attributes).forEach(record);
  }
  document.skins?.forEach((skin) => record(skin.inverseBindMatrices));
  for (const animation of document.animations ?? [])
    for (const sampler of animation.samplers) {
      record(sampler.input);
      record(sampler.output);
    }
  for (const image of document.images ?? [])
    if ('bufferView' in image) increment(uses, image.bufferView);
};

// Raw fallback writes reordered bytes at their original offsets. Distinct view
// IDs that overlap in the BIN chunk must therefore both stay in source order.
const markAliases = (views: readonly GltfBufferView[], uses: Map<number, number>) => {
  const ids = views
    .map((_, id) => id)
    .filter((id) => views[id]!.buffer === 0 && views[id]!.byteLength > 0);
  const start = (id: number) => views[id]!.byteOffset ?? 0;
  ids.sort((a, b) => start(a) - start(b));
  let farthest = -1;
  let end = 0;
  for (const id of ids) {
    const offset = start(id);
    if (farthest >= 0 && offset < end) {
      increment(uses, farthest);
      increment(uses, id);
    }
    if (offset + views[id]!.byteLength > end) {
      farthest = id;
      end = offset + views[id]!.byteLength;
    }
  }
};

export const viewUses = (document: GltfDocument, accessors: readonly GltfAccessor[]) => {
  const uses = new Map<number, number>();
  recordExternalUses(document, accessors, uses);
  for (const mesh of document.meshes ?? [])
    for (const primitive of mesh.primitives) recordUses(primitive, accessors, uses);
  markAliases(document.bufferViews ?? [], uses);
  return uses;
};
