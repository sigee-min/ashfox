import {
  AMBIENCE_ACOUSTIC_SPACES,
  WORLD_AMBIENCE_TUNING,
} from '../../../../library/sdk/spec/ambience';
import { AMBIENCE_RAIN_REGION } from '../../../../library/sdk/spec/ambienceWire';
import { effectRules } from '../../../../library/sdk/spec/ambient';
import { WORLD_AMBIENT_PRESET_WIRE } from '../../../../library/sdk/spec/ambientWire';
import { readSdkCoreFile } from '../library';

const ids = Object.keys(effectRules) as (keyof typeof effectRules)[];
const CAST_BY_KIND: Readonly<Record<string, string>> = {
  flag: '(bool)',
  text: '(string)',
  enum: '(string)',
};

export const ambientModels = () =>
  readSdkCoreFile('unity', 'AmbientModels.cs')
    .replace('// @ashfox:presets', `public WorldAmbientPreset ${ids.join(', ')};`)
    .replace(
      '// @ashfox:binding',
      Object.entries(WORLD_AMBIENT_PRESET_WIRE)
        .filter(([, rule]) => rule.required)
        .map(([f, { kind }]) => `${f} = ${CAST_BY_KIND[kind] ?? '(float)(double)'}row["${f}"],`)
        .join('\n                    '),
    )
    .replace(
      '// @ashfox:rules',
      ids
        .map((id) => {
          const { motion, weather } = effectRules[id];
          return `case "${id}": return new AmbientRule(${id}, ${motion.initSpeedY}f, ${motion.spreadSpeed}f, "${weather}");`;
        })
        .join('\n                '),
    );

export const ambienceModels = () =>
  [
    readSdkCoreFile('unity', 'AmbienceMath.cs').replace(
      '// @ashfox:ambience-tuning',
      [
        ...Object.entries(WORLD_AMBIENCE_TUNING).map(
          ([k, v]) => `internal const double ${k} = ${v}d;`,
        ),
        `internal const string RainRegion = ${JSON.stringify(AMBIENCE_RAIN_REGION)};`,
        `internal static readonly string[] Spaces = { ${AMBIENCE_ACOUSTIC_SPACES.map((id) => JSON.stringify(id)).join(', ')} };`,
      ].join('\n        '),
    ),
    readSdkCoreFile('unity', 'AmbienceGrid.cs'),
  ].join('\n');
