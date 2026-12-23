import type { RecordScope, RecordEntry } from '../../project/stdlib/records';
import { failWorld } from '../../project/world/failure';
import { tagMatcher } from '../assets/tagQuery';
import { presetLabel } from '../look/resolve';

import { AMBIENT_STAGE_BITS } from '../../../../library/sdk/spec/ambient';

type List = RecordEntry<'ambience_rules'>;
type Rule = RecordEntry<'ambience_rule'>['value'];
type Kind = keyof Rule['when'];
type Areas = Record<string, { preset: string; stageMask: number }[]>;
const subjects = ['biome', 'settlement', 'weather'] as const;
const targets = (scope: RecordScope, kind: Kind, rule: Rule) => {
  const query = rule.when[kind]!;
  const match = tagMatcher(query);
  if (kind === 'biome')
    return scope.records
      .all('biome')
      .filter(({ id, value }) => match([id, ...(value.tags ?? [])]))
      .map((row) => row.id);
  if (kind === 'settlement')
    return [...new Set(scope.records.all('settlement_theme').map((row) => row.value.tag))].filter(
      (id) => match([id]),
    );
  const weather = scope.records.all('weather_preset');
  const tags = new Map(weather.map(({ value }) => [value.label, value.tags]));
  if (!weather.length) for (const id of [...query.any, ...query.all]) tags.set(id, []);
  tags.set('wind', []);
  return [...tags].filter(([id, set]) => match([id, ...set])).map(([id]) => id);
};
const addArea = (areas: Areas, key: string, preset: string, stageMask: number) => {
  const entries = (areas[key] ??= []);
  const i = entries.findIndex((e) => e.preset === preset);
  if (i < 0) entries.push({ preset, stageMask });
  else entries[i] = { preset, stageMask: entries[i]!.stageMask | stageMask };
};

type Presets = Readonly<Record<string, { stageMask: number }>>;
const resolveRule = (scope: RecordScope, row: List, ref: string, presets: Presets) => {
  const {
    file,
    value: rule,
    id: ruleName,
  } = scope.records.get('ambience_rule', { file: row.file, id: ref });
  const span = scope.module(file)!.spans.get(ruleName)!;
  const keys = subjects.filter((key) => rule.when[key]);
  if (keys.length !== 1) return failWorld(file, span, 'one ambience condition', keys.join(','));
  const kind = keys[0]!;
  const target = scope.records.get('ambience_preset', { file, id: rule.preset });
  const preset = presetLabel(target.id);
  const ids = targets(scope, kind, rule);
  const stageMask =
    rule.stages?.reduce(
      (mask, s) => mask | AMBIENT_STAGE_BITS[s as keyof typeof AMBIENT_STAGE_BITS],
      0,
    ) ?? presets[preset]!.stageMask;
  if (!stageMask || (kind === 'weather' && rule.stages))
    return failWorld(file, span, 'nonempty stages only on area rules', rule.preset);
  return { file, kind, preset, ids, stageMask };
};
export const bindAmbienceRules = (
  scope: RecordScope,
  standard: string,
  extra: List | undefined,
  presets: Presets,
) => {
  const biomeRules: Areas = Object.create(null),
    settlementKindRules: Areas = Object.create(null);
  const weatherRules: Record<string, string> = Object.create(null);
  const selections: { file: string; name: string; kind: Kind; ids: readonly string[] }[] = [];
  const lists = scope.records.all('ambience_rules').filter((row) => row.file === standard);
  if (extra && extra.file !== standard) lists.push(extra);
  for (const selection of lists.flatMap((row) =>
    row.value.rules.map((ref, i) => ({
      ...resolveRule(scope, row, ref, presets),
      name: row.id + '.rules[' + i + ']',
    })),
  )) {
    const { kind, preset, stageMask, ids } = selection;
    selections.push(selection);
    for (const key of ids) {
      if (kind === 'weather') weatherRules[key] = preset;
      else addArea(kind === 'biome' ? biomeRules : settlementKindRules, key, preset, stageMask);
    }
  }
  return { biomeRules, settlementKindRules, weatherRules, selections };
};

/** The world facts that rule matching reads. */
interface AmbienceWorldFacts {
  readonly id: string;
  readonly heightfield: {
    readonly biomes: Iterable<number>;
    readonly biomeProfiles: readonly { readonly id: string }[];
  };
  readonly settlements: readonly { readonly theme?: { readonly tag: string } }[];
  readonly worldState: {
    readonly weatherPresets: readonly {
      readonly preset: string;
      readonly precipIntensity: number;
      readonly windSpeed: number;
    }[];
  };
}

export const unmatchedAmbienceRules = (
  ambient: Pick<ReturnType<typeof bindAmbienceRules>, 'selections'>,
  world: AmbienceWorldFacts,
) => {
  const present = {
    biome: new Set<string>(
      [...new Set(world.heightfield.biomes)].map((i) => world.heightfield.biomeProfiles[i]!.id),
    ),
    settlement: new Set<string>(world.settlements.flatMap((s) => s.theme?.tag ?? [])),
    weather: new Set(
      world.worldState.weatherPresets.filter((w) => w.precipIntensity > 0).map((w) => w.preset),
    ),
  };
  if (world.worldState.weatherPresets.some((w) => w.windSpeed > 0)) present.weather.add('wind');
  return ambient.selections
    .filter(({ kind, ids }) => !ids.some((id) => present[kind].has(id)))
    .map(({ name, kind, file }) => ({
      file,
      severity: 'warning' as const,
      code: 'ambience.unmatched',
      message: name + ' matches no ' + kind + ' in ' + world.id,
    }));
};
