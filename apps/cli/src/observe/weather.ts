import { BuildFailure } from '@ashfox/asset-build';
import {
  resolveWorldObservationLook,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import type { Prepared } from './contract';

const fail = (message: string): never => {
  throw new BuildFailure('observe.option', message, 2);
};

/** Fail-closed world-only weather look options: `weather`, `wetness`, `rain`, `reflections`. */
export const assertWorldWeatherOptions = (kind: Prepared['kind'], v: ViewOptions): void => {
  if ([v.weather, v.wetness, v.rain, v.reflections].every((x) => x === undefined)) return;
  if (kind !== 'world') fail('weather, wetness, rain, and reflections require a world source');
  if (v.camera === 'top')
    fail(
      'world preview with camera = "top" does not support weather, wetness, rain, or reflections',
    );
  try {
    resolveWorldObservationLook(v);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
};
