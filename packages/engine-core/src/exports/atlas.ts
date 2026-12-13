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
  blitAtlasAuxChannel,
  blitPaddedRgba,
  wrapCanonicalRgba,
} from '../export/targets/gltf/material/atlasPack';
export { encodeGlbContainer, parseGlbContainer } from '../export/targets/gltf/mesh/glb';
export {
  decodeMeshoptGltfView,
  encodeMeshoptGltfView,
  type MeshoptViewSpec,
} from '../export/targets/gltf/mesh/meshopt';
