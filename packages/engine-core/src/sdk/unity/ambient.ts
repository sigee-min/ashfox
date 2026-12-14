import {
  AMBIENCE_ACOUSTIC_SPACES,
  WORLD_AMBIENCE_TUNING,
} from '../../../../library/sdk/spec/ambience';
import { AMBIENCE_RAIN_REGION } from '../../../../library/sdk/spec/ambienceWire';
import { effectRules, ambientRetirement } from '../../../../library/sdk/spec/ambient';
import { WORLD_AMBIENT_PRESET_WIRE } from '../../../../library/sdk/spec/ambientWire';
import { readSdkCoreFile } from '../library';

const ids = Object.keys(effectRules) as (keyof typeof effectRules)[];
const list = (ids: readonly string[]) => ids.map((id) => JSON.stringify(id)).join(', ');

export const ambientWire = () =>
  [
    `private static readonly string[] AmbientIds = { ${list(ids)} };`,
    `private static readonly string[] RadiusPresets = { ${list(ids.filter((id) => effectRules[id].requiresRadius))} };`,
    readSdkCoreFile('unity', 'AmbientWire.cs'),
  ].join('\n        ');

export const ambientModels = () => {
  const cases = ids.map((id) => {
    const { motion, weather } = effectRules[id];
    const { shape, pattern } = ambientRetirement(id);
    return `case "${id}": return new AmbientRule(${id}, ${motion.initSpeedY}f, ${motion.spreadSpeed}f, "${weather}", "${shape}", ${JSON.stringify(pattern)});`;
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
        ...Object.entries({
          indoorOutdoorBedAttenDb: WORLD_AMBIENCE_TUNING.indoorOutdoorBedAttenDb,
          indoorOutdoorBedLpfHz: WORLD_AMBIENCE_TUNING.indoorOutdoorBedLpfHz,
          unoccludedLpfHz: WORLD_AMBIENCE_TUNING.unoccludedLpfHz,
          crossEnclosureAttenDb: WORLD_AMBIENCE_TUNING.crossEnclosureAttenDb,
          crossEnclosureLpfHz: WORLD_AMBIENCE_TUNING.crossEnclosureLpfHz,
          indirectEnclosureAttenDb: WORLD_AMBIENCE_TUNING.indirectEnclosureAttenDb,
          indirectEnclosureLpfHz: WORLD_AMBIENCE_TUNING.indirectEnclosureLpfHz,
          crossfadeSeconds: WORLD_AMBIENCE_TUNING.crossfadeSeconds,
          distanceRolloffPower: WORLD_AMBIENCE_TUNING.distanceRolloffPower,
          audibleGainFloor: WORLD_AMBIENCE_TUNING.audibleGainFloor,
          enclosurePriorityBonus: WORLD_AMBIENCE_TUNING.enclosurePriorityBonus,
          weatherPriorityBonus: WORLD_AMBIENCE_TUNING.weatherPriorityBonus,
        }).map(([name, value]) => `internal const double ${name} = ${value}d;`),
        `internal const string RainRegion = ${JSON.stringify(AMBIENCE_RAIN_REGION)};`,
        `internal static readonly string[] Spaces = { ${list(AMBIENCE_ACOUSTIC_SPACES)} };`,
      ].join('\n        '),
    ),
    readSdkCoreFile('unity', 'AmbienceGrid.cs'),
  ].join('\n');
