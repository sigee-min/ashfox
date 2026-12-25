import { type RecordScope } from '../../project/stdlib/records';
import { resolveAmbientEffects } from './ambientEffects';

/** Projects the canonical SDK environment payload directly from `std` ambient records. */
export const projectSdkEnvironment = (
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
) => {
  const { presets, weather } = resolveAmbientEffects(
    'environment.ashfox',
    readSource,
    workspace,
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
