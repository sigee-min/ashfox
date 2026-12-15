import { isVillageTree } from '../treeCatalog';
import { resolveNaturalPropAsset } from '../naturalCatalog';
import { tagMatcher } from '../../assets/tagQuery';
import type { RecordEntry, RecordRegistry } from '../../../project/stdlib/records';
import { SourceFailureError } from '../../../project/source/failure';
import { WORLD_SETTLEMENT_TIERS } from '../../../project/world/contract';

import type { FixtureCatalog } from '../village/propCatalog';

import type { Growth } from '../growth';
type RecordKit = RecordEntry<'dressing_kit'>;
export type Kit = RecordKit['value'];
type Item = Kit['items'][number];
export type Request = Item & { readonly family?: string; readonly asset: string };
interface Rule {
  readonly crop?: string;
  readonly match: (tags: readonly string[]) => boolean;
  readonly tier: NonNullable<Kit['when']>['tier'];
  readonly items: readonly Request[];
  readonly budget: number;
}
export type DressingKits = ReadonlyMap<Kit['zone'], readonly Rule[]>;

const invalid = (file: string, message: string): never => {
  throw new SourceFailureError([{ code: 'world.dressing', file, message }]);
};

const range = (file: string, value: readonly number[] | undefined, min: number, max: number) => {
  if (
    value &&
    (!value.every(Number.isInteger) || value[0]! < min || value[1]! > max || value[1]! < value[0]!)
  )
    invalid(file, 'Invalid dressing range ' + value.join(', '));
};

const accepts = (fixtures: FixtureCatalog, growth: Growth, at: Item['at'], asset: string) => {
  if (at === 'grove') return isVillageTree(growth, asset);
  if (at === 'hedgerow' || at === 'shrub') return !!resolveNaturalPropAsset(growth, asset);
  return Object.hasOwn(fixtures, asset);
};
const validCrop = (items: readonly Request[]) => {
  const first = items[0];
  if (first?.at === 'stock') return items.length <= 4 && items.every((item) => item.at === 'stock');
  return items.length === 1 && !!first?.spacing && (first.at === 'row' || first.at === 'grove');
};
const requests = (row: RecordKit, fixtures: FixtureCatalog, growth: Growth): Request[] => {
  const { file, id, value } = row;
  return value.items.map((item) => {
    range(file, item.count, 0, 128);
    if (!!item.asset === !!item.query)
      return invalid(file, id + ' requires one asset or query per item');
    if ((value.zone === 'overhead') !== (item.mount === 'span'))
      return invalid(file, id + ' requires span mounts only for overhead items');
    if ((item.at === 'hedgerow' || item.at === 'shrub') && !item.role)
      return invalid(file, id + ' requires a planting role');
    let asset = item.asset;
    if (item.query) {
      const match = tagMatcher(item.query);
      asset = Object.keys(fixtures)
        .sort()
        .find((key) => match([key, fixtures[key]!.kind]));
    }
    if (!asset || !accepts(fixtures, growth, item.at, asset))
      return invalid(file, id + ' has no matching fixture for ' + (asset ?? 'query'));
    return { ...item, asset, family: resolveNaturalPropAsset(growth, asset)?.family };
  });
};

const validateRoles = (row: RecordKit, items: Request[], rules: Rule[], reserved: Set<string>) => {
  const { crop, zone } = row.value;
  const taken = (role: string | undefined) => rules.some((r) => r.crop === role);
  if (crop && (zone !== 'field' || reserved.has(crop) || taken(crop) || !validCrop(items)))
    invalid(row.file, 'Invalid or repeated field role ' + crop);
  for (const item of items) {
    if (item.at !== 'hedgerow') continue;
    if (zone !== 'field' || !item.spacing || taken(item.role))
      invalid(row.file, 'Invalid field border');
    reserved.add(item.role!);
  }
};
export const kitReferences = (kits: DressingKits) => {
  const fixtures = new Set<string>();
  const stamps = new Set<string>();
  for (const rules of kits.values())
    for (const { items } of rules)
      for (const { asset, at, family } of items) {
        if (at === 'grove') stamps.add(asset);
        else if (at === 'shrub' || at === 'hedgerow') stamps.add(family!);
        else fixtures.add(asset);
      }
  return { fixtures, stamps };
};
export const resolveDressingKits = (
  records: RecordRegistry,
  fixtures: FixtureCatalog,
  growth: Growth,
): DressingKits => {
  const reserved = new Set(['boundary']);
  const zones = new Map<Kit['zone'], Rule[]>();
  for (const theme of records.all('dressing_theme')) {
    const seen = new Set<string>();
    for (const id of theme.value.kits) {
      const row = records.get('dressing_kit', { file: theme.file, id });
      if (seen.has(row.id)) invalid(theme.file, 'Repeated dressing kit ' + id);
      seen.add(row.id);
      const { zone, when, budget, crop } = row.value;
      range(row.file, when?.tier, 1, WORLD_SETTLEMENT_TIERS.length);
      const items = requests(row, fixtures, growth);
      const rules = zones.get(zone) ?? [];
      validateRoles(row, items, rules, reserved);
      const match = tagMatcher(when?.tags ?? {});
      rules.push({ crop, match, tier: when?.tier, items, budget: budget?.per_site ?? Infinity });
      zones.set(zone, rules);
    }
  }
  return zones;
};
