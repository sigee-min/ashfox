import type { StructureProduct } from '../../../../compiler/structure/contract';
import type { CompiledModel } from '../../../../model/compiled';
import type { TextureAsset } from '../../../../model/texture';
import type { GltfMaterial } from '../contract';
import { createGltfMaterial } from '../material/material';
import type { UvTransform } from '../mesh/vertexLayout';

export interface MaterialRegistry {
  readonly materials: GltfMaterial[];
  readonly texIndexById: ReadonlyMap<string, number>;
  readonly mrTexIndexById: ReadonlyMap<string, number>;
  readonly normalTexIndexById: ReadonlyMap<string, number>;
  readonly cache: Map<string, number>;
  usesTextureTransform: boolean;
  usesUnlit: boolean;
}

export type StructureMaterialMode =
  StructureProduct['bakedMesh']['batches'][number]['layer'] | 'model';

const applyModeOverrides = (mat: GltfMaterial, mode: StructureMaterialMode): void => {
  if (mode === 'translucent' || mode === 'sun_shaft') {
    mat.alphaMode = 'BLEND';
    mat.pbrMetallicRoughness.baseColorFactor = [1, 1, 1, mode === 'sun_shaft' ? 0.35 : 0.45];
  }
  if (mode === 'sun_shaft') {
    mat.extensions = { KHR_materials_unlit: {} };
    mat.extras = { ashfoxBlendMode: 'additive' };
  }
};

/** Creates a deduplicated glTF material registry backed by encoded texture indices. */
export const createMaterialRegistry = (
  texIndexById: ReadonlyMap<string, number>,
  mrTexIndexById: ReadonlyMap<string, number>,
  normalTexIndexById: ReadonlyMap<string, number> = new Map(),
): MaterialRegistry => ({
  materials: [],
  texIndexById,
  mrTexIndexById,
  normalTexIndexById,
  cache: new Map(),
  usesTextureTransform: false,
  usesUnlit: false,
});

const buildStructMaterialKey = (
  reg: MaterialRegistry,
  tex: TextureAsset,
  mode: StructureMaterialMode,
  isCutout: boolean,
  isEmissive: boolean,
  doubleSided: boolean,
  uvTransform?: UvTransform,
): {
  readonly key: string;
  readonly baseTex: number;
  readonly mrTex?: number;
  readonly normTex?: number;
} => {
  const baseTex = reg.texIndexById.get(tex.id)!;
  const mrTex = reg.mrTexIndexById.get(tex.id);
  const normTex = reg.normalTexIndexById.get(tex.id);
  const uvKey = uvTransform
    ? `:uv(${uvTransform.offset[0]},${uvTransform.offset[1]},${uvTransform.scale[0]},${uvTransform.scale[1]})`
    : '';
  const modeTag = isCutout ? 'M' : isEmissive ? 'E' : tex.renderMode;
  const key = [
    baseTex,
    mrTex ?? '',
    normTex ?? '',
    mode,
    modeTag,
    doubleSided ? 'D' : 'S',
    tex.pbr?.metallic ?? '',
    tex.pbr?.roughness ?? '',
    tex.pbr?.normalScale ?? '',
    uvKey,
  ].join(':');
  return { key, baseTex, mrTex, normTex };
};

/** Resolves or allocates a cached glTF material index for a texture and structure layer mode. */
export const getMaterialIndex = (
  reg: MaterialRegistry,
  tex: TextureAsset,
  mode: StructureMaterialMode,
  masked = false,
  uvTransform?: UvTransform,
): number => {
  const isCutout = mode === 'cutout' || masked;
  const isEmissive = mode === 'emissive' || tex.renderMode === 'emissive';
  const doubleSided =
    isCutout || mode === 'translucent' || mode === 'sun_shaft' || tex.renderSides === 'double';
  const { key, baseTex, mrTex, normTex } = buildStructMaterialKey(
    reg,
    tex,
    mode,
    isCutout,
    isEmissive,
    doubleSided,
    uvTransform,
  );
  const hit = reg.cache.get(key);
  if (hit !== undefined) return hit;
  if (uvTransform) reg.usesTextureTransform = true;
  if (mode === 'sun_shaft') reg.usesUnlit = true;
  const idx = reg.materials.length;
  const mat = createGltfMaterial(
    tex,
    baseTex,
    isCutout,
    doubleSided,
    isEmissive,
    uvTransform,
    tex.name,
    mrTex,
    normTex,
  );
  applyModeOverrides(mat, mode);
  reg.materials.push(mat);
  reg.cache.set(key, idx);
  return idx;
};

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
