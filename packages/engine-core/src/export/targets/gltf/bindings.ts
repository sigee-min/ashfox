import { PBR_MAP_KEYS } from '../../../model/texture';
import type { BoundGltf, MaterialImages } from './build';
import type { GltfDocument, GltfMaterial } from './contract';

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
  const imageBindings = new Map<string, MaterialImages>();
  for (const [id, index] of materialByTextureId) {
    const material = document.materials?.[index];
    if (!material) throw new TypeError(`Missing material for ${id}`);
    imageBindings.set(id, materialImages(document, material));
  }
  return { materialByTextureId, imageBindings };
};
