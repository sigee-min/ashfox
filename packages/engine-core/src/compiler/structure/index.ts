export {
  collectStructureCutBands,
  compileStructureDesignVariants,
  compileStructureUnits,
  evaluateStructure,
  evaluateStructureDesigns,
} from './compile';
export type {
  CompiledInteriorRoom,
  DecodedStructureNbt,
  EmissiveAliases,
  EvaluatedStructureResult,
  GableCellKey,
  InteriorAuditReport,
  PlayableCollider,
  PlayableInteractable,
  PlayableInteriorMeta,
  PlayableLight,
  PlayableStructureMeta,
  PlayableZone,
  StructureAuditDeduction,
  StructureAuditEvaluator,
  StructureAuditGate,
  StructureAuditMetrics,
  StructureAuditPillar,
  StructureAuditProfile,
  StructureAuditReport,
  StructureBakedBatch,
  StructureBakedMesh,
  StructureCustomPlacement,
  StructureFloorMeta,
  StructureGrid,
  StructureLightingField,
  StructureLodLevels,
  StructureOpeningMeta,
  StructureProduct,
  StructurePropInstance,
  StructureRoomMeta,
  StructureSocketMeta,
  StructureStairMeta,
  SubVoxelBoxIR,
  VanillaNbtLoweringIR,
} from './contract';
export { qualifyCustomAssetKey } from './contract';
export { SEMANTIC_INTERIOR_GATE_IDS } from './interior/audit';
export { DIRS4 as DIRS_4 } from './spatial';
export {
  appendDemotedFullBatch,
  appendPackedBatch,
  countMultiQuadSavings,
  createMeshBatchBuffers,
  DEMOTE_UV_EPS,
  finalizeMeshBatchBuffers,
  readableMeshBatch,
  splitRepeatEdges,
} from './mesh/atlasDemote';
export { packStructureBatches } from './mesh/atlasPack';
export {
  buildPackedStructureAtlases,
  buildStructureTileTextures,
  structureTileTextureId,
} from './mesh/atlasSheet';
export {
  appendPackedBounds,
  appendQuadBounds,
  bakeStructureTile,
  cacheBlockState,
  propFaceBounds,
  tileForFace,
  type CachedBlockState,
  type UvRemapRect,
} from './mesh/atlasTiles';
export { createBatchDraft, writeSpecBoxBounds } from './mesh/batch';
export { buildStructureBakedMesh, buildStructureDraft } from './mesh/greedyMesh';
export {
  computeFaceShade,
  prepareStructureLightBake,
  type StructureBatchLight,
} from './mesh/lightBake';
export {
  collectEmissiveAliases,
  collectStructureLights,
  computeStructureLighting,
  FACE_BASIS,
  FACE_CORNER_TABLE,
  isInsideEnclosedRoom,
  isNearEnclosedRoom,
  sampleSkyVisibilitySmooth,
  structureFaceSampler,
  type SurfaceContact,
} from './mesh/lighting';
export { buildStructureLodLevels } from './mesh/lod';
export { ironBarsBoxes, rotateBox, type LocalBoxSpec } from './mesh/shapes';
export { collectBeltCourseLevels, doorPanelTile, shapeBoxSpecs } from './mesh/subvoxel';
export { collectStaticBlockColliders, collectStaticInteriorColliders } from './meta/colliders';
export {
  decodeStructureNbt,
  TAG_COMPOUND,
  TAG_END,
  TAG_INT,
  TAG_LIST,
  TAG_STRING,
} from './meta/nbtRead';
export {
  gridOccupancyQuery,
  isStandCell,
  MAX_STEP_HEIGHT,
  physicsStates,
  stepRise,
  type PhysicsState,
} from './meta/physics';
export { buildPlayableStructureMeta, collectInteriorLights } from './meta/playable';
export {
  CARDINALS,
  classifyFootprintCell,
  classifyRoomCell,
  DIR_OFFSETS6,
  DIRS4,
  DIRS6,
  gableCellKey,
  isEnclosedRoom,
  isOctagonOutside,
  OUTWARD,
  resolveStructureLayerMaterial,
  structureFrameOffset,
  visitRoomPerimeter,
  voxelAt,
} from './spatial';
export {
  describeBlockState,
  isInteriorVoxelDescriptor,
  packCellKey,
  packVoxelKey,
  resolveStructureCatalog,
  type BlockCatalog,
  type BlockDescriptor,
  type BuildingTraits,
  type GridState,
  type StructureCatalog,
} from './tiles';
export {
  extractStructureCrownLobes,
  structureLobesToVariantSpace,
  transformVariantLobeToWorld,
  type AuthoredCanopyLobe,
  type CrownLobe,
} from './tree/crownLobes';
export {
  emitCrownClusterMesh,
  type CrownSpeciesMaterialInfo,
  type CrownVertexOcclusion,
} from './tree/crownMesh';
export { shiftTreeHierarchyXZ, transformTreeHierarchyToWorld } from './tree/hierarchy';
export type { TreeHierarchy, TreeLimb } from './tree/limbSample';
export { emitTreeWoodQuads, type TreeWoodQuad } from './tree/woodMesh';
export {
  emitTrimBoxes,
  resolveStructureTrimProfile,
  type TrimOrientedQuad,
} from './trim/gableTruss';
export {
  resolveTrimProfile,
  type StructureTrimOptions,
  type TrimLibrary,
  type TrimProfile,
  type TrimProfileRegistry,
} from './trim/profile';
