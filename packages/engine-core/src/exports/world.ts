export { evaluateWorldAudit } from '../audit/world/evaluate';
export { prepareWorldWorkspaceEntry } from '../compiler/directory/compileWorld';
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
  PCG_QUANT,
  buildPcgGraph,
  createPcgDag,
  fieldDigestHex,
  type PcgBufferLayout,
  type PcgFieldTileCoord,
  type PcgGraph,
  type PcgNodeSpec,
  type PcgStageStats,
  type PcgTileConfig,
} from '../compiler/world/pcg/graph';
export {
  buildMacroSummary,
  evaluateMacroTile,
  sampleMacroSummaryBilinear,
  type PcgFeatureSpec,
  type PcgLandformKind,
  type PcgMacroSpec,
  type PcgMacroSummary,
  type PcgMacroTile,
} from '../compiler/world/pcg/macro';
export {
  evaluateErosionTile,
  type PcgErosionTile,
  type PcgMassBalance,
} from '../compiler/world/pcg/erosion';
export { evaluateWaterTile, type PcgWaterTile } from '../compiler/world/pcg/water';
export {
  BIOME_WEIGHT_CHANNELS,
  evaluateClimateTile,
  type PcgClimateTile,
} from '../compiler/world/pcg/climate';
export { type Vec2 } from '../model/identity';
export {
  PcgConstraintError,
  solveRouteField,
  type Bounds2,
  type BridgeSpan,
  type CompiledCorridor,
  type GradedSample,
  type RouteField,
  type RouteIntent,
  type RouteSolveOptions,
  type RouteStation,
  type PcgSourceSpan,
  type StationQuery,
  type TerrainField,
  type TerrainSample,
  type TileAddress,
} from '../compiler/world/pcg/routes';
export {
  solveParcelField,
  tileOwnedPlacements,
  type AccessMode,
  type ElevationPolicy,
  type ParcelField,
  type ParcelIntent,
  type ParcelSample,
  type ResolvedParcel,
} from '../compiler/world/pcg/parcels';
export {
  solveFoundations,
  type ArchetypeCandidate,
  type ArchetypeRule,
  type CornerSupport,
  type FoundationOptions,
  type FoundationPlan,
  type SkirtDescriptor,
  type SkirtKind,
} from '../compiler/world/pcg/foundations';
export {
  measureEcologyClustering,
  solveTileEcology,
  type EcologyOptions,
  type EcologyStats,
  type SpeciesRule,
  type VegetationPlacement,
} from '../compiler/world/pcg/ecology';
export {
  createPcgRegionPlan,
  lowerWorldToRegionSpec,
  planWorldRegion,
  type PcgCaveRegion,
  type PcgInputDigests,
  type PcgRegionPlan,
  type PcgRegionPlanOptions,
  type PcgRegionSpec,
  type PcgSpatialPartition,
  type PcgTileBucket,
} from '../compiler/world/pcg/plan';
export {
  PCG_OCCUPANCY_FLAGS,
  type PcgCaveEmission,
  type PcgCollisionSeam,
  type PcgHabitatSummary,
  type PcgNavPortal,
  type PcgSeamSide,
} from '../compiler/world/pcg/ownership';
export {
  evaluatePcgRegion,
  evaluatePcgTile,
  type PcgEvaluateOptions,
  type PcgGradeField,
  type PcgHeightField,
  type PcgOccupancyField,
  type PcgParcelField,
  type PcgReadEvent,
  type PcgRegionStats,
  type PcgRegionTile,
  type PcgSupportDigest,
} from '../compiler/world/pcg/evaluate';
export {
  computePcgDirtyClosure,
  updatePcgRegionCache,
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
  summarizeRegionTile,
  type PcgRegionSummary,
} from '../export/targets/gltf/world/pcg/reduce';
export {
  publishPcgRegion,
  type PcgPublishOptions,
  type PcgPublishResult,
  type PcgPublishStats,
  type PcgPublishedState,
  type PcgTileBakeTask,
  type PcgTileBakeWorker,
} from '../export/targets/gltf/world/pcg/publish';
