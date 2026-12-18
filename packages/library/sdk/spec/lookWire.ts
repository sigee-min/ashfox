import { checkWireRecord } from './worldWire.ts';
import { LOOK_ANCHOR_STAGES, type ResolvedLook } from './look.ts';
import {
  isWireHex,
  isWireRecord,
  isWireWhole,
  wireOptional,
  wireRecordError,
  wireRequired,
  type WireTable,
} from './wire.ts';

/** Closed key set of `grade` shared by `ResolvedLook` and world manifest `atmosphere`. */
export const LOOK_GRADE_WIRE = {
  warmRgb: wireRequired('rgb8'),
  coolRgb: wireRequired('rgb8'),
} as const satisfies WireTable;

/** Closed key set of `clouds` shared by `ResolvedLook` and world manifest `atmosphere`. */
export const LOOK_CLOUDS_WIRE = {
  altitude: wireRequired('finite', undefined, { unit: 'm' }),
  coverage: wireRequired('finite', undefined, { min: 0, max: 1 }),
} as const satisfies WireTable;

/** Closed key set of `valleyMist` shared by `ResolvedLook` and world manifest `atmosphere`. */
export const LOOK_VALLEY_MIST_WIRE = {
  altitude: wireRequired('finite', undefined, { unit: 'm' }),
  density: wireRequired('finite', undefined, { min: 0, max: 1 }),
} as const satisfies WireTable;

export const LOOK_SKY_WIRE = {
  zenithRgb: wireRequired('rgb8'),
  horizonRgb: wireRequired('rgb8'),
  haloRgb: wireRequired('rgb8'),
  horizonGlow: wireRequired('finite'),
  alpenglow: wireRequired('finite'),
  mieHalo: wireRequired('finite'),
} as const satisfies WireTable;

export const LOOK_SUN_WIRE = {
  keyRgb: wireRequired('vec3'),
  elevationDeg: wireRequired('finite', undefined, { unit: 'deg' }),
  azimuthDeg: wireRequired('finite', undefined, { unit: 'deg' }),
} as const satisfies WireTable;

export const LOOK_BOUNCE_WIRE = {
  skyRgb: wireRequired('vec3'),
  groundRgb: wireRequired('rgb8'),
  ambientRgb: wireRequired('vec3'),
} as const satisfies WireTable;

export const LOOK_FOG_WIRE = {
  color: wireRequired('hex'),
  density: wireRequired('nonneg'),
  warmMix: wireRequired('finite'),
  heightFalloff: wireRequired('nonneg'),
} as const satisfies WireTable;

export const RESOLVED_LOOK_WIRE = {
  preset: wireRequired('text'),
  sky: wireRequired('record', undefined, { ref: 'LookSky' }),
  sun: wireRequired('record', undefined, { ref: 'LookSun' }),
  bounce: wireRequired('record', undefined, { ref: 'LookBounce' }),
  fog: wireRequired('record', undefined, { ref: 'LookFog' }),
  clouds: wireRequired('record', undefined, { ref: 'LookClouds' }),
  valleyMist: wireOptional('record', undefined, { ref: 'LookValleyMist' }),
  exposureEv: wireRequired('finite', undefined, { unit: 'ev' }),
  grade: wireRequired('record', undefined, { ref: 'LookGrade' }),
  blockLightRgb: wireRequired('rgb8'),
  nightEmissiveGain: wireRequired('nonneg'),
  anchorStage: wireRequired('enum', LOOK_ANCHOR_STAGES),
} as const satisfies WireTable;

/**
 * Closed key set of the manifest `atmosphere` record: the wire projection of
 * the compiler's resolved look (`ResolvedLook` in `look.ts`). `fromLook`
 * declares the single source path used by native runtimes when projecting a
 * standalone GLB `ResolvedLook` into an atmosphere record.
 */
export const WORLD_ATMOSPHERE_WIRE = {
  preset: wireRequired('text', undefined, { fromLook: ['preset'] }),
  sunElevationDeg: wireRequired('finite', undefined, {
    unit: 'deg',
    fromLook: ['sun', 'elevationDeg'],
  }),
  sunAzimuthDeg: wireRequired('finite', undefined, {
    unit: 'deg',
    fromLook: ['sun', 'azimuthDeg'],
  }),
  sunKeyRgb: wireRequired('vec3', undefined, { fromLook: ['sun', 'keyRgb'] }),
  skyBounceRgb: wireRequired('vec3', undefined, { fromLook: ['bounce', 'skyRgb'] }),
  groundBounceRgb: wireRequired('rgb8', undefined, { fromLook: ['bounce', 'groundRgb'] }),
  fogColor: wireRequired('hex', undefined, { fromLook: ['fog', 'color'] }),
  fogDensity: wireRequired('finite', undefined, { fromLook: ['fog', 'density'] }),
  fogHeightFalloff: wireRequired('nonneg', undefined, { fromLook: ['fog', 'heightFalloff'] }),
  clouds: wireRequired('record', undefined, { ref: 'LookClouds', fromLook: ['clouds'] }),
  valleyMist: wireOptional('record', undefined, {
    ref: 'LookValleyMist',
    fromLook: ['valleyMist'],
  }),
  alpenglow: wireRequired('finite', undefined, { fromLook: ['sky', 'alpenglow'] }),
  mieHalo: wireRequired('finite', undefined, { fromLook: ['sky', 'mieHalo'] }),
  exposureEv: wireRequired('finite', undefined, { unit: 'ev', fromLook: ['exposureEv'] }),
  grade: wireRequired('record', undefined, { ref: 'LookGrade', fromLook: ['grade'] }),
  blockLightRgb: wireRequired('rgb8', undefined, { fromLook: ['blockLightRgb'] }),
  nightEmissiveGain: wireRequired('nonneg', undefined, { fromLook: ['nightEmissiveGain'] }),
} as const satisfies WireTable;

export const LOOK_WIRES = {
  WorldAtmosphere: WORLD_ATMOSPHERE_WIRE,
  ResolvedLook: RESOLVED_LOOK_WIRE,
  LookSky: LOOK_SKY_WIRE,
  LookSun: LOOK_SUN_WIRE,
  LookBounce: LOOK_BOUNCE_WIRE,
  LookFog: LOOK_FOG_WIRE,
  LookClouds: LOOK_CLOUDS_WIRE,
  LookValleyMist: LOOK_VALLEY_MIST_WIRE,
  LookGrade: LOOK_GRADE_WIRE,
} as const;

const failLookWire = (message: string): never => {
  throw new Error(message);
};

export const isLookHex = isWireHex;

export const readLookHex = (
  value: unknown,
  label: string,
  fail: (message: string) => never = failLookWire,
): string => (isWireHex(value) ? value : fail(`${label} must be a #RRGGBB color`));

/** Validates that `value` is a 3-tuple of integer sRGB bytes in `0..255`. */
export const checkLookRgb8 = (
  value: unknown,
  label: string,
  fail: (message: string) => never = failLookWire,
): void => {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !Array.from(value).every((v: unknown) => isWireWhole(v, 0) && Number(v) <= 255)
  ) {
    fail(`${label} must contain three sRGB bytes`);
  }
};

function assertResolvedLook(value: unknown): asserts value is ResolvedLook {
  const error = wireRecordError(value, RESOLVED_LOOK_WIRE, 'look', true, LOOK_WIRES);
  if (error !== null || !isWireRecord(value)) failLookWire(error ?? 'look must be an object');
}

/** Closed reader for `ResolvedLook` shared by compilation and `glb` `extras.ashfox.look`. */
export const readResolvedLook = (value: unknown): ResolvedLook => {
  assertResolvedLook(value);
  return value;
};

export const checkWorldAtmosphere = (atmosphere: unknown): void => {
  if (atmosphere === undefined) return;
  checkWireRecord(atmosphere, WORLD_ATMOSPHERE_WIRE, 'atmosphere', true, LOOK_WIRES);
};
