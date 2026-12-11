import type { DeclaredPreviewSpec } from '@ashfox/engine-core';
import type { WorldTimeStage } from '@ashfox/engine-core/exports/worldSdk';

export interface ViewOptions {
  readonly width: number;
  readonly height: number;
  readonly cutaway?: number;
  readonly camera: NonNullable<DeclaredPreviewSpec['camera']>;
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly zoom: number;
  readonly environment: 'studio' | 'day' | 'evening' | 'night';
  readonly background: 'environment' | 'transparent' | 'checker' | 'light' | 'dark';
  readonly clip?: string;
  readonly time: number;
  readonly fps: number;
  readonly duration?: number;
  readonly wireframe: boolean;
  readonly skeleton: boolean;
  readonly textures: boolean;
  readonly scale: number;
  readonly stage: 'final' | 'silhouette' | 'shade' | 'grain' | WorldTimeStage;
  readonly variant?: string;
  readonly texture?: string;
  readonly position?: readonly [number, number, number];
  readonly target?: readonly [number, number, number];
  readonly fov?: number;
  readonly weather?: 'clear' | 'rain' | 'snowstorm' | 'ashfall';
  readonly wetness?: number;
  readonly rain?: number;
  readonly reflections?: 'off' | 'puddle_env' | 'ssr';
  readonly mode: 'motion' | 'turntable' | 'build';
  readonly sheet?: 'turnaround' | 'inspect' | 'exterior' | 'cutaway' | 'interior' | 'flipbook';
}

export type WorldObservationWeather = NonNullable<ViewOptions['weather']>;
export type WorldObservationReflections = NonNullable<ViewOptions['reflections']>;

export interface WorldObservationLook {
  readonly weather: WorldObservationWeather;
  readonly wetness: number;
  readonly rain: number;
  readonly reflections: WorldObservationReflections;
}

export interface WorldObservationPayload {
  readonly manifestUrl: string;
  readonly structures?: Readonly<Record<string, string>>;
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly fovDeg?: number;
  readonly stage?: string;
  readonly look: WorldObservationLook;
  readonly transparent?: boolean;
}

const DEFAULT_RAIN_PRECIP = 0.72;

/** Single authority for resolving declared world weather, wetness, rain, and reflection controls. */
export const resolveWorldObservationLook = (
  v: Pick<ViewOptions, 'weather' | 'wetness' | 'rain' | 'reflections'>,
): WorldObservationLook => {
  const weather: WorldObservationWeather = v.weather ?? 'clear';
  const rain = v.rain ?? (weather === 'rain' ? DEFAULT_RAIN_PRECIP : 0);
  const wetness = v.wetness ?? (rain > 0 ? rain : 0);
  const reflections: WorldObservationReflections = v.reflections ?? 'puddle_env';
  return { weather, wetness, rain, reflections };
};

export const DEFAULT_VIEW: ViewOptions = {
  width: 640,
  height: 360,
  camera: 'perspective',
  zoom: 1,
  environment: 'studio',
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
