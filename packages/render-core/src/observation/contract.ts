import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
  type ResolvedLook,
} from '../../../../packages/library/sdk/spec/look';
import {
  readCameraOverrides,
  unknownCameraField,
  type CameraOverrides,
  type ResolvedCamera,
} from '../../../../packages/library/sdk/spec/camera';
import type { DeclaredPreviewSpec } from '@ashfox/engine-core';
import { environment } from '../../../library/sdk/spec/ambient';
import type { WorldTimeStage } from '../../../library/sdk/spec/timeStages';

export interface ViewOptions {
  readonly width: number;
  readonly height: number;
  readonly cutaway?: number;
  readonly camera: NonNullable<DeclaredPreviewSpec['camera']>;
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly zoom: number;
  readonly look?: DeclaredPreviewSpec['look'];
  readonly background: 'environment' | 'transparent' | 'checker' | 'light' | 'dark';
  readonly clip?: string;
  readonly time: number;
  readonly fps: number;
  readonly duration?: number;
  readonly wireframe: boolean;
  readonly skeleton: boolean;
  readonly textures: boolean;
  readonly scale: number;
  readonly stage: 'final' | WorldTimeStage;
  readonly variant?: string;
  readonly texture?: string;
  readonly position?: readonly [number, number, number];
  readonly target?: readonly [number, number, number];
  readonly resolvedCamera?: ResolvedCamera;
  readonly resolvedLook?: ResolvedLook;
  readonly quality?: DeclaredPreviewSpec['quality'];
  readonly weather?: DeclaredPreviewSpec['weather'];
  readonly wetness?: number;
  readonly rain?: number;
  readonly mode: 'motion' | 'turntable' | 'build';
  readonly sheet?: 'turnaround' | 'inspect' | 'exterior' | 'cutaway' | 'interior' | 'flipbook';
}

export type RenderControls = Pick<ViewOptions, 'look' | 'quality'> & {
  readonly cameraOverrides?: CameraOverrides;
};

const readCameraControls = (
  preset: string | undefined,
  assignments: readonly string[],
): CameraOverrides => {
  const fields: Record<string, unknown> = Object.create(null);
  if (preset !== undefined) fields.preset = preset;
  for (const assignment of assignments) {
    const [key, raw, ...rest] = assignment.split('=').map((value) => value.trim());
    if (!key || !raw || rest.length) throw new Error('Expected --camera-set key=value');
    if (!['fov', 'focus', 'ev'].includes(key)) throw new Error(unknownCameraField(key));
    const field = key === 'ev' ? 'ev_compensation' : key;
    if (Object.hasOwn(fields, field)) throw new Error('Duplicate camera field "' + field + '"');
    fields[field] = key === 'focus' ? raw : Number(raw);
  }
  return readCameraOverrides(fields);
};

export const RENDER_QUALITY = 'high';

export const readRenderControls = (input: {
  readonly cameraPreset?: string;
  readonly cameraSet?: readonly string[];
  readonly look?: string;
  readonly quality?: string;
}): RenderControls => {
  const { look, quality } = input;
  if (look !== undefined && !isLookPreset(look)) throw new Error(`Invalid look "${look}"`);
  if (quality !== undefined && !isQualityTier(quality))
    throw new Error(`Invalid quality "${quality}"`);
  const cameraOverrides =
    input.cameraPreset !== undefined || input.cameraSet?.length
      ? readCameraControls(input.cameraPreset, input.cameraSet ?? [])
      : undefined;
  return {
    ...(cameraOverrides && { cameraOverrides }),
    ...(look && { look }),
    ...(quality && { quality }),
  };
};

const isLookPreset = (value: string): value is NonNullable<ViewOptions['look']> =>
  /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/u.test(value);

const isQualityTier = (value: string): value is keyof typeof LOOK_QUALITY_TIERS =>
  Object.hasOwn(LOOK_QUALITY_TIERS, value);

export type WorldObservationWeather = NonNullable<ViewOptions['weather']>;

export interface WorldObservationLook {
  readonly quality: NonNullable<ViewOptions['quality']>;
  readonly weather: WorldObservationWeather;
  readonly wetness: number;
  readonly rain: number;
}

export interface WorldObservationPayload {
  readonly manifestUrl: string;
  /** Where the page finds the KTX2 transcoder, which a bundled observer cannot resolve. */
  readonly transcoder?: { readonly jsUrl: string; readonly wasmUrl: string };
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly resolvedCamera: ResolvedCamera;
  readonly stage?: string;
  readonly look: WorldObservationLook;
  readonly resolvedLook: ResolvedLook;
  readonly transparent?: boolean;
}

const isUnitFraction = (value: number | undefined): boolean =>
  value === undefined || (Number.isFinite(value) && value >= 0 && value <= 1);

type WorldLookInput = Pick<ViewOptions, keyof WorldObservationLook>;

export const validateWorldObservationLook = (v: WorldLookInput): void => {
  if (v.quality !== undefined && !isQualityTier(v.quality))
    throw new Error(`world preview does not support quality = "${v.quality}"`);
  if (v.weather !== undefined && !Object.hasOwn(environment.profiles, v.weather))
    throw new Error(`world preview does not support weather = "${v.weather}"`);
  if (!isUnitFraction(v.wetness) || !isUnitFraction(v.rain))
    throw new Error('world preview wetness and rain must be in [0, 1]');
};

export const resolveWorldObservationLook = (v: WorldLookInput): WorldObservationLook => {
  validateWorldObservationLook(v);
  const weather = v.weather ?? 'clear';
  const rain = v.rain ?? environment.profiles[weather].wetness;
  const wetness = v.wetness ?? rain;
  return { quality: v.quality ?? RENDER_QUALITY, weather, wetness, rain };
};

export const DEFAULT_VIEW: ViewOptions = {
  width: 640,
  height: 360,
  camera: 'perspective',
  zoom: 1,
  background: 'environment',
  time: 0,
  fps: 10,
  wireframe: false,
  skeleton: false,
  textures: true,
  scale: 1,
  stage: 'final',
  mode: 'motion',
};

export interface StudioOptions {
  readonly resolvedCamera?: ResolvedCamera;
  readonly quality: LookQualityTier;
  readonly backdrop: 'sky' | 'neutral';
  readonly look: ResolvedLook;
  /** Light rooms only through real openings and emitters, and encode through the HDR post graph. */
  readonly enclosed?: boolean;
}

export interface StudioView extends ViewOptions {
  readonly studio: StudioOptions;
  readonly twilight?: StudioOptions['look'];
}

export const captureStudio = (v: ViewOptions, asset: ResolvedLook): StudioView['studio'] => ({
  look: v.resolvedLook ?? asset,
  quality: v.quality ?? RENDER_QUALITY,
  backdrop: v.background === 'environment' ? 'sky' : 'neutral',
});
