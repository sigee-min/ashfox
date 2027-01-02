import {
  PBR_MAP_KEYS,
  type TextureAsset,
  type TexturePbrMapRaster,
} from '../../../../model/texture';
import { resolveAssetTextureFilter } from '../../../../model/textureFilter';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import {
  createCanonicalTextureRaster,
  rasterizeTexture,
} from '../../../../textures/textureRecipe/raster';
import type { ExportAdaptedDocument } from '../../../adapter';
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
import type { GltfBinaryWriter } from '../mesh/binary';
import { ensureGltfSampler, pushGltfImageTexture, type MegaAtlasRect } from './atlasPack';
import { bindChannelIndex } from './channelIndex';
import { channelImage, channelLayout } from '../../../../textures/channels';
import type { ChannelLayout } from '../../../../../../library/sdk/spec/channels';
import { createGltfMaterial, crownSpecular } from './material';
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
  ) {
    throw new TypeError('Invalid GLB texture reference');
  }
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
    if (!sameMaterialImages(group, slots)) {
      throw new TypeError(`Inconsistent material bindings for texture ${key}`);
    }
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
  readonly channels: ChannelLayout | undefined;
}

const resolveBaseBytes = (
  document: ExportAdaptedDocument,
  texture: TextureAsset,
  options: GltfBuildOptions,
): Uint8Array => {
  const resolved =
    options.resolvedTextures?.get(texture.id) ??
    (texture.raster !== undefined
      ? { bytes: encodeCanonicalPng(rasterizeTexture(document, texture)), contentType: 'image/png' }
      : undefined);
  return requireResolvedTexture(
    texture,
    resolved === undefined ? undefined : new Map([[texture.id, resolved]]),
  ).bytes;
};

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
  if (texture.source.contentType !== 'image/png' && texture.source.contentType !== 'image/jpeg') {
    throw new Error(`Texture "${texture.id}" is not a core glTF PNG or JPEG image.`);
  }
  const samplerIdx = ensureGltfSampler(acc.samplers, resolveAssetTextureFilter(texture));
  const baseTexIdx = pushGltfImageTexture(
    resolveBaseBytes(document, texture, options),
    texture.name,
    samplerIdx,
    writer,
    acc,
    texture.source.contentType,
  );
  const pushPbrTex = (raster: TexturePbrMapRaster | undefined, suffix: string) =>
    raster
      ? pushGltfImageTexture(
          encodeCanonicalPng(
            createCanonicalTextureRaster(raster.width, raster.height, raster.rgba),
          ),
          `${texture.name}_${suffix}`,
          samplerIdx,
          writer,
          acc,
        )
      : undefined;
  const mrTexIdx = pushPbrTex(texture.pbr?.metallicRoughness, 'mr');
  const normalTexIdx = pushPbrTex(texture.pbr?.normal, 'normal');
  const onPlane = usage.planeTextureIds.has(texture.id);
  const onNonPlane = usage.nonPlaneTextureIds.has(texture.id) || !onPlane;
  if (onPlane && !onNonPlane && texture.renderSides === 'double') {
    const ssIdx =
      acc.materials.push(
        materialForTexture(texture, baseTexIdx, true, true, mrTexIdx, normalTexIdx),
      ) - 1;
    materialByTextureId.set(texture.id, ssIdx);
    singleSidedMaterialByTextureId.set(texture.id, ssIdx);
    return;
  }
  materialByTextureId.set(
    texture.id,
    acc.materials.push(
      materialForTexture(texture, baseTexIdx, onPlane, false, mrTexIdx, normalTexIdx),
    ) - 1,
  );
  if (onPlane && texture.renderSides === 'double') {
    singleSidedMaterialByTextureId.set(
      texture.id,
      acc.materials.push(
        materialForTexture(texture, baseTexIdx, true, true, mrTexIdx, normalTexIdx),
      ) - 1,
    );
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
  const acc: TextureTables = {
    samplers: [],
    materials: [],
    images: [],
    gltfTextures: [],
  };
  const channels = channelLayout(textures);
  const usage = collectNodeTextureUsage(document, options.budget?.kind === 'vehicle');
  const packed = packModelMegaAtlases(
    document,
    textures,
    usage,
    writer,
    options.resolvedTextures,
    acc,
    materialByTextureId,
    singleSidedMaterialByTextureId,
    channels,
  );
  for (const texture of textures) {
    if (packed.packedTextureIds.has(texture.id)) continue;
    const first = acc.materials.length;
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
    if (channels && texture.raster?.channels) {
      const { width, height } = texture;
      const png = encodeCanonicalPng(
        createCanonicalTextureRaster(width, height, channelImage(texture, channels)),
      );
      const base = acc.materials[first]!.pbrMetallicRoughness.baseColorTexture!.index;
      bindChannelIndex(png, [width, height], base, writer, acc);
    }
    if (texture.materialEffects) {
      const rects = [...(usage.effectRects.get(texture.id)?.values() ?? [])];
      if (!rects.length) throw new Error('Missing material effect face binding');
      const binding = { surface: texture.id, slots: texture.materialEffects, rects };
      for (const material of acc.materials.slice(first))
        material.extras = { ...material.extras, ashfoxMaterialEffects: binding };
    }
  }
  for (const id of usage.crownTextureIds) {
    const index = singleSidedMaterialByTextureId.get(id) ?? materialByTextureId.get(id)!;
    const mat = acc.materials[index]!;
    mat.extensions = { ...mat.extensions, ...crownSpecular(true) };
  }
  return {
    ...acc,
    channels,
    ...bindMaterialImages(
      { materials: acc.materials, textures: acc.gltfTextures, images: acc.images },
      materialByTextureId,
    ),
    singleSidedMaterialByTextureId,
    uvRectByTextureId: packed.uvRectByTextureId,
  };
};
