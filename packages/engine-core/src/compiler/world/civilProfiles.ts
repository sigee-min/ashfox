import {
  defaultBlock,
  hangingLightState,
  resolveGridState,
  type BlockCatalog,
} from '../structure/tiles';
import { resolveTerrain } from './biomeProfiles';
import { resolveThemes } from './settlementThemes';
import type { SettlementTheme, BridgeProfile } from './contract';
import type { RecordEntry, RecordRegistry } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';

type Rule = RecordEntry<'bridge_rule'>['value'];
const invalid = (file: string, message: string, code = 'world.bridge'): never => {
  throw new SourceFailureError([{ file, code, message }]);
};

const resolveProfile = (
  records: RecordRegistry,
  row: RecordEntry<'bridge_profile'>,
): BridgeProfile => {
  const { file, value } = row;
  const kit = records.get('stamp_kit', { file, id: value.kit }).value;
  const hasPier = kit.slots.some((s) => s.name === 'pier');
  if (!kit.slots.some((s) => s.name === 'deck') || (value.supports.length && !hasPier))
    invalid(file, 'Expected a deck and pieces for every requested support');
  if (value.supports.some((limit, i) => limit <= (value.supports[i - 1] ?? 0)))
    invalid(file, 'Support thresholds must be positive and increasing');
  if (value.rounding > value.clearance)
    invalid(file, 'Rounding allowance exceeds crossing clearance');
  return { ...value, kit: kit.style };
};

const unconditional = (r: Rule) =>
  r.min_span === undefined && r.max_span === undefined && r.below_clearance === undefined;

type Candidate = Omit<Rule, 'profile'> & { readonly profile: BridgeProfile };
const decodeRules = (
  { file, value: { automatic } }: RecordEntry<'bridge_rules'>,
  get: (file: string, id: string) => BridgeProfile,
) => {
  const fallback = automatic.at(-1);
  if (!fallback || !unconditional(fallback))
    return invalid(file, 'Expected a final unconditional crossing rule');
  const rules: Candidate[] = automatic.slice(0, -1).map((rule) => {
    if (unconditional(rule) || (rule.min_span ?? 0) > (rule.max_span ?? Infinity))
      invalid(file, 'Unreachable crossing rule or invalid span range');
    return { ...rule, profile: get(file, rule.profile) };
  });
  const otherwise = get(file, fallback.profile);
  return (span: number, clearance: number) =>
    rules.find(
      (r) =>
        span >= (r.min_span ?? 0) &&
        span <= (r.max_span ?? Infinity) &&
        clearance < (r.below_clearance ?? Infinity),
    )?.profile ?? otherwise;
};
const resolveCaves = (records: RecordRegistry, blocks: BlockCatalog) => {
  const rows = records.all('cave_profile');
  const primary = rows.filter((r) => r.value.primary);
  const fallback = primary[0];
  if (!fallback || primary.length !== 1)
    return invalid(fallback?.file ?? '', 'Expected one default cave profile', 'world.cave');
  const light_boxes = resolveGridState(
    blocks,
    hangingLightState(blocks, defaultBlock(blocks, 'pendant_light')),
  ).descriptor.boxes;
  const profiles = new Map(
    rows.map((row) => {
      const { file, value } = row;
      const surface = (id: string) => records.get('surface', { file, id }).id;
      const { height_range: h, radius_range: r, height } = value;
      if (
        (h && (h[0] < 0 || height < h[0] || height > h[1])) ||
        (r && (r[0] < 0 || r[0] > r[1] || r[1] <= 0))
      )
        invalid(file, 'Invalid size range for cave profile ' + row.id, 'world.cave');
      return [
        row,
        {
          ...row,
          value: {
            ...value,
            lining: surface(value.lining),
            light_surface: surface(value.light_surface),
            light_boxes,
          },
        },
      ] as const;
    }),
  );
  return (file: string, id?: string) =>
    profiles.get(id === undefined ? fallback : records.get('cave_profile', { file, id }))!;
};

export const resolveCivilProfiles = (records: RecordRegistry, blocks: BlockCatalog) => {
  const policies = records.all('bridge_rules');
  const defaults = policies.filter((p) => p.value.authored !== undefined);
  const policy = defaults[0];
  if (!policy || defaults.length !== 1)
    return invalid(policy?.file ?? '', 'Expected one default for authored crossings');
  const profiles = new Map(
    records.all('bridge_profile').map((row) => [row, resolveProfile(records, row)]),
  );
  const get = (owner: string, id: string) =>
    profiles.get(records.get('bridge_profile', { file: owner, id }))!;
  const rules = new Map(policies.map((p) => [p.id, decodeRules(p, get)]));
  const defaultProfile = get(policy.file, policy.value.authored!);
  // Authored style names come from stamp kits. Automatic rules reference individual profiles.
  const styles = new Map<string, BridgeProfile | null>();
  for (const profile of profiles.values())
    styles.set(profile.kit, styles.has(profile.kit) ? null : profile);
  const terrain = resolveTerrain(records);
  return {
    ...terrain,
    themes: resolveThemes(records, terrain.roadBindings),
    cave: resolveCaves(records, blocks),
    authored: (owner: string, style?: string) => {
      if (style === undefined) return defaultProfile;
      const selected = styles.get(style);
      return (
        selected ??
        invalid(owner, (selected === null ? 'Ambiguous' : 'Unknown') + ' bridge style ' + style)
      );
    },
    forRoad: (theme?: SettlementTheme) => rules.get(theme?.crossings ?? policy.id)!,
  };
};
export type CivilProfiles = ReturnType<typeof resolveCivilProfiles>;
