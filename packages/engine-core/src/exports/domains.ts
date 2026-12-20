export * from './domainsCore';
export * from './world';
export { type TreeSpeciesId } from '../compiler/world/treeCatalog';
export { resolveWorldStructures } from '../compiler/directory/world';
export { compileWorld, type WorldStructureCatalog } from '../compiler/world';
export { type ResolvedWorldAmbience } from '../compiler/world/ambienceDesign';
export { type AmbienceCompiledSound } from '../compiler/world/ambienceAssets';
export {
  selectVisibleSettlementStructures,
  selectVisibleWorldChunks,
  type WorldViewFrustum,
} from '../export/targets/gltf/world/worldViewScope';
export { bakeSurfaceTexture } from '../textures/surface/kernel';
export {
  packGutteredSurfaceAtlas,
  packSurfaceAtlas,
} from '../export/targets/gltf/world/worldAtlasCustom';
export {
  PbrPackValidationError,
  assertSurfaceTilePx,
  bakePbrSurfaceTile,
  measureMipBleed,
  packGutteredAtlasSheet,
  resolvePbrMapPack,
  type AtlasSheetSpec,
  type PbrMapBytesInput,
  type ResolvedPbrMapSet,
} from '../textures/surface/pbrPack';
export {
  PbrPngDecodeError,
  decodePbrPngMap,
  type DecodedPbrPng,
  type PbrPngDecodeLimits,
} from '../textures/textureRecipe/png';

export { renderWorldTopMapPng } from '../export/targets/gltf/world/worldQa';
export { resolveWorldCameraFraming } from '../export/targets/gltf/world/worldQaCam';
export * from './worldSdk';
