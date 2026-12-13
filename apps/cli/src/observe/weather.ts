import { BuildFailure } from '@ashfox/asset-build';
import {
  validateWorldObservationLook,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import type { Prepared } from './contract';

const fail = (message: string): never => {
  throw new BuildFailure('observe.option', message, 2);
};

const assertLightingOptions = (kind: Prepared['kind'], v: ViewOptions): void => {
  if (v.quality !== undefined || v.look !== undefined) {
    if (kind === 'sprite' || kind === 'sound') fail('look and quality require a 3D source');
    if (kind === 'world' && v.camera === 'top')
      fail('world preview with camera = "top" does not support quality or look');
  }
};

/** Only 3D views use lighting and only world views use weather. */
export const assertWorldWeatherOptions = (kind: Prepared['kind'], v: ViewOptions): void => {
  assertLightingOptions(kind, v);
  if (v.weather !== undefined || v.wetness !== undefined || v.rain !== undefined) {
    if (kind !== 'world') fail('weather, wetness, and rain require a world source');
    if (v.camera === 'top')
      fail('world preview with camera = "top" does not support weather, wetness, or rain');
  }
  try {
    validateWorldObservationLook(v);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
};
