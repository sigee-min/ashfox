import type { BoundGltf } from './build';
import type { GltfDocument } from './contract';

/** Resolve each source through its emitted base texture, including shared atlas members. */
export const bindBaseImages = (
  document: GltfDocument,
  materialByTextureId: ReadonlyMap<string, number>,
): Pick<BoundGltf, 'baseImages' | 'materialByTextureId'> => {
  const bindings = new Map<string, { textureIndex: number; imageIndex: number }>();
  for (const [id, material] of materialByTextureId) {
    const textureIndex =
      document.materials?.[material]?.pbrMetallicRoughness.baseColorTexture?.index;
    if (textureIndex === undefined) throw new TypeError(`Missing base material texture for ${id}`);
    const imageIndex = document.textures?.[textureIndex]?.source;
    if (imageIndex === undefined) throw new TypeError(`Missing base texture for ${id}`);
    bindings.set(id, { textureIndex, imageIndex });
  }
  return { materialByTextureId, baseImages: bindings };
};
