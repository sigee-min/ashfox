import { PBR_MAP_KEYS, type TextureAsset, type TextureMapRole } from '../../../../model/texture';
import { resolveAssetTextureFilter } from '../../../../model/textureFilter';
import { resolvePbrMapPngBytes } from '../../../../textures/pbrMaps';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { rasterizeTexture } from '../../../../textures/textureRecipe/raster';
import type { ExportAdaptedDocument } from '../../../adapter';
import { ensureGltfSampler, type MegaAtlasRect } from './atlasPack';
import type { GltfBinaryWriter } from '../mesh/binary';
import type {
  BoundGltf,
  GltfBuildOptions,
  GltfDocument,
  GltfImage,
  GltfMaterial,
  GltfSampler,
  GltfTexture,
  MaterialImageBinding,
  MaterialImages,
} from '../contract';
import { createGltfMaterial } from './material';
import { collectNodeTextureUsage, packModelMegaAtlases, type NodeTextureUsage } from './megaAtlas';
import { requireResolvedTexture } from './textures';

type MaterialTable = Pick<GltfDocument, 'images' | 'textures' | 'materials'>;

const imageReference = (document: MaterialTable, textureIndex: number) => {
  const imageIndex = document.textures?.[textureIndex]?.source;
  if (
    !Number.isSafeInteger(textureIndex) ||
    imageIndex === undefined ||
    !Number.isSafeInteger(imageIndex) ||
    !document.images?.[imageIndex]
  )
    throw new TypeError('Invalid GLB texture reference');
  return { textureIndex, imageIndex };
};

/** Material slots declare roles, even when several sources share an atlas. */
export const materialImages = (document: MaterialTable, material: GltfMaterial): MaterialImages => {
  const { baseColorTexture, metallicRoughnessTexture } = material.pbrMetallicRoughness;
  if (!baseColorTexture) throw new TypeError('Missing base material texture');
  return {
    baseColor: imageReference(document, baseColorTexture.index),
    metallicRoughness: metallicRoughnessTexture
      ? imageReference(document, metallicRoughnessTexture.index)
      : null,
    normal: material.normalTexture ? imageReference(document, material.normalTexture.index) : null,
  };
};

export const sameMaterialImages = (a: MaterialImages, b: MaterialImages): boolean =>
  PBR_MAP_KEYS.every((role) => {
    const left = a[role];
    const right = b[role];
    if (left === null || right === null) return left === right;
    return left.textureIndex === right.textureIndex && left.imageIndex === right.imageIndex;
  });

export const bindMaterialImages = (
  document: MaterialTable,
  materialByTextureId: ReadonlyMap<string, number>,
): Pick<BoundGltf, 'imageBindings' | 'materialByTextureId'> => {
  const byTexture = new Map<number, MaterialImages & { materialIndices: number[] }>();
  for (const [index, material] of (document.materials ?? []).entries()) {
    if (!material.pbrMetallicRoughness.baseColorTexture) continue;
    const slots = materialImages(document, material);
    const key = slots.baseColor.textureIndex;
    const group = byTexture.get(key);
    if (!group) {
      byTexture.set(key, { ...slots, materialIndices: [index] });
      continue;
    }
    if (!sameMaterialImages(group, slots))
      throw new TypeError(`Inconsistent material bindings for texture ${key}`);
    group.materialIndices.push(index);
  }
  const imageBindings = new Map<string, MaterialImageBinding>();
  for (const [id, index] of materialByTextureId) {
    const base = document.materials?.[index]?.pbrMetallicRoughness.baseColorTexture;
    const group = base && byTexture.get(base.index);
    if (!group) throw new TypeError(`Missing material for ${id}`);
    imageBindings.set(id, group);
  }
  return { materialByTextureId, imageBindings };
};

const textureMimeType = (texture: TextureAsset): 'image/png' | 'image/jpeg' => {
  if (texture.source.contentType !== 'image/png' && texture.source.contentType !== 'image/jpeg') {
    throw new Error(`Texture "${texture.id}" is not a core glTF PNG or JPEG image.`);
  }
  return texture.source.contentType;
};

const materialForTexture = (
  texture: TextureAsset,
  index: number,
  masked: boolean,
  forceSingleSided = false,
  mrTexIndex?: number,
  normalTexIndex?: number,
): GltfMaterial =>
  createGltfMaterial(
    texture,
    index,
    masked,
    texture.renderSides === 'double' && !forceSingleSided,
    texture.renderMode === 'emissive',
    undefined,
    forceSingleSided ? `${texture.name} (front-sided)` : texture.name,
    mrTexIndex,
    normalTexIndex,
  );

interface TextureTables {
  readonly samplers: GltfSampler[];
  readonly materials: GltfMaterial[];
  readonly images: GltfImage[];
  readonly gltfTextures: GltfTexture[];
}

interface CompiledGltfTextures
  extends TextureTables, Pick<BoundGltf, 'materialByTextureId' | 'imageBindings'> {
  readonly singleSidedMaterialByTextureId: ReadonlyMap<string, number>;
  readonly uvRectByTextureId: ReadonlyMap<string, MegaAtlasRect>;
}

const embeddedTextureImage = (
  document: ExportAdaptedDocument,
  texture: TextureAsset,
  mimeType: 'image/png' | 'image/jpeg',
  writer: GltfBinaryWriter,
  options: GltfBuildOptions,
): GltfImage => {
  const resolved =
    options.resolvedTextures?.get(texture.id) ??
    (texture.raster !== undefined
      ? { bytes: encodeCanonicalPng(rasterizeTexture(document, texture)), contentType: 'image/png' }
      : undefined);
  const checked = requireResolvedTexture(
    texture,
    resolved === undefined ? undefined : new Map([[texture.id, resolved]]),
  );
  return {
    bufferView: writer.addBufferView(checked.bytes),
    mimeType,
    name: texture.name,
  };
};

const appendAuxPbrTexture = (
  texture: TextureAsset,
  role: Exclude<TextureMapRole, 'baseColor'>,
  writer: GltfBinaryWriter,
  samplers: GltfSampler[],
  images: GltfImage[],
  gltfTextures: GltfTexture[],
): number | undefined => {
  const bytes = resolvePbrMapPngBytes(texture.pbr?.[role]);
  if (!bytes) return undefined;
  const samplerIdx = ensureGltfSampler(samplers, resolveAssetTextureFilter(texture));
  const imgIdx = images.length;
  const label = `${texture.name}_${role === 'metallicRoughness' ? 'mr' : role}`;
  images.push({
    bufferView: writer.addBufferView(bytes),
    mimeType: 'image/png',
    name: label,
  });
  const texIdx = gltfTextures.length;
  gltfTextures.push({ sampler: samplerIdx, source: imgIdx, name: label });
  return texIdx;
};

const appendColorTexture = (
  document: ExportAdaptedDocument,
  texture: TextureAsset,
  writer: GltfBinaryWriter,
  options: GltfBuildOptions,
  samplers: GltfSampler[],
  images: GltfImage[],
  gltfTextures: GltfTexture[],
): number => {
  const mimeType = textureMimeType(texture);
  const samplerIdx = ensureGltfSampler(samplers, resolveAssetTextureFilter(texture));
  const imageIdx = images.length;
  images.push(embeddedTextureImage(document, texture, mimeType, writer, options));
  const baseTexIdx = gltfTextures.length;
  gltfTextures.push({ sampler: samplerIdx, source: imageIdx, name: texture.name });
  return baseTexIdx;
};

const appendPbrTexturesForEntry = (
  texture: TextureAsset,
  writer: GltfBinaryWriter,
  acc: TextureTables,
): Readonly<{ readonly mrTexIdx?: number; readonly normalTexIdx?: number }> => ({
  mrTexIdx: appendAuxPbrTexture(
    texture,
    'metallicRoughness',
    writer,
    acc.samplers,
    acc.images,
    acc.gltfTextures,
  ),
  normalTexIdx: appendAuxPbrTexture(
    texture,
    'normal',
    writer,
    acc.samplers,
    acc.images,
    acc.gltfTextures,
  ),
});

const compileSingleGltfTexture = (
  document: ExportAdaptedDocument,
  texture: TextureAsset,
  writer: GltfBinaryWriter,
  options: GltfBuildOptions,
  usage: NodeTextureUsage,
  acc: TextureTables,
  materialByTextureId: Map<string, number>,
  singleSidedMaterialByTextureId: Map<string, number>,
): void => {
  const baseTexIdx = appendColorTexture(
    document,
    texture,
    writer,
    options,
    acc.samplers,
    acc.images,
    acc.gltfTextures,
  );
  const { mrTexIdx, normalTexIdx } = appendPbrTexturesForEntry(texture, writer, acc);
  const onPlane = usage.planeTextureIds.has(texture.id);
  const onNonPlane = usage.nonPlaneTextureIds.has(texture.id) || !onPlane;
  if (onPlane && !onNonPlane && texture.renderSides === 'double') {
    const ssIdx = acc.materials.length;
    acc.materials.push(materialForTexture(texture, baseTexIdx, true, true, mrTexIdx, normalTexIdx));
    materialByTextureId.set(texture.id, ssIdx);
    singleSidedMaterialByTextureId.set(texture.id, ssIdx);
    return;
  }
  materialByTextureId.set(texture.id, acc.materials.length);
  acc.materials.push(
    materialForTexture(texture, baseTexIdx, onPlane, false, mrTexIdx, normalTexIdx),
  );
  if (onPlane && texture.renderSides === 'double') {
    singleSidedMaterialByTextureId.set(texture.id, acc.materials.length);
    acc.materials.push(materialForTexture(texture, baseTexIdx, true, true, mrTexIdx, normalTexIdx));
  }
};

/** Compile document textures, PBR maps, samplers, images, and materials for GLB export. */
export const compileGltfTextures = (
  document: ExportAdaptedDocument,
  textures: readonly TextureAsset[],
  writer: GltfBinaryWriter,
  options: GltfBuildOptions,
): CompiledGltfTextures => {
  const materialByTextureId = new Map<string, number>();
  const singleSidedMaterialByTextureId = new Map<string, number>();
  const acc = {
    samplers: [] as GltfSampler[],
    materials: [] as GltfMaterial[],
    images: [] as GltfImage[],
    gltfTextures: [] as GltfTexture[],
  };
  const usage = collectNodeTextureUsage(document);
  const packed = packModelMegaAtlases(
    document,
    textures,
    usage,
    writer,
    options.resolvedTextures,
    acc,
    materialByTextureId,
    singleSidedMaterialByTextureId,
  );
  textures.forEach((texture) => {
    if (packed.packedTextureIds.has(texture.id)) return;
    compileSingleGltfTexture(
      document,
      texture,
      writer,
      options,
      usage,
      acc,
      materialByTextureId,
      singleSidedMaterialByTextureId,
    );
  });
  return {
    ...acc,
    ...bindMaterialImages(
      { materials: acc.materials, textures: acc.gltfTextures, images: acc.images },
      materialByTextureId,
    ),
    singleSidedMaterialByTextureId,
    uvRectByTextureId: packed.uvRectByTextureId,
  };
};
