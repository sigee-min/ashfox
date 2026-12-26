import type { RecordScope, RecordEntry } from '../../project/stdlib/records';
import { tagMatcher } from '../assets/tagQuery';
import { presetLabel } from '../look/resolve';

type List = RecordEntry<'ambience_rules'>;
type WeatherQuery = RecordEntry<'ambience_rule'>['value']['when']['weather'];
/** The weather labels that a query selects, with `wind`, which every climate has. */
const targets = (scope: RecordScope, query: WeatherQuery) => {
  const match = tagMatcher(query);
  const weather = scope.records.all('weather_preset');
  const tags = new Map(weather.map(({ value }) => [value.label, value.tags]));
  if (!weather.length) for (const id of [...query.any, ...query.all]) tags.set(id, []);
  tags.set('wind', []);
  return [...tags].filter(([id, set]) => match([id, ...set])).map(([id]) => id);
};
/** The preset that plays in each weather: the standard rules, then the rules of the world. */
export const bindAmbienceRules = (scope: RecordScope, standard: string, extra?: List) => {
  const weatherRules: Record<string, string> = Object.create(null);
  const lists = scope.records.all('ambience_rules').filter((row) => row.file === standard);
  if (extra && extra.file !== standard) lists.push(extra);
  for (const list of lists)
    for (const ref of list.value.rules) {
      const rule = scope.records.get('ambience_rule', {
        file: list.file,
        id: ref,
        span: list.span,
      });
      const preset = scope.records.get('ambience_preset', {
        file: rule.file,
        id: rule.value.preset,
        span: rule.span,
      });
      for (const key of targets(scope, rule.value.when.weather))
        weatherRules[key] = presetLabel(scope.records.binding(preset));
    }
  return weatherRules;
};
