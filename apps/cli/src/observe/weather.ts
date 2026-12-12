import { BuildFailure } from '@ashfox/asset-build';
import {
  validateWorldObservationLook,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import type { Prepared } from './contract';

const fail = (message: string): never => {
  throw new BuildFailure('observe.option', message, 2);
};

/** Fail-closed world-only look options. */
export const assertWorldWeatherOptions = (kind: Prepared['kind'], v: ViewOptions): void => {
  if ([v.quality, v.weather, v.wetness, v.rain].every((x) => x === undefined)) return;
  if (v.quality !== undefined) {
    if (kind !== 'world') fail('quality requires a world source');
    if (v.camera === 'top') fail('world preview with camera = "top" does not support quality');
  }
  if (kind !== 'world') fail('weather, wetness, and rain require a world source');
  if (v.camera === 'top')
    fail('world preview with camera = "top" does not support weather, wetness, or rain');
  try {
    validateWorldObservationLook(v);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
};
