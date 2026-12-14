import {
  AMBIENT_PRESET_IDS,
  AMBIENT_PRESET_RULES,
  ambientRetirement,
} from '../../../../library/sdk/spec/ambient';
import { readSdkCoreFile } from '../library';

const list = (ids: readonly string[]) => ids.map((id) => JSON.stringify(id)).join(', ');

export const ambientWire = () =>
  [
    `private static readonly string[] AmbientIds = { ${list(AMBIENT_PRESET_IDS)} };`,
    `private static readonly string[] RadiusPresets = { ${list(AMBIENT_PRESET_IDS.filter((id) => AMBIENT_PRESET_RULES[id].requiresRadius))} };`,
    readSdkCoreFile('unity', 'AmbientWire.cs'),
  ].join('\n        ');

export const ambientModels = () => {
  const cases = AMBIENT_PRESET_IDS.map((id) => {
    const { motion, weather } = AMBIENT_PRESET_RULES[id];
    const { shape, pattern } = ambientRetirement(id);
    return `case "${id}": return new AmbientRule(${id}, ${motion.initSpeedY}f, ${motion.spreadSpeed}f, "${weather}", "${shape}", ${JSON.stringify(pattern)});`;
  });
  return readSdkCoreFile('unity', 'AmbientModels.cs')
    .replace('// @ashfox:presets', `public WorldAmbientPreset ${AMBIENT_PRESET_IDS.join(', ')};`)
    .replace('// @ashfox:rules', cases.join('\n                '));
};
