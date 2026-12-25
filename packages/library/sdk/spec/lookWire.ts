import { checkWireRecord, failWorldWire } from './worldWire.ts';
import { LOOK_ANCHOR_STAGES, type ResolvedLook } from './look.ts';
import { POST_FILM_GRADE_LIMITS } from './post.ts';
import {
  isWireRecord,
  isWireWhole,
  wireOptional,
  wireRecordError,
  wireRequired,
  type WireTable,
} from './wire.ts';

/** Closed key set of `grade` shared by `ResolvedLook` and world manifest `atmosphere`. */
export const LOOK_GRADE_WIRE = {
  saturation: wireOptional('nonneg'),
  shadowFade: wireOptional('nonneg'),
  highlightFade: wireOptional('nonneg'),
  contrast: wireOptional('nonneg'),
} as const satisfies WireTable;

/** Closed key set of `clouds` shared by `ResolvedLook` and world manifest `atmosphere`. */
export const LOOK_CLOUDS_WIRE = {
  altitude: wireRequired('finite'),
  coverage: wireRequired('finite'),
  density: wireOptional('nonneg'),
  contrast: wireOptional('nonneg'),
} as const satisfies WireTable;

/** Closed key set of `weather` shared by `ResolvedLook` and world manifest `atmosphere`. */
export const LOOK_WEATHER_WIRE = {
  rain: wireRequired('nonneg'),
  wetness: wireRequired('nonneg'),
  puddleLevel: wireRequired('nonneg'),
  rippleRate: wireRequired('nonneg'),
} as const satisfies WireTable;

/** Closed key set of `valleyMist` shared by `ResolvedLook` and world manifest `atmosphere`. */
export const LOOK_VALLEY_MIST_WIRE = {
  altitude: wireRequired('finite'),
  density: wireRequired('finite'),
} as const satisfies WireTable;

export const LOOK_SKY_WIRE = {
  zenithRgb: wireRequired('vec3'),
  horizonRgb: wireRequired('vec3'),
  haloRgb: wireRequired('vec3'),
  horizonGlow: wireRequired('finite'),
  alpenglow: wireRequired('finite'),
  mieHalo: wireRequired('finite'),
} as const satisfies WireTable;

export const LOOK_SUN_WIRE = {
  keyRgb: wireRequired('vec3'),
  elevationDeg: wireRequired('finite'),
  azimuthDeg: wireRequired('finite'),
} as const satisfies WireTable;

export const LOOK_BOUNCE_WIRE = {
  skyRgb: wireRequired('vec3'),
  groundRgb: wireRequired('vec3'),
  ambientRgb: wireRequired('vec3'),
} as const satisfies WireTable;

export const LOOK_FOG_WIRE = {
  color: wireRequired('text'),
  density: wireRequired('nonneg'),
  heightFalloff: wireRequired('nonneg'),
} as const satisfies WireTable;

export const RESOLVED_LOOK_WIRE = {
  preset: wireRequired('text'),
  sky: wireRequired('record'),
  sun: wireRequired('record'),
  bounce: wireRequired('record'),
  fog: wireRequired('record'),
  clouds: wireRequired('record'),
  valleyMist: wireOptional('record'),
  weather: wireOptional('record'),
  exposureEv: wireRequired('finite'),
  grade: wireRequired('record'),
  blockLightRgb: wireRequired('vec3'),
  nightEmissiveGain: wireRequired('nonneg'),
  anchorStage: wireRequired('enum', LOOK_ANCHOR_STAGES),
} as const satisfies WireTable;

const failLookWire = (message: string): never => {
  throw new Error(message);
};

const checkLookRecord = (
  value: unknown,
  wire: WireTable,
  label: string,
): Readonly<Record<string, unknown>> => {
  const error = wireRecordError(value, wire, label, true);
  if (error !== null) failLookWire(error);
  return isWireRecord(value) ? value : failLookWire(`${label} must be an object`);
};

export const isLookHex = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

export const readLookHex = (
  value: unknown,
  label: string,
  fail: (message: string) => never = failLookWire,
): string => (isLookHex(value) ? value : fail(`${label} must be a #RRGGBB color`));

/** Validates that `value` is a 3-tuple of integer sRGB bytes in `0..255`. */
export const checkLookRgb8 = (
  value: unknown,
  label: string,
  fail: (message: string) => never = failLookWire,
): void => {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !Array.from(value).every((v: unknown) => typeof v === 'number' && isWireWhole(v, 0) && v <= 255)
  ) {
    fail(`${label} must contain three sRGB bytes`);
  }
};

const checkLookGrade = (
  grade: Readonly<Record<string, unknown>>,
  label: string,
  fail: (message: string) => never = failLookWire,
): void => {
  for (const key of ['saturation', 'shadowFade', 'highlightFade', 'contrast'] as const) {
    if (grade[key] === undefined) continue;
    const [lo, hi] = POST_FILM_GRADE_LIMITS[key];
    const v = Number(grade[key]);
    if (!Number.isFinite(v) || v < lo || v > hi) {
      fail(`${label}.${key} must be in [${lo}, ${hi}]`);
    }
  }
};

function assertResolvedLook(value: unknown): asserts value is ResolvedLook {
  const doc = checkLookRecord(value, RESOLVED_LOOK_WIRE, 'look');
  const sky = checkLookRecord(doc.sky, LOOK_SKY_WIRE, 'look.sky');
  checkLookRgb8(sky.zenithRgb, 'look.sky.zenithRgb');
  checkLookRgb8(sky.horizonRgb, 'look.sky.horizonRgb');
  checkLookRgb8(sky.haloRgb, 'look.sky.haloRgb');
  checkLookRecord(doc.sun, LOOK_SUN_WIRE, 'look.sun');
  const bounce = checkLookRecord(doc.bounce, LOOK_BOUNCE_WIRE, 'look.bounce');
  checkLookRgb8(bounce.groundRgb, 'look.bounce.groundRgb');
  const fog = checkLookRecord(doc.fog, LOOK_FOG_WIRE, 'look.fog');
  readLookHex(fog.color, 'look.fog.color');
  const clouds = checkLookRecord(doc.clouds, LOOK_CLOUDS_WIRE, 'look.clouds');
  if (Number(clouds.coverage) < 0 || Number(clouds.coverage) > 1) {
    failLookWire('look.clouds.coverage must be in [0, 1]');
  }
  if (doc.valleyMist !== undefined) {
    const mist = checkLookRecord(doc.valleyMist, LOOK_VALLEY_MIST_WIRE, 'look.valleyMist');
    if (Number(mist.density) < 0 || Number(mist.density) > 1) {
      failLookWire('look.valleyMist.density must be in [0, 1]');
    }
  }
  if (doc.weather !== undefined) {
    const w = checkLookRecord(doc.weather, LOOK_WEATHER_WIRE, 'look.weather');
    for (const key of ['rain', 'wetness', 'puddleLevel'] as const) {
      if (Number(w[key]) > 1) failLookWire(`look.weather.${key} must be in [0, 1]`);
    }
  }
  const grade = checkLookRecord(doc.grade, LOOK_GRADE_WIRE, 'look.grade');
  checkLookGrade(grade, 'look.grade');
  checkLookRgb8(doc.blockLightRgb, 'look.blockLightRgb');
}

/** Closed reader for `ResolvedLook` shared by compilation and `glb` `extras.ashfox.look`. */
export const readResolvedLook = (value: unknown): ResolvedLook => {
  assertResolvedLook(value);
  return value;
};

/** Typed `atmosphere` record (see `WORLD_ATMOSPHERE_WIRE`). */
export interface WorldAtmosphereWire {
  readonly preset: string;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  /** Linear sun key light colour times intensity (`ResolvedLook.sun.keyRgb`). */
  readonly sunKeyRgb: readonly [number, number, number];
  /** Linear cool sky bounce fill (`ResolvedLook.bounce.skyRgb`). */
  readonly skyBounceRgb: readonly [number, number, number];
  /** sRGB byte triple (0..255) for warm ground bounce (`ResolvedLook.bounce.groundRgb`). */
  readonly groundBounceRgb: readonly [number, number, number];
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly fogHeightFalloff: number;
  readonly clouds: {
    readonly altitude: number;
    readonly coverage: number;
    readonly density?: number;
    readonly contrast?: number;
  };
  readonly valleyMist?: { readonly altitude: number; readonly density: number };
  readonly weather?: {
    readonly rain: number;
    readonly wetness: number;
    readonly puddleLevel: number;
    readonly rippleRate: number;
  };
  /** Sky-dome alpenglow strength. */
  readonly alpenglow: number;
  /** Sky-dome Mie sun-halo strength. */
  readonly mieHalo: number;
  /** Exposure compensation in stops (EV) from the resolved look. */
  readonly exposureEv: number;
  readonly grade: ResolvedLook['grade'];
  /** sRGB byte triple (0..255) for emissive block light (`ResolvedLook.blockLightRgb`). */
  readonly blockLightRgb: readonly [number, number, number];
  /** Night emissive multiplier for `_LIGHT_ST.y` (`ResolvedLook.nightEmissiveGain`). */
  readonly nightEmissiveGain: number;
}

/**
 * Closed key set of the manifest `atmosphere` record: the wire projection of
 * the compiler's resolved look (`ResolvedLook` in `look.ts`). `preset` is the
 * std look id or `<alias>.<Design>`; `clouds` and `valleyMist` are closed too.
 */
export const WORLD_ATMOSPHERE_WIRE = {
  preset: wireRequired('text'),
  sunElevationDeg: wireRequired('finite'),
  sunAzimuthDeg: wireRequired('finite'),
  sunKeyRgb: wireRequired('vec3'),
  skyBounceRgb: wireRequired('vec3'),
  groundBounceRgb: wireRequired('vec3'),
  fogColor: wireRequired('text'),
  fogDensity: wireRequired('finite'),
  fogHeightFalloff: wireRequired('nonneg'),
  clouds: wireRequired('record'),
  valleyMist: wireOptional('record'),
  weather: wireOptional('record'),
  alpenglow: wireRequired('finite'),
  mieHalo: wireRequired('finite'),
  exposureEv: wireRequired('finite'),
  grade: wireRequired('record'),
  blockLightRgb: wireRequired('vec3'),
  nightEmissiveGain: wireRequired('nonneg'),
} as const satisfies WireTable;

export const checkWorldAtmosphere = (atmosphere: unknown): void => {
  if (atmosphere === undefined) return;
  const atmo = checkWireRecord(atmosphere, WORLD_ATMOSPHERE_WIRE, 'atmosphere', true);
  readLookHex(atmo.fogColor, 'atmosphere.fogColor', failWorldWire);
  const grade = checkWireRecord(atmo.grade, LOOK_GRADE_WIRE, 'atmosphere.grade', true);
  checkLookGrade(grade, 'atmosphere.grade', failWorldWire);
  const clouds = checkWireRecord(atmo.clouds, LOOK_CLOUDS_WIRE, 'atmosphere.clouds', true);
  if (Number(clouds.coverage) < 0 || Number(clouds.coverage) > 1) {
    failWorldWire('atmosphere.clouds.coverage must be in [0, 1]');
  }
  if (atmo.valleyMist !== undefined)
    checkWireRecord(atmo.valleyMist, LOOK_VALLEY_MIST_WIRE, 'atmosphere.valleyMist', true);
  if (atmo.weather !== undefined) {
    const w = checkWireRecord(atmo.weather, LOOK_WEATHER_WIRE, 'atmosphere.weather', true);
    for (const key of ['rain', 'wetness', 'puddleLevel'] as const) {
      if (Number(w[key]) > 1) failWorldWire(`atmosphere.weather.${key} must be in [0, 1]`);
    }
  }
};
