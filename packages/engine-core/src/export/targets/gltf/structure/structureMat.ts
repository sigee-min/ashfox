import type { StructureProduct } from '../../../../compiler/structure/contract';
import { resolveStructureLayerMaterial } from '../../../../compiler/structure';
import type { CompiledModel } from '../../../../model/compiled';
import { resolveMaterialPolicy, type MaterialPolicy } from '../../../../model/materialPolicy';
import type { TextureAsset } from '../../../../model/texture';
import type { GltfMaterial } from '../contract';
import { buildGltfMaterial, buildTreeLeafBlockMaterial } from '../material/material';
import type { UvTransform } from '../mesh/binary';

export interface MaterialRegistry {
  readonly materials: GltfMaterial[];
  readonly texIndexById: ReadonlyMap<string, number>;
  readonly mrTexIndexById: ReadonlyMap<string, number>;
  readonly normalTexIndexById: ReadonlyMap<string, number>;
  readonly emissionTexIndexById: ReadonlyMap<string, number>;
  readonly cache: Map<string, number>;
  usesTextureTransform: boolean;
}

/** Creates a deduplicated glTF material registry backed by encoded texture indices. */
export const createMaterialRegistry = (
  texIndexById: ReadonlyMap<string, number>,
  mrTexIndexById: ReadonlyMap<string, number>,
  normalTexIndexById: ReadonlyMap<string, number> = new Map(),
  emissionTexIndexById: ReadonlyMap<string, number> = new Map(),
): MaterialRegistry => ({
  materials: [],
  texIndexById,
  mrTexIndexById,
  normalTexIndexById,
  emissionTexIndexById,
  cache: new Map(),
  usesTextureTransform: false,
});

export const materialPayload = ({ name: _label, ...inputs }: GltfMaterial): string =>
  JSON.stringify(inputs);

export const dedupGltfMaterial = (
  materials: GltfMaterial[],
  cache: Map<string, number>,
  mat: GltfMaterial,
): number => {
  const key = materialPayload(mat);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const idx = materials.push(mat) - 1;
  cache.set(key, idx);
  return idx;
};

type StructureLayer = StructureProduct['bakedMesh']['batches'][number]['layer'];

const registerMaterial = (
  reg: MaterialRegistry,
  tex: TextureAsset,
  policy: MaterialPolicy,
  uvTransform: UvTransform | undefined,
): number => {
  const mat = buildGltfMaterial(
    policy,
    tex.name,
    {
      base: reg.texIndexById.get(tex.id)!,
      mr: reg.mrTexIndexById.get(tex.id),
      normal: reg.normalTexIndexById.get(tex.id),
    },
    uvTransform,
  );
  const emission = reg.emissionTexIndexById.get(tex.id);
  if (emission !== undefined) {
    mat.emissiveTexture = { ...mat.pbrMetallicRoughness.baseColorTexture, index: emission };
    mat.emissiveFactor = [1, 1, 1];
  }
  attachSurfaceLayers(mat, tex);
  if (uvTransform) reg.usesTextureTransform = true;
  return dedupGltfMaterial(reg.materials, reg.cache, mat);
};

/** Material index for a baked batch; the layer descriptor alone decides masking and blending. */
export const getLayerMaterialIndex = (
  reg: MaterialRegistry,
  tex: TextureAsset,
  layer: StructureLayer,
  uvTransform?: UvTransform,
): number => registerMaterial(reg, tex, resolveStructureLayerMaterial(layer, tex), uvTransform);

/** Leaf material index for standalone structure crown batches. */
export const getFoliageMaterialIndex = (reg: MaterialRegistry, tex: TextureAsset): number =>
  dedupGltfMaterial(reg.materials, reg.cache, {
    ...buildTreeLeafBlockMaterial(
      reg.texIndexById.get(tex.id)!,
      reg.mrTexIndexById.get(tex.id),
      tex.surfaceTiles,
    ),
    doubleSided: false,
  });

/** Material index for a custom prop texture, which follows the plain texture policy. */
export const getModelMaterialIndex = (
  reg: MaterialRegistry,
  tex: TextureAsset,
  masked: boolean,
  uvTransform?: UvTransform,
): number =>
  registerMaterial(
    reg,
    tex,
    resolveMaterialPolicy(tex, { masked, doubleSided: masked || tex.renderSides === 'double' }),
    uvTransform,
  );

/** Collects baked structure textures and remaps custom prop textures into unique material IDs. */
export const collectUsedTextures = (product: StructureProduct) => {
  const textures: Record<string, TextureAsset> = {};
  for (const batch of product.bakedMesh.batches) {
    const tex = product.bakedMesh.textures[batch.textureId];
    if (tex) textures[tex.id] = tex;
  }
  const modelTexRemap = new Map<CompiledModel, ReadonlyMap<string, string>>();
  let modelSeq = 0;
  for (const inst of product.bakedMesh.instances) {
    const model = product.customModels[inst.assetKey];
    if (!model || modelTexRemap.has(model)) continue;
    const prefix = `cm_${modelSeq++}`;
    const remap = new Map<string, string>();
    for (const [tid, tex] of Object.entries(model.textures)) {
      const id = `${prefix}_${tid}`;
      remap.set(tid, id);
      textures[id] = { ...tex, id, name: id };
    }
    modelTexRemap.set(model, remap);
  }
  return { textures, modelTexRemap };
};

export function attachSurfaceLayers(mat: GltfMaterial, tex: TextureAsset) {
  const tiles = tex.surfaceTiles;
  // A pane draws none of the maps of its texture.
  if (!tiles?.length || tex.metadata?.ashfoxPane) return;
  mat.extras = {
    ...mat.extras,
    ashfoxTerrainArray: { layers: tiles.map((t) => t.layer), rects: tiles.map((t) => t.rect) },
  };
}
