import { BuildFailure } from '@ashfox/asset-build';
import type { ViewOptions } from '@ashfox/render-core/observation/contract';
import type { Prepared } from './contract';

const WORLD_WEATHERS = new Set(['clear', 'rain', 'snowstorm', 'ashfall']);
const WORLD_REFLECTIONS = new Set(['off', 'puddle_env', 'ssr']);

const fail = (message: string): never => {
  throw new BuildFailure('observe.option', message, 2);
};

const isUnitFraction = (value: number | undefined): boolean =>
  value === undefined || (Number.isFinite(value) && value >= 0 && value <= 1);

/** Fail-closed world-only weather look options: `weather`, `wetness`, `rain`, `reflections`. */
export const assertWorldWeatherOptions = (kind: Prepared['kind'], v: ViewOptions): void => {
  if ([v.weather, v.wetness, v.rain, v.reflections].every((x) => x === undefined)) return;
  if (kind !== 'world') fail('weather, wetness, rain, and reflections require a world source');
  if (v.camera === 'top')
    fail(
      'world preview with camera = "top" does not support weather, wetness, rain, or reflections',
    );
  if (v.weather !== undefined && !WORLD_WEATHERS.has(v.weather))
    fail(`world preview does not support weather = "${v.weather}"`);
  if (v.reflections !== undefined && !WORLD_REFLECTIONS.has(v.reflections))
    fail(`world preview does not support reflections = "${v.reflections}"`);
  if (!isUnitFraction(v.wetness) || !isUnitFraction(v.rain))
    fail('world preview wetness and rain must be in [0, 1]');
};
