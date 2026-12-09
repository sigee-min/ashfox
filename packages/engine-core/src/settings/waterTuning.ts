export {
  ASHFOX_REFL_DETAIL_LAYER,
  ASHFOX_WATER_COMPOSITE_LAYER,
  WORLD_WATER_TUNING,
} from '../../../../library/sdk/spec';

/** Formats a numeric constant with a decimal point for GLSL/HLSL/GDShader float literals. */
export const formatShaderFloat = (value: number): string =>
  Number.isInteger(value) ? `${value}.0` : String(value);
