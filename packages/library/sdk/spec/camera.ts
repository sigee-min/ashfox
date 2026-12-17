import { isWireRecord, wireRecordError, wireRequired } from './wire.ts';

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
export const CAMERA_LENS_WIRE = {
  viewKind: wireRequired('enum', CAMERA_VIEW_KINDS),
  preset: wireRequired('text'),
  fov: wireRequired('positive'),
  focus: wireRequired('enum', CAMERA_FOCUS_MODES),
  distance: wireRequired('positive'),
};
export const CAMERA_EXPOSURE_WIRE = {
  exposureEv: wireRequired('finite'),
  evCompensation: wireRequired('finite'),
  targetEv: wireRequired('finite'),
};
// Whole stops that keep exp2(EV) normal and exp2(EV) / 0.6 finite in float32.
const checkExposureEv = (field: string, ev: number): void => {
  if (ev < -126 || ev > 127) throw new Error(field + ' must be in [-126, 127]');
};

// Distance is packed even when tracking is active (it is the fallback).
export const CAMERA_LENS_LIMITS = {
  minDistance: 2 ** -149,
  maxFinite: (2 - 2 ** -23) * 2 ** 127,
  minFov: 15,
  maxFov: 110,
} as const;

const checkCameraBounds = (camera: Readonly<Record<string, unknown>>): void => {
  const { minDistance, maxFinite, minFov, maxFov } = CAMERA_LENS_LIMITS;
  const distance = Number(camera.distance);
  if (distance < minDistance || distance > maxFinite)
    throw new Error('camera.distance must fit positive Float32');
  if (Number(camera.fov) < minFov || Number(camera.fov) > maxFov)
    throw new Error(`camera.fov must be in [${minFov}, ${maxFov}]`);
};
function assertResolvedCamera(value: unknown): asserts value is ResolvedCamera {
  const error = wireRecordError(
    value,
    { ...CAMERA_LENS_WIRE, exposure: wireRequired('record') },
    'camera',
    true,
  );
  if (error || !isWireRecord(value)) throw new Error(error ?? 'camera must be an object');
  const exposure = value.exposure;
  const exposureError = wireRecordError(exposure, CAMERA_EXPOSURE_WIRE, 'camera.exposure', true);
  if (exposureError || !isWireRecord(exposure))
    throw new Error(exposureError ?? 'camera.exposure must be an object');
  checkCameraBounds(value);
  const target = Number(exposure.targetEv);
  if (target !== Number(exposure.exposureEv) + Number(exposure.evCompensation))
    throw new Error('camera.exposure targetEv must equal exposureEv plus evCompensation');
  checkExposureEv('camera.exposure.targetEv', target);
}
/** Closed reader shared by compilation and the world wire schema. */
export const readResolvedCamera = (value: unknown): ResolvedCamera => {
  assertResolvedCamera(value);
  return value;
};
const CAMERA_INPUT_WIRE = {
  preset: CAMERA_LENS_WIRE.preset,
  fov: CAMERA_LENS_WIRE.fov,
  focus: CAMERA_LENS_WIRE.focus,
  distance: CAMERA_LENS_WIRE.distance,
  ev_compensation: CAMERA_EXPOSURE_WIRE.evCompensation,
};
export const unknownCameraField = (key: string): string => 'Unknown camera field "' + key + '"';
/** Validates one authored field with the same rules as resolved camera records. */
export const cameraFieldError = (key: string, value: unknown): string | null => {
  if (!Object.hasOwn(CAMERA_INPUT_WIRE, key)) return unknownCameraField(key);
  const rule = CAMERA_INPUT_WIRE[key as keyof typeof CAMERA_INPUT_WIRE];
  const error = wireRecordError({ [key]: value }, { [key]: rule }, 'camera', true);
  if (error) return error;
  try {
    if (key === 'ev_compensation') checkExposureEv('camera.ev_compensation', Number(value));
    checkCameraBounds({ [key]: value });
  } catch (err) {
    return String(err);
  }
  return null;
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
