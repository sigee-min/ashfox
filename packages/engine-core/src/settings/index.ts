export {
  DEFAULT_ASHFOX_SETTINGS,
  SettingsInputError,
  type AshfoxAuditSettings,
  type AshfoxBlockSettings,
  type AshfoxSettings,
  type AshfoxSettingsOverride,
  type AshfoxWaterSettings,
  type AshfoxWorldSettings,
  type BlockTilePx,
  type DeepPartial,
  type TerrainTilePx,
} from './contract';
export {
  SETTINGS_DESCRIPTORS,
  hasSettingsOverride,
  mergeSettingsOverrides,
  resolveSettings,
  resolveSettingsValue,
  validateSettingsLayer,
  type SettingsDescriptor,
} from './resolve';
export {
  MAX_SURFACE_ATLAS_PX,
  MAX_SURFACE_TILE_PX,
  SURFACE_TILE_SIZES,
  isSurfaceTilePx,
} from '../../../../packages/library/sdk/spec/surface';
export {
  WORLD_ATMO_TUNING,
  ASHFOX_WATER_COMPOSITE_LAYER,
  WORLD_WATER_TUNING,
} from '../../../../packages/library/sdk/spec';

/** Formats a numeric constant with a decimal point for GLSL/HLSL/GDShader float literals. */
export const formatShaderFloat = (value: number): string =>
  Number.isInteger(value) ? `${value}.0` : String(value);
