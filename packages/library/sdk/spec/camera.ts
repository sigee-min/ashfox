import { isWireRecord, wireRecordError, wireRequired } from './wire.ts';

export const CAMERA_PRESET_IDS = [
  'natural_eye',
  'cinematic_vista',
  'street_level',
  'portrait_subject',
  'product_studio',
  'fixed_exposure',
] as const;
export type CameraPresetId = (typeof CAMERA_PRESET_IDS)[number];
export const CAMERA_VIEW_KINDS = ['world_spawn', 'world_preview', 'model', 'structure'] as const;
export type CameraViewKind = (typeof CAMERA_VIEW_KINDS)[number];
export const CAMERA_FOCUS_MODES = ['auto_center', 'subject', 'distance'] as const;
const CAMERA_EXPOSURE_MODES = ['auto', 'manual'] as const;
const CAMERA_METERING_MODES = ['center_weighted', 'average'] as const;
interface CameraPresetFields {
  readonly fov: number;
  readonly aperture: number;
  readonly focus: (typeof CAMERA_FOCUS_MODES)[number];
  readonly distance: number;
  readonly max_coc_px: number;
  readonly exposure_mode: (typeof CAMERA_EXPOSURE_MODES)[number];
  readonly ev_compensation: number;
  readonly min_ev: number;
  readonly max_ev: number;
  readonly brighten_ev_per_sec: number;
  readonly darken_ev_per_sec: number;
  readonly metering: (typeof CAMERA_METERING_MODES)[number];
}
export type CameraOverrides = Readonly<Partial<CameraPresetFields> & { preset?: CameraPresetId }>;
export interface ResolvedCamera {
  readonly viewKind: CameraViewKind;
  readonly preset: CameraPresetId;
  readonly fov: number;
  readonly aperture: number;
  readonly focus: CameraPresetFields['focus'];
  readonly distance: number;
  readonly maxCocPx: number;
  readonly exposure: {
    readonly mode: CameraPresetFields['exposure_mode'];
    /** Base EV from the selected look, before camera compensation. */
    readonly exposureEv: number;
    readonly evCompensation: number;
    /** The compiler adds evCompensation once for auto metering bias or fixed manual EV. */
    readonly targetEv: number;
    readonly minEv: number;
    readonly maxEv: number;
    readonly brightenEvPerSec: number;
    readonly darkenEvPerSec: number;
    readonly metering: CameraPresetFields['metering'];
  };
}
export const CAMERA_LENS_WIRE = {
  viewKind: wireRequired('enum', CAMERA_VIEW_KINDS),
  preset: wireRequired('enum', CAMERA_PRESET_IDS),
  fov: wireRequired('positive'),
  aperture: wireRequired('positive'),
  focus: wireRequired('enum', CAMERA_FOCUS_MODES),
  distance: wireRequired('positive'),
  maxCocPx: wireRequired('nonneg'),
};
export const CAMERA_EXPOSURE_WIRE = {
  mode: wireRequired('enum', CAMERA_EXPOSURE_MODES),
  exposureEv: wireRequired('finite'),
  evCompensation: wireRequired('finite'),
  targetEv: wireRequired('finite'),
  minEv: wireRequired('finite'),
  maxEv: wireRequired('finite'),
  brightenEvPerSec: wireRequired('positive'),
  darkenEvPerSec: wireRequired('positive'),
  metering: wireRequired('enum', CAMERA_METERING_MODES),
};
// Whole stops that keep exp2(EV) normal and exp2(EV) / 0.6 finite in float32.
const checkExposureEv = (field: string, ev: number): void => {
  if (ev < -126 || ev > 127) throw new Error(field + ' must be in [-126, 127]');
};

// Distance is packed even when tracking is active (it is the fallback).
export const CAMERA_LENS_LIMITS = {
  minDistance: 2 ** -149,
  // Limit reciprocal aperture to 2^64. With focal < 0.1 m, the
  // guarded depth ratios contribute at most 1e8 and pixels/m < 1e11 (int32 height).
  minAperture: 2 ** -64,
  // Keep radius normal even at one pixel high after the 1080p scale.
  minCocPx: 2 ** -115,
  maxFinite: (2 - 2 ** -23) * 2 ** 127,
  minFov: 15,
  maxFov: 110,
  maxCocPx: 12,
} as const;

const checkCameraBounds = (camera: Readonly<Record<string, unknown>>): void => {
  const { minDistance, minAperture, maxFinite, minFov, maxFov, minCocPx, maxCocPx } =
    CAMERA_LENS_LIMITS;
  const distance = Number(camera.distance);
  const aperture = Number(camera.aperture);
  const radius = Number(camera.maxCocPx);
  if (distance < minDistance || distance > maxFinite)
    throw new Error('camera.distance must fit positive Float32');
  if (aperture < minAperture || aperture > maxFinite)
    throw new Error(`camera.aperture must be in [${minAperture}, ${maxFinite}]`);
  if (Number(camera.fov) < minFov || Number(camera.fov) > maxFov)
    throw new Error(`camera.fov must be in [${minFov}, ${maxFov}]`);
  if (radius > 0 && radius < minCocPx)
    throw new Error('camera.maxCocPx must be zero or at least ' + minCocPx);
  if (radius > maxCocPx) throw new Error('camera.maxCocPx must be at most ' + maxCocPx);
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
  if (Number(exposure.minEv) > Number(exposure.maxEv))
    throw new Error('camera.exposure minEv exceeds maxEv');
  const target = Number(exposure.targetEv);
  if (target !== Number(exposure.exposureEv) + Number(exposure.evCompensation))
    throw new Error('camera.exposure targetEv must equal exposureEv plus evCompensation');
  checkExposureEv('camera.exposure.targetEv', target);
  if (exposure.mode === 'auto') {
    checkExposureEv('camera.exposure.targetEv + minEv', target + Number(exposure.minEv));
    checkExposureEv('camera.exposure.targetEv + maxEv', target + Number(exposure.maxEv));
  }
}
/** Closed reader shared by compilation and the world wire schema. */
export const readResolvedCamera = (value: unknown): ResolvedCamera => {
  assertResolvedCamera(value);
  return value;
};
const CAMERA_INPUT_WIRE = {
  preset: CAMERA_LENS_WIRE.preset,
  fov: CAMERA_LENS_WIRE.fov,
  aperture: CAMERA_LENS_WIRE.aperture,
  focus: CAMERA_LENS_WIRE.focus,
  distance: CAMERA_LENS_WIRE.distance,
  max_coc_px: CAMERA_LENS_WIRE.maxCocPx,
  exposure_mode: CAMERA_EXPOSURE_WIRE.mode,
  ev_compensation: CAMERA_EXPOSURE_WIRE.evCompensation,
  min_ev: CAMERA_EXPOSURE_WIRE.minEv,
  max_ev: CAMERA_EXPOSURE_WIRE.maxEv,
  brighten_ev_per_sec: CAMERA_EXPOSURE_WIRE.brightenEvPerSec,
  darken_ev_per_sec: CAMERA_EXPOSURE_WIRE.darkenEvPerSec,
  metering: CAMERA_EXPOSURE_WIRE.metering,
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
    checkCameraBounds({ [key === 'max_coc_px' ? 'maxCocPx' : key]: value });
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
