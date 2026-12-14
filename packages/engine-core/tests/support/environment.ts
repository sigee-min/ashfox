import { testWorldAmbient } from './look';

// Reproduce the SDK defaults from parsed standard records without a second content reader.
export const sdkEnvironment = () => {
  const { presets, weather } = testWorldAmbient('environment.ashfox');
  const effects = Object.fromEntries(
    Object.entries(presets).map(([id, { motion, weather, requiresRadius }]) => [
      id,
      { motion, weather, requiresRadius },
    ]),
  );
  const profiles = Object.fromEntries(
    Array.from(weather, ([id, { profile, impact, wetness, cloud }]) => [
      id,
      { ...profile, impact, wetness, cloud },
    ]),
  );
  return { effects, profiles };
};
