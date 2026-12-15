import type { WorldWeatherPresetSpec } from './contractWorldEnv';

import type { RecordScope, RecordEntry } from '../../project/stdlib/records';
import { failWorld } from '../../project/world/parseSpec';
import { weatherResponse, type AmbientVolumePreset } from '../../../../library/sdk/spec/ambient';
type Effects = Readonly<Record<string, { readonly requiresRadius: boolean }>>;

export const orderedRecords = <R extends { file: string; id: string }>(
  scope: RecordScope,
  rows: readonly R[],
  standard: string,
) => {
  const position = (row: R) => scope.module(row.file)!.spans.get(row.id)!.start.offset;
  return [...rows].sort((a, b) =>
    a.file === b.file
      ? position(a) - position(b)
      : Number(b.file === standard) - Number(a.file === standard),
  );
};
const response = (scope: RecordScope, row: RecordEntry<'weather_preset'>, effects: Effects) => {
  const { file, value: v, id } = row;
  const unit = scope.module(file)!;
  const stmt = unit.statements.find((s) => s.kind === 'export' && s.declaration.name === id);
  const resolve = (field: 'effect' | 'impact') => {
    const name = v[field];
    if (!name) return null;
    const effect = effects[name];
    if (
      Object.hasOwn(effects, name) &&
      effect &&
      !effect.requiresRadius &&
      v.precipitation !== 'none' &&
      (field === 'effect' || v.effect)
    )
      return name as AmbientVolumePreset;
    const assign =
      stmt?.kind === 'export' &&
      stmt.declaration.block.statements.find((s) => s.kind === 'assign' && s.path === field);
    return failWorld(
      file,
      assign && assign.kind === 'assign' ? assign.value.span : unit.spans.get(id)!,
      'volume effect for enabled precipitation',
      name,
    );
  };
  const climates = scope.records.all('climate_profile').map((r) => r.value.label);
  const profile = {
    preset: v.label,
    climates: v.climates.map(
      (name) =>
        climates.find((c) => c === name) ??
        failWorld(file, unit.spans.get(id)!, 'known climate', name, climates),
    ),
    fogMultiplier: v.fog,
    windSpeed: v.wind,
    precipIntensity: v.intensity,
    precipKind: v.precipitation,
    precipPreset: resolve('effect'),
  } satisfies WorldWeatherPresetSpec & { precipPreset: AmbientVolumePreset | null };
  const values = { impact: resolve('impact'), wetness: v.wetness, cloud: v.cloud };
  const defaults = weatherResponse(profile);
  const same =
    defaults &&
    defaults.impact === values.impact &&
    defaults.wetness === values.wetness &&
    defaults.cloud === values.cloud;
  return { profile: same ? profile : { ...profile, response: values }, ...values };
};
export const resolveWeather = (scope: RecordScope, effects: Effects, standard: string) => {
  const profiles = new Map<string, ReturnType<typeof response>>();
  for (const row of orderedRecords(scope, scope.records.all('weather_preset'), standard)) {
    const data = response(scope, row, effects);
    const key = data.profile.preset;
    if (profiles.has(key))
      failWorld(row.file, scope.module(row.file)!.spans.get(row.id)!, 'unique weather label', key);
    profiles.set(key, data);
  }
  return profiles;
};

export { environment } from '../../../../library/sdk/content/environment';
