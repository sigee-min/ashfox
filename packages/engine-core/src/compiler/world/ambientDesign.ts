import { catalogReader } from '../../project/workspace/graph/libraries';
import type { PackageDependency } from '../../project/workspace/contract';
import { resolveAmbientEffects } from './ambientEffects';

/** Projects the canonical SDK environment payload from the selected ambient records. */
export const projectSdkEnvironment = (
  readSource: (path: string) => string | undefined,
  libraries: readonly PackageDependency[],
) => {
  const { presets, weather } = resolveAmbientEffects(
    'environment.ashfox',
    catalogReader(readSource, libraries),
  ).ambient;
  return {
    effects: Object.fromEntries(
      Object.entries(presets).map(([id, { motion, weather: condition, requiresRadius }]) => [
        id,
        { motion, weather: condition, requiresRadius },
      ]),
    ),
    profiles: Object.fromEntries(
      Array.from(weather, ([id, { profile, impact, wetness, cloud, puddleLevel, rippleRate }]) => {
        const { response: _ignored, ...base } = profile as typeof profile & { response?: unknown };
        return [id, { ...base, impact, wetness, cloud, puddleLevel, rippleRate }];
      }),
    ),
  };
};
