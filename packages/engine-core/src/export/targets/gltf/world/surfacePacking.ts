import type { WorldProduct } from '../../../../compiler/world/contract';
import { MAX_SURFACE_TILE_PX } from '../../../../../../../packages/library/sdk/spec/surface';
import type { AshfoxSettingsOverride } from '../../../../settings';
import type { CompiledGltf } from '../contract';
import type { GltfMaterial } from '../contract';

import { decodeDraftSurface } from './worldVolumeAo';
import { sourceTable, buildSurfaceRegistry, type SurfaceRegistry } from './surfaceRegistry';

type Channel = {
  readonly count: number;
  readonly terrain: boolean;
  readonly read: (i: number) => number;
  readonly write: (i: number, value: number) => void;
};

const uvChannel = (
  { document, binary }: CompiledGltf,
  index: number,
  terrain: boolean,
): Channel => {
  const acc = document.accessors![index]!;
  const view = document.bufferViews![acc.bufferView]!;
  const data = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const size = acc.componentType === 5126 ? 4 : 2;
  if (size === 2 && !(acc.componentType === 5123 && acc.normalized))
    throw new Error('Expected normalized surface coordinates');
  const stride = view.byteStride ?? 2 * size;
  const at = (i: number) => start + Math.floor(i / 2) * stride + (i % 2) * size;
  return {
    count: acc.count,
    terrain,
    read:
      size === 4 ? (i) => data.getFloat32(at(i), true) : (i) => data.getUint16(at(i), true) / 65535,
    write:
      size === 4
        ? (i, value) => data.setFloat32(at(i), value, true)
        : (i, value) => data.setUint16(at(i), Math.round(value * 65535), true),
  };
};

// Select by texture binding so water flow, leaf sway, and light streams stay untouched.
const channelsOf = (draft: CompiledGltf) => {
  const { meshes, materials } = draft.document;
  const channels = new Map<number, Channel>();
  for (const mesh of meshes ?? []) {
    for (const primitive of mesh.primitives) {
      const material = materials?.[primitive.material!];
      const texture = material?.pbrMetallicRoughness.baseColorTexture?.index;
      if (!material || texture === undefined || draft.document.textures?.[texture]?.source !== 0)
        continue;
      const terrain = !!material.extras?.ashfoxTerrainArray;
      const index = terrain ? primitive.attributes.TEXCOORD_1 : primitive.attributes.TEXCOORD_0;
      if (index === undefined) throw new Error('Missing surface coordinates');
      channels.set(index, uvChannel(draft, index, terrain));
    }
  }
  return [...channels.values()];
};

const sourceIndex = (channel: Channel, i: number, { cols, rows }: SurfaceRegistry['draftSpec']) =>
  channel.terrain
    ? decodeDraftSurface(channel.read(i + 1))
    : Math.floor(channel.read(i) * cols) + Math.floor(channel.read(i + 1) * rows) * cols;

const remapChannel = (channel: Channel, registry: SurfaceRegistry) => {
  const spec = registry.spec;
  const grid = registry.draftSpec;
  const { cols, rows } = grid;
  for (let i = 0; i < channel.count * 2; i += 2) {
    const source = sourceIndex(channel, i, grid);
    const layer = registry.remap(source);
    if (channel.terrain) {
      channel.write(i + 1, layer / 255);
      continue;
    }
    const u = channel.read(i) * cols - (source % cols);
    const v = channel.read(i + 1) * rows - Math.floor(source / cols);
    channel.write(i, ((layer % spec.cols) + u) / spec.cols);
    channel.write(i + 1, (Math.floor(layer / spec.cols) + v) / spec.rows);
  }
};

const bindSurfaceMaterial = (material: GltfMaterial, registry: SurfaceRegistry) => {
  const array = material.extras?.ashfoxTerrainArray;
  if (material.extras?.ashfoxSss) {
    const transmission = registry.records.map(({ recipe }) =>
      recipe.schema === 'leaf_cluster' ? recipe.value.translucency : 0,
    );
    material.extras = {
      ...material.extras,
      ashfoxSss: {
        ...material.extras.ashfoxSss,
        grid: [registry.spec.cols, registry.spec.rows],
        transmission,
      },
    };
    return;
  }
  if (!array) {
    if (material.pbrMetallicRoughness.baseColorTexture?.index === 0) {
      material.extras = {
        ...material.extras,
        ashfoxScatterGrid: {
          source: [registry.draftSpec.cols, registry.draftSpec.rows],
          packed: [registry.spec.cols, registry.spec.rows],
          slots: registry.sourceSlots(),
        },
      };
    }
    return;
  }
  material.extras = { ...material.extras, ashfoxTerrainArray: { ...array, ...registry.metadata } };
  const pbr = material.pbrMetallicRoughness;
  for (const texture of [pbr.baseColorTexture, pbr.metallicRoughnessTexture]) {
    const transform = texture?.extensions?.KHR_texture_transform;
    if (texture && transform)
      texture.extensions = {
        KHR_texture_transform: {
          ...transform,
          offset: [0.5 / registry.spec.cols, 0.5 / registry.spec.rows],
        },
      };
  }
};

/** All chunk workers contribute source slots before any vertex streams are compressed. */
export const packWorldSurfaces = (
  product: WorldProduct,
  chunks: readonly { readonly draft: CompiledGltf }[],
  settings?: AshfoxSettingsOverride,
) => {
  const channels = chunks.flatMap((chunk) => channelsOf(chunk.draft));
  const slots = new Set<number>();
  const draftSpec = sourceTable(product).draftSpec;
  for (const channel of channels) {
    for (let i = 0; i < channel.count * 2; i += 2) slots.add(sourceIndex(channel, i, draftSpec));
  }
  const registry = buildSurfaceRegistry(
    product,
    [...slots].map((slot) => sourceTable(product).id(slot)),
    MAX_SURFACE_TILE_PX,
  );
  applySurfaceRegistry(chunks, registry, channels);
  return registry;
};
const applySurfaceRegistry = (
  chunks: readonly { readonly draft: CompiledGltf }[],
  registry: SurfaceRegistry,
  channels: readonly Channel[],
) => {
  for (const channel of channels) remapChannel(channel, registry);
  for (const chunk of chunks) {
    for (const material of chunk.draft.document.materials ?? [])
      bindSurfaceMaterial(material, registry);
    bindVoxelScatter(chunk.draft, registry);
  }
};
function bindVoxelScatter({ document }: CompiledGltf, registry: SurfaceRegistry) {
  const { materials, meshes } = document;
  for (const mesh of meshes ?? [])
    for (const prim of mesh.primitives) {
      const mat = materials?.[prim.material!];
      if (prim.attributes._SKY_EDGE === undefined || !mat?.extras?.ashfoxScatterGrid) continue;
      const { ashfoxScatterGrid, ...extras } = mat.extras;
      mat.extras = {
        ...extras,
        ashfoxTerrainArray: { ...registry.metadata, scatter: true, uvScale: 1 },
      };
    }
}
