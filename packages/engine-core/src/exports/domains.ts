export * from './domainsCore';
export {
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  type TreeSpeciesId,
  type TreeSpeciesMeta,
} from '../compiler/world/treeCatalog';
export { prepareWorldWorkspaceEntry } from '../compiler/directory/compile';
export { resolveWorldStructures } from '../compiler/directory/world';
export { isWorldPropAsset, WORLD_PROP_IDS } from '../project/world/propIds';
export { compileWorld, type WorldProduct, type WorldStructureCatalog } from '../compiler/world';
export { buildUrbanNightLight } from '../compiler/world/fixtureLights';
export { resolveWorldAmbience, type ResolvedWorldAmbience } from '../compiler/world/ambienceDesign';
export {
  compileAmbienceSoundAssets,
  type AmbienceCompiledSound,
} from '../compiler/world/ambienceAssets';
export {
  assembleWorldGltfBundle,
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
  type WorldChunkArtifact,
  type WorldGltfBundle,
} from '../export/targets/gltf/world/worldGltf';
export {
  buildWorldViewGltfBundle,
  selectVisibleSettlementStructures,
  selectVisibleWorldChunks,
  type WorldViewFrustum,
} from '../export/targets/gltf/world/worldViewScope';
export { buildDeclaredCanopyGlb } from '../export/targets/gltf/world/worldCanopy';
export { buildWorldHorizonGlb } from '../export/targets/gltf/world/worldHorizon';
export {
  buildTerrainPbrAtlas,
  compileTerrainTileSurfaces,
  terrainTileModule,
} from '../export/targets/gltf/world/worldAtlas';
export type { WorldChunkMeta } from '../export/targets/gltf/world/worldChunk';
export { renderWorldTopMapPng } from '../export/targets/gltf/world/worldQa';
export {
  computeWorldPlayableBounds,
  resolveWorldCameraFraming,
  resolveWorldCameraSpawn,
  type WorldCameraOptions,
} from '../export/targets/gltf/world/worldQaCam';
export * from './worldSdk';
export { evaluateWorldAudit } from '../audit/world/evaluate';
