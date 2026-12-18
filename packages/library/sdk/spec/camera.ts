import { isWireRecord, wireRecordError, wireRequired, type WireTable } from './wire.ts';

export type CameraPresetId = string;
export const CAMERA_VIEW_KINDS = ['world_spawn', 'world_preview', 'model', 'structure'] as const;
export type CameraViewKind = (typeof CAMERA_VIEW_KINDS)[number];
export const CAMERA_FOCUS_MODES = ['auto_center', 'subject', 'distance'] as const;
interface CameraPresetFields {
  readonly fov: number;
  readonly focus: (typeof CAMERA_FOCUS_MODES)[number];
  readonly distance: number;
  readonly ev_compensation: number;
}
export type CameraOverrides = Readonly<Partial<CameraPresetFields> & { preset?: CameraPresetId }>;
export interface ResolvedCamera {
  readonly viewKind: CameraViewKind;
  readonly preset: CameraPresetId;
  readonly fov: number;
  readonly focus: CameraPresetFields['focus'];
  readonly distance: number;
  readonly exposure: {
    /** Base EV from the selected look, before camera compensation. */
    readonly exposureEv: number;
    readonly evCompensation: number;
    /** The compiler adds evCompensation once for fixed exposure EV. */
    readonly targetEv: number;
  };
}

// Distance is packed even when tracking is active (it is the fallback).
export const CAMERA_LENS_LIMITS = {
  minDistance: 2 ** -149,
  maxFinite: (2 - 2 ** -23) * 2 ** 127,
  minFov: 15,
  maxFov: 110,
} as const;

export const CAMERA_LENS_WIRE = {
  viewKind: wireRequired('enum', CAMERA_VIEW_KINDS),
  preset: wireRequired('text'),
  fov: wireRequired('positive', undefined, {
    unit: 'deg',
    min: CAMERA_LENS_LIMITS.minFov,
    max: CAMERA_LENS_LIMITS.maxFov,
  }),
  focus: wireRequired('enum', CAMERA_FOCUS_MODES),
  distance: wireRequired('positive', undefined, {
    unit: 'm',
    min: CAMERA_LENS_LIMITS.minDistance,
    max: CAMERA_LENS_LIMITS.maxFinite,
  }),
} as const satisfies WireTable;

// Whole stops that keep exp2(EV) normal and exp2(EV) / 0.6 finite in float32.
export const CAMERA_EXPOSURE_WIRE = {
  exposureEv: wireRequired('finite', undefined, { unit: 'ev' }),
  evCompensation: wireRequired('finite', undefined, { unit: 'ev' }),
  targetEv: wireRequired('finite', undefined, { unit: 'ev', min: -126, max: 127 }),
} as const satisfies WireTable;

export const CAMERA_WIRE = {
  ...CAMERA_LENS_WIRE,
  exposure: wireRequired('record', undefined, { ref: 'CameraExposure' }),
} as const satisfies WireTable;

export const CAMERA_WIRES = {
  Camera: CAMERA_WIRE,
  CameraExposure: CAMERA_EXPOSURE_WIRE,
} as const;

function assertResolvedCamera(value: unknown): asserts value is ResolvedCamera {
  const error = wireRecordError(value, CAMERA_WIRE, 'camera', true, CAMERA_WIRES);
  if (error || !isWireRecord(value)) throw new Error(error ?? 'camera must be an object');
  const exposure = value.exposure as Readonly<Record<string, unknown>>;
  if (Number(exposure.targetEv) !== Number(exposure.exposureEv) + Number(exposure.evCompensation)) {
    throw new Error('camera.exposure targetEv must equal exposureEv plus evCompensation');
  }
}

/** Closed reader shared by compilation and the world wire schema. */
export const readResolvedCamera = (value: unknown): ResolvedCamera => {
  assertResolvedCamera(value);
  return value;
};

const CAMERA_INPUT_WIRE: WireTable = {
  preset: CAMERA_LENS_WIRE.preset,
  fov: CAMERA_LENS_WIRE.fov,
  focus: CAMERA_LENS_WIRE.focus,
  distance: CAMERA_LENS_WIRE.distance,
  ev_compensation: wireRequired('finite', undefined, { unit: 'ev', min: -126, max: 127 }),
};

export const unknownCameraField = (key: string): string => 'Unknown camera field "' + key + '"';

/** Validates one authored field with the same rules as resolved camera records. */
export const cameraFieldError = (key: string, value: unknown): string | null => {
  if (!Object.hasOwn(CAMERA_INPUT_WIRE, key)) return unknownCameraField(key);
  return wireRecordError({ [key]: value }, { [key]: CAMERA_INPUT_WIRE[key]! }, 'camera', true);
};

function assertCameraOverrides(value: unknown): asserts value is CameraOverrides {
  if (!isWireRecord(value)) throw new Error('camera must be an object');
  for (const [key, field] of Object.entries(value)) {
    const error = cameraFieldError(key, field);
    if (error) throw new Error(error);
  }
}

export const readCameraOverrides = (value: unknown): CameraOverrides => {
  assertCameraOverrides(value);
  return value;
};
