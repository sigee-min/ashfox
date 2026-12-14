import {
  AMBIENCE_ACOUSTIC_SPACES,
  WORLD_AMBIENCE_TUNING,
} from '../../../../library/sdk/spec/ambience';
import { AMBIENCE_RAIN_REGION } from '../../../../library/sdk/spec/ambienceWire';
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
