export { evaluateWorldAudit } from '../audit/world/evaluate';
export { prepareWorldWorkspaceEntry } from '../compiler/directory/compileWorld';
export { collectWorldFixtureFiles } from '../compiler/directory/compileWorld';
export { type WorldProduct } from '../compiler/world';
export { compileAmbienceSoundAssets } from '../compiler/world/ambienceAssets';
export { resolveWorldAmbience } from '../compiler/world/ambienceDesign';
export { compileDirectoryWorkspace, type DirectoryProduct } from './workspace';
export {
  assembleWorldGltfBundle,
  prepareWorldChunk,
  type WorldChunkDraft,
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
  visitWorldChunkArtifacts,
  type WorldGltfBundle,
} from '../export/targets/gltf/world/worldGltf';
export { buildDeclaredCanopyGlb } from '../export/targets/gltf/world/worldCanopy';
export {
  buildTerrainLayerIndex,
  buildTerrainMipChain,
  extractReachableWorldLayerIndex,
  extractTerrainLayerSlice,
  proveLayerRemapTotality,
  terrainMipLevelCount,
  type MeshoptDecodeFn,
  type TerrainChannelMode,
  type TerrainLayerIndex,
  type TerrainLayerRemapProof,
  type TerrainMipLevel,
} from '../export/targets/gltf/world/terrainLayers';
export { buildWorldHorizonGlb } from '../export/targets/gltf/world/worldHorizon';
export {
  buildStructureGlbParts,
  exportStructureGlbParts,
  type StructureGlbParts,
} from '../export/targets/gltf/structure/structureGltf';
export {
  readWorldManifest,
  worldChunkFile,
  worldNpcFile,
  type WorldManifestWire,
  type WorldNpcFileKind,
} from '../../../../packages/library/sdk/spec/worldManifest';
export {
  PCG_CHUNK_PAYLOAD_LIMIT_BYTES,
  buildHlodPyramid,
  buildLeafLodChain,
  encodeTileBinary,
  stitchPyramidTile,
  updateHlodLeaf,
  type PcgHlodBuildResult,
  type PcgHlodOptions,
  type PcgHlodTile,
  type PcgLandmarkInput,
  type PcgLandmarkProxy,
  type PcgTileSummary,
} from '../export/targets/gltf/world/pcg/pyramid';
export {
  auditTileMesh,
  auditTileSeam,
  type PcgEdgeLookup,
  type PcgEdgeProfile,
  type PcgEdgeSide,
  type PcgMeshAudit,
  type PcgNeighborLevels,
  type PcgSeamAudit,
  type PcgTileCoord,
  type PcgTileMesh,
} from '../export/targets/gltf/world/pcg/seams';
export {
  type PcgFieldSample,
  type PcgFieldSampler,
  type PcgMaterialWeight,
  type PcgTileLevel,
  type PcgVec3,
} from '../export/targets/gltf/world/pcg/weathering';
export {
  PcgConstraintError,
  ownerCell,
  tileContains,
  type Bounds2,
  type PcgFieldTileCoord,
  type PcgGraph,
  type PcgSourceSpan,
  type PcgTileConfig,
  type TileAddress,
} from '../compiler/world/pcg/graph';
export { type Vec2 } from '../model/identity';
export {
  collectOneRingIds,
  createPcgRegionPlan,
  type AccessMode,
  type ArchetypeCandidate,
  type ArchetypeRule,
  type BridgeSpan,
  type CornerSupport,
  type ElevationPolicy,
  type FoundationPlan,
  type ParcelIntent,
  type PcgCaveRegion,
  type PcgFeatureSpec,
  type PcgInputDigests,
  type PcgLandformKind,
  type PcgMacroSpec,
  type PcgMacroSummary,
  type PcgParcelExtent,
  type PcgRegionPlan,
  type PcgRegionSpec,
  type PcgRouteExtent,
  type PcgSpatialPartition,
  type PcgTileBucket,
  type ResolvedParcel,
  type RouteIntent,
  type SkirtDescriptor,
  type SkirtKind,
  type SpeciesRule,
} from '../compiler/world/pcg/plan';
export {
  PCG_OCCUPANCY_FLAGS,
  buildNavPortalsAndSeams,
  combineSupportDigest,
  computeOneRingSupportDigests,
  emitTileOwnership,
  type PcgCaveEmission,
  type PcgClimateTile,
  type PcgCollisionSeam,
  type PcgHabitatSummary,
  type PcgHeightField,
  type PcgNavPortal,
  type PcgOccupancyField,
  type PcgParcelField,
  type PcgRegionTile,
  type PcgSeamSide,
  type PcgSupportDigest,
  type PcgWaterTile,
} from '../compiler/world/pcg/ownership';
export {
  computePcgDirtyClosure,
  updatePcgRegionCache,
  type PcgCacheOptions,
  type PcgDirtyClosure,
  type PcgDirtyReason,
  type PcgIncrementalResult,
  type PcgRegionCache,
} from '../compiler/world/pcg/invalidation';
export {
  PCG_DEFAULT_CELLS_PER_PAGE,
  PCG_DEFAULT_MAX_IN_FLIGHT_BYTES,
  createCreditBoundedSink,
  type PcgArtifactSink,
  type PcgSinkStats,
} from '../export/targets/gltf/world/pcg/artifacts';
export {
  bindPlacementsToArchetypes,
  compilePcgArchetypeRegistry,
  resolvePlacementSocketWorld,
  type PcgArchetypeArtifact,
  type PcgArchetypeRegistry,
  type PcgArchetypeSocket,
  type PcgArchetypeSource,
  type PcgMeshPrimitiveData,
} from '../export/targets/gltf/world/pcg/archetypes';
export {
  decodePcgNavWalkable,
  encodePcgHeightSidecar,
  encodePcgNavSidecar,
  encodePcgTileMeshGlb,
  validatePcgArtifactSet,
} from '../export/targets/gltf/world/pcg/sidecars';
export {
  compareHlodSummaries,
  regionTileToFieldSampler,
  summarizeRegionTile,
  type PcgRegionSummary,
} from '../export/targets/gltf/world/pcg/reduce';
export {
  publishPcgRegion,
  type PcgPublishOptions,
  type PcgPublishResult,
  type PcgPublishStats,
  type PcgPublishedState,
  type PcgTileBakeOutput,
  type PcgTileBakeTask,
  type PcgTileBakeWorker,
} from '../export/targets/gltf/world/pcg/publish';
