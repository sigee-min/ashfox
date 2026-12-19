/**
 * Engine-core Voxel GI & connected-canopy SDK export barrel (Track A, #3047).
 * Consumed by build-time module discovery in #3050.
 */

export {
  VOXEL_GI_ATLAS_COLS,
  VOXEL_GI_ATLAS_HEIGHT,
  VOXEL_GI_ATLAS_ROWS,
  VOXEL_GI_ATLAS_WIDTH,
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_BRICK_STRIDE,
  VOXEL_GI_CELL_COUNT,
  VOXEL_GI_NEUTRAL_SAMPLE,
  VOXEL_GI_SCHEMA_VERSION,
  VOXEL_GI_SLICE_HEIGHT,
  VOXEL_GI_SLICE_WIDTH,
  VOXEL_GI_TIERS,
  CANOPY_DEFORM_SPEC,
  CANOPY_FRINGE_SPEC,
  CANOPY_TRANSMISSION_SPEC,
  VoxelGiBrickPool,
  blendVolumeNormal,
  computeCanopyVolumeField,
  createVoxelGiBrick,
  evalBrickIndirect,
  evalCanopyDisp,
  evalCanopyTransmission,
  exchangeBrickBorders,
  injectLpvBrick,
  propagateLpvStep,
  shouldEmitFaceFringe,
  solveVoxelGiBrick,
  subVoxelCoverage,
  validateVoxelGiBrick,
  validateVoxelGiChunkMeta,
  voxelGiAtlasTexel,
  voxelGiBrickKey,
  voxelGiCellIndex,
  type CanopyVolumeField,
  type SubVoxelBoxLike,
  type VoxelGiBrick,
  type VoxelGiChunkMeta,
  type VoxelGiSample,
  type VoxelGiTier,
  type VoxelGiTierConfig,
} from '../../../../library/sdk/spec/voxelGi';

export { bakeChunkGiBrick } from '../../export/targets/gltf/world/worldLightBake';
export {
  chunkSubVoxelCoverage,
  extractChunkGiMeta,
} from '../../export/targets/gltf/world/worldChunkVolume';
