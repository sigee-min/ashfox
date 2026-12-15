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
  readonly zone: Kit['zone'];
  readonly crop?: string;
  readonly match: (tags: readonly string[]) => boolean;
  readonly tier: NonNullable<Kit['when']>['tier'];
  readonly items: readonly Request[];
  readonly budget: number;
}
export type DressingKits = ReadonlyMap<string, Rule>;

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

const key = ({ file, id }: RecordKit) => file + '#' + id;
const bundle = (records: RecordRegistry, theme: RecordEntry<'dressing_theme'>) =>
  theme.value.kits.map((id) => records.get('dressing_kit', { file: theme.file, id }));

const validateRoles = (rows: readonly RecordKit[]) => {
  const seen = new Set<string>();
  const crops = new Set<string>();
  const borders = new Set(['boundary']);
  for (const row of rows) {
    if (seen.has(key(row))) invalid(row.file, 'Repeated dressing kit ' + row.id);
    seen.add(key(row));
    const { crop, items } = row.value;
    if (crop) {
      if (crops.has(crop) || borders.has(crop)) invalid(row.file, 'Repeated field role ' + crop);
      crops.add(crop);
    }
    for (const item of items.filter((i) => i.at === 'hedgerow')) {
      if (crops.has(item.role!)) invalid(row.file, 'Invalid field border');
      borders.add(item.role!);
    }
  }
  return [...seen];
};

export const themeKits = (
  records: RecordRegistry,
  { file, value: { kit_set, dressing } }: RecordEntry<'settlement_theme'>,
) =>
  validateRoles([
    ...(kit_set ? bundle(records, records.get('dressing_theme', { file, id: kit_set })) : []),
    ...dressing.map((id) => records.get('dressing_kit', { file, id })),
  ]);

export const zoneRules = (
  kits: DressingKits | undefined,
  ids: readonly string[],
  zone: Kit['zone'],
) =>
  ids.flatMap((id) => {
    const rule = kits?.get(id);
    return rule?.zone === zone ? [rule] : [];
  });

export const kitReferences = (kits: DressingKits, ids: Iterable<string> = kits.keys()) => {
  const fixtures = new Set<string>();
  const stamps = new Set<string>();
  for (const id of ids)
    for (const { asset, at, family } of kits.get(id)!.items) {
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
  for (const theme of records.all('dressing_theme')) validateRoles(bundle(records, theme));
  const kits = new Map<string, Rule>();
  for (const row of records.all('dressing_kit')) {
    const { zone, when, budget, crop } = row.value;
    range(row.file, when?.tier, 1, WORLD_SETTLEMENT_TIERS.length);
    const items = requests(row, fixtures, growth);
    if (crop && (zone !== 'field' || !validCrop(items)))
      invalid(row.file, 'Invalid field role ' + crop);
    if (items.some((i) => i.at === 'hedgerow' && (zone !== 'field' || !i.spacing)))
      invalid(row.file, 'Invalid field border');
    const match = tagMatcher(when?.tags ?? {});
    kits.set(key(row), {
      zone,
      crop,
      match,
      tier: when?.tier,
      items,
      budget: budget?.per_site ?? Infinity,
    });
  }
  return kits;
};
