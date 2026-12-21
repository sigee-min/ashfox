/** Atlas packing consumes binary assets without loading the directory compiler. */
export {
  readGltfTextureFilter,
  resolvePackedAtlasFilter,
  textureFilterSampling,
  type TextureFilter,
} from '../model/textureFilter';
export { encodeCanonicalPng } from '../textures/textureRecipe/png';
export {
  decodePngBytesRgba,
  readPngBytesDimensions,
  validatePngBytes,
} from '../audit/raster/pngDecode';
export { extendPaddedAtlas, maxAtlasPageSize, packMaxRectsAtlas } from '../textures/atlas/maxRects';
export type { AtlasPlacement } from '../textures/atlas/contract';
export {
  bakeNormalVarianceMipChain,
  type BakeNormalVarianceInput,
  type BakeNormalVarianceResult,
  type NormalVarianceLayerChain,
  type NormalVarianceMipLevel,
} from '../textures/atlas/normalVariance';
export {
  blitAtlasAuxChannel,
  blitPaddedRgba,
  encodeAtlasPng,
} from '../export/targets/gltf/material/atlasPack';
export { encodeGlbContainer, parseGlbContainer } from '../export/targets/gltf/mesh/glb';
export type {
  GltfAccessor,
  GltfBufferView,
  GltfDocument,
  GltfImage,
  GltfKhrTextureTransform,
  GltfMaterial,
  GltfMesh,
  GltfPrimitive,
  GltfSampler,
  GltfTexture,
  GltfTextureInfo,
} from '../export/targets/gltf/contract';
export {
  MAX_DECODED_VIEW_BYTES,
  meshoptDecodedSize,
  decodeMeshoptGltfView,
  encodeMeshoptGltfView,
  type MeshoptViewSpec,
} from '../export/targets/gltf/mesh/meshopt';
