import {
  AMBIENCE_ACOUSTIC_SPACES,
  WORLD_AMBIENCE_TUNING,
} from '../../../../library/sdk/spec/ambience';
import { AMBIENCE_RAIN_REGION } from '../../../../library/sdk/spec/ambienceWire';
import { effectRules } from '../../../../library/sdk/spec/ambient';
import { WORLD_AMBIENT_PRESET_WIRE } from '../../../../library/sdk/spec/ambientWire';
import { readSdkCoreFile } from '../library';

const ids = Object.keys(effectRules) as (keyof typeof effectRules)[];
const list = (ids: readonly string[]) => ids.map((id) => JSON.stringify(id)).join(', ');

export const ambientModels = () => {
  const cases = ids.map((id) => {
    const { motion, weather } = effectRules[id];
    return `case "${id}": return new AmbientRule(${id}, ${motion.initSpeedY}f, ${motion.spreadSpeed}f, "${weather}");`;
  });
  return readSdkCoreFile('unity', 'AmbientModels.cs')
    .replace('// @ashfox:presets', `public WorldAmbientPreset ${ids.join(', ')};`)
    .replace(
      '// @ashfox:binding',
      Object.entries(WORLD_AMBIENT_PRESET_WIRE)
        .filter(([, rule]) => rule.required)
        .map(([field, { kind }]) => {
          const cast =
            kind === 'flag'
              ? '(bool)'
              : kind === 'text' || kind === 'enum'
                ? '(string)'
                : '(float)(double)';
          return field + ' = ' + cast + 'row["' + field + '"],';
        })
        .join('\n                    '),
    )
    .replace('// @ashfox:rules', cases.join('\n                '));
};

export const ambienceModels = () =>
  [
    readSdkCoreFile('unity', 'AmbienceMath.cs').replace(
      '// @ashfox:ambience-tuning',
      [
        ...Object.entries(WORLD_AMBIENCE_TUNING).map(
          ([name, value]) => `internal const double ${name} = ${value}d;`,
        ),
        `internal const string RainRegion = ${JSON.stringify(AMBIENCE_RAIN_REGION)};`,
        `internal static readonly string[] Spaces = { ${list(AMBIENCE_ACOUSTIC_SPACES)} };`,
      ].join('\n        '),
    ),
    readSdkCoreFile('unity', 'AmbienceGrid.cs'),
  ].join('\n');
