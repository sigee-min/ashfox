import type { TextureAsset } from '../../../../model';
import { resolveAssetTextureFilter } from '../../../../model/textureFilter';
import { decodeBase64Bytes } from '../../../../textures/textureRecipe/base64';
import type { ExportAdaptedDocument } from '../../../adapter';
import {
  canonicalTextureBytes,
  createTextureExportFile,
  type MaterializedTextureFile,
} from '../../../texture';
import { ensureGltfSampler, type MegaAtlasRect } from './atlasPack';
import type { GltfBinaryWriter } from '../mesh/binary';
import type { GltfBuildOptions } from '../build';
import type { GltfImage, GltfMaterial, GltfSampler, GltfTexture } from '../contract';
import { createGltfMaterial } from './material';
import { collectNodeTextureUsage, packModelMegaAtlases, type NodeTextureUsage } from './megaAtlas';
import { requireResolvedTexture } from './textures';

const textureExtension = (texture: TextureAsset): 'png' | 'jpg' =>
  texture.source.contentType === 'image/jpeg' ? 'jpg' : 'png';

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
  readonly textureFiles: MaterializedTextureFile[];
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
  index: number,
  suffix: string,
  base64: string | undefined,
  textureDirectory: string,
  imageStorage: 'embedded' | 'external',
  writer: GltfBinaryWriter,
  samplers: GltfSampler[],
  images: GltfImage[],
  gltfTextures: GltfTexture[],
  textureFiles: MaterializedTextureFile[],
): number | undefined => {
  if (!base64) return undefined;
  const bytes = decodeBase64Bytes(base64);
  const samplerIdx = ensureGltfSampler(samplers, resolveAssetTextureFilter(texture));
  const imgIdx = images.length;
  const label = `${texture.name}_${suffix}`;
  if (imageStorage === 'embedded') {
    images.push({
      bufferView: writer.addBufferView(bytes),
      mimeType: 'image/png',
      name: label,
    });
  } else {
    images.push({
      uri: `textures/texture_${index}_${suffix}.png`,
      mimeType: 'image/png',
      name: label,
    });
    textureFiles.push({
      kind: 'binary',
      role: 'texture',
      path: `${textureDirectory}/texture_${index}_${suffix}.png`,
      contentType: 'image/png',
      data: bytes,
    });
  }
  const texIdx = gltfTextures.length;
  gltfTextures.push({ sampler: samplerIdx, source: imgIdx, name: label });
  return texIdx;
};

const appendColorTexture = (
  document: ExportAdaptedDocument,
  texture: TextureAsset,
  index: number,
  textureDirectory: string,
  imageStorage: 'embedded' | 'external',
  writer: GltfBinaryWriter,
  options: GltfBuildOptions,
  samplers: GltfSampler[],
  images: GltfImage[],
  gltfTextures: GltfTexture[],
  textureFiles: MaterializedTextureFile[],
): number => {
  const mimeType = textureMimeType(texture);
  const samplerIdx = ensureGltfSampler(samplers, resolveAssetTextureFilter(texture));
  const imageIdx = images.length;
  if (imageStorage === 'embedded') {
    images.push(embeddedTextureImage(document, texture, mimeType, writer, options));
  } else {
    const extension = textureExtension(texture);
    images.push({ uri: `textures/texture_${index}.${extension}`, mimeType, name: texture.name });
    textureFiles.push(
      createTextureExportFile(
        document,
        texture,
        `${textureDirectory}/texture_${index}.${extension}`,
      ),
    );
  }
  const baseTexIdx = gltfTextures.length;
  gltfTextures.push({ sampler: samplerIdx, source: imageIdx, name: texture.name });
  return baseTexIdx;
};

const appendPbrTexturesForEntry = (
  texture: TextureAsset,
  index: number,
  textureDirectory: string,
  imageStorage: 'embedded' | 'external',
  writer: GltfBinaryWriter,
  acc: Omit<
    CompiledGltfTextures,
    'materialByTextureId' | 'singleSidedMaterialByTextureId' | 'uvRectByTextureId'
  >,
): Readonly<{ readonly mrTexIdx?: number; readonly normalTexIdx?: number }> => ({
  mrTexIdx: appendAuxPbrTexture(
    texture,
    index,
    'mr',
    texture.pbr?.metallicRoughnessPngBase64,
    textureDirectory,
    imageStorage,
    writer,
    acc.samplers,
    acc.images,
    acc.gltfTextures,
    acc.textureFiles,
  ),
  normalTexIdx: appendAuxPbrTexture(
    texture,
    index,
    'normal',
    texture.pbr?.normalPngBase64,
    textureDirectory,
    imageStorage,
    writer,
    acc.samplers,
    acc.images,
    acc.gltfTextures,
    acc.textureFiles,
  ),
});

const compileSingleGltfTexture = (
  document: ExportAdaptedDocument,
  texture: TextureAsset,
  index: number,
  textureDirectory: string,
  imageStorage: 'embedded' | 'external',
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
    index,
    textureDirectory,
    imageStorage,
    writer,
    options,
    acc.samplers,
    acc.images,
    acc.gltfTextures,
    acc.textureFiles,
  );
  const { mrTexIdx, normalTexIdx } = appendPbrTexturesForEntry(
    texture,
    index,
    textureDirectory,
    imageStorage,
    writer,
    acc,
  );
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

/** Compile document textures, PBR maps, samplers, images, and materials for glTF export. */
export const compileGltfTextures = (
  document: ExportAdaptedDocument,
  textures: readonly TextureAsset[],
  textureDirectory: string,
  imageStorage: 'embedded' | 'external',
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
    textureFiles: [] as MaterializedTextureFile[],
  };
  const usage = collectNodeTextureUsage(document);
  const packed =
    options.packMegaAtlas && imageStorage === 'embedded'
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
  textures.forEach((texture, index) => {
    if (packed.packedTextureIds.has(texture.id)) return;
    compileSingleGltfTexture(
      document,
      texture,
      index,
      textureDirectory,
      imageStorage,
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
