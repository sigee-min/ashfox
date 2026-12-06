import type { TextureAsset, TexturePbrMapRaster } from '../../../../model/texture';
import { resolveAssetTextureFilter } from '../../../../model/textureFilter';
import { resolvePbrMapPngBytes } from '../../../../textures/pbrMaps';
import type { ExportAdaptedDocument } from '../../../adapter';
import { canonicalTextureBytes } from '../../../texture';
import { ensureGltfSampler, type MegaAtlasRect } from './atlasPack';
import type { GltfBinaryWriter } from '../mesh/binary';
import type { GltfBuildOptions } from '../build';
import type { GltfImage, GltfMaterial, GltfSampler, GltfTexture } from '../contract';
import { createGltfMaterial } from './material';
import { collectNodeTextureUsage, packModelMegaAtlases, type NodeTextureUsage } from './megaAtlas';
import { requireResolvedTexture } from './textures';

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

export interface CompiledGltfTextures {
  readonly samplers: GltfSampler[];
  readonly materials: GltfMaterial[];
  readonly images: GltfImage[];
  readonly gltfTextures: GltfTexture[];
  readonly materialByTextureId: ReadonlyMap<string, number>;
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
      ? { bytes: canonicalTextureBytes(document, texture), contentType: 'image/png' }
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
  suffix: string,
  raster: TexturePbrMapRaster | undefined,
  base64: string | undefined,
  writer: GltfBinaryWriter,
  samplers: GltfSampler[],
  images: GltfImage[],
  gltfTextures: GltfTexture[],
): number | undefined => {
  const bytes = resolvePbrMapPngBytes(raster, base64);
  if (!bytes) return undefined;
  const samplerIdx = ensureGltfSampler(samplers, resolveAssetTextureFilter(texture));
  const imgIdx = images.length;
  const label = `${texture.name}_${suffix}`;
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
  acc: Omit<
    CompiledGltfTextures,
    'materialByTextureId' | 'singleSidedMaterialByTextureId' | 'uvRectByTextureId'
  >,
): Readonly<{ readonly mrTexIdx?: number; readonly normalTexIdx?: number }> => ({
  mrTexIdx: appendAuxPbrTexture(
    texture,
    'mr',
    texture.pbr?.metallicRoughness,
    texture.pbr?.metallicRoughnessPngBase64,
    writer,
    acc.samplers,
    acc.images,
    acc.gltfTextures,
  ),
  normalTexIdx: appendAuxPbrTexture(
    texture,
    'normal',
    texture.pbr?.normal,
    texture.pbr?.normalPngBase64,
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
  acc: Omit<
    CompiledGltfTextures,
    'materialByTextureId' | 'singleSidedMaterialByTextureId' | 'uvRectByTextureId'
  >,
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
  const packed = options.packMegaAtlas
    ? packModelMegaAtlases(
        document,
        textures,
        usage,
        writer,
        options.resolvedTextures,
        acc,
        materialByTextureId,
        singleSidedMaterialByTextureId,
      )
    : {
        packedTextureIds: new Set<string>(),
        uvRectByTextureId: new Map<string, MegaAtlasRect>(),
      };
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
    materialByTextureId,
    singleSidedMaterialByTextureId,
    uvRectByTextureId: packed.uvRectByTextureId,
  };
};
