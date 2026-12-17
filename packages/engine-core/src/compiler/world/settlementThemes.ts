import { resolveWindowStyle } from './windowStyle';
import type { WorldCompiledSettlement, SettlementTheme, WindowStyle } from './contract';
import type { WorldTimeStage } from '../../../../library/sdk/spec/timeStages';
import { isLifeName } from '../../../../library/sdk/spec/lifeModels';
import { surfaceTile, type RoadBindings } from './biomeProfiles';
import { ROAD_SURFACES } from './roadSurface';
import type { RecordRegistry, RecordEntry } from '../../project/stdlib/records';
import type {
  WorldSettlementSpec,
  WorldRoadSurface,
  WorldSourceUnit,
} from '../../project/world/contract';
import { SourceFailureError, sourceLocation } from '../../project/source/failure';
import { themeKits } from './dressing/kits';
import { villageProfile } from './village/profiles';

const modelProfile = <T extends { readonly model: string }>(value: T) => ({
  ...value,
  model: value.model.split('.').at(-1)!,
});

const residentProfile = (
  { file, id, value }: RecordEntry<'resident'>,
  corridors: Map<SettlementTheme['population'][number], readonly WorldTimeStage[]>,
) => {
  const hours = new Set<number>();
  for (const { from, to } of value.schedule) {
    const end = to < from ? to + 24 : to;
    for (let h = from; h < end; h++) {
      if (hours.has(h % 24))
        throw new SourceFailureError([
          { file, code: 'world.theme', message: 'Overlapping schedule for ' + id },
        ]);
      hours.add(h % 24);
    }
    if (from === to)
      throw new SourceFailureError([
        { file, code: 'world.theme', message: 'Empty activity period for ' + id },
      ]);
  }
  const { corridor, ...resident } = modelProfile(value);
  const profile = { ...resident, trade: value.trade ?? id };
  if (corridor) corridors.set(profile, corridor);
  return profile;
};

const validate = ({ file, value, span }: RecordEntry<'settlement_theme'>) => {
  if (value.flock !== undefined && !isLifeName(value.flock))
    throw new SourceFailureError([
      {
        file,
        code: 'world.theme',
        location: sourceLocation(file, span),
        message: 'Invalid flock model ' + value.flock,
      },
    ]);
  for (const rule of [value.plaza_trees, value.alley_trees, value.yard_trees]) {
    const {
      counts: [min, max],
      coverage: [lo, hi],
    } = rule;
    Object.freeze(rule.coverage);
    Object.freeze(rule.counts);
    Object.freeze(rule);
    if (
      !Number.isInteger(min) ||
      !Number.isInteger(max) ||
      min < 0 ||
      max < min ||
      lo < 0 ||
      hi > 1 ||
      hi < lo
    )
      throw new SourceFailureError([
        {
          file,
          code: 'world.theme',
          message: 'Expected ordered nonnegative tree counts and canopy fractions within [0,1]',
        },
      ]);
  }
  const names = new Set<string>();
  for (const {
    id,
    radius: [lo, hi],
    height,
  } of value.districts) {
    if (
      names.has(id) ||
      lo < 0 ||
      hi > 1 ||
      hi < lo ||
      (height && (height[0] < 0 || height[1] < height[0]))
    )
      throw new SourceFailureError([
        { file, code: 'world.theme', message: 'Invalid district name or range for ' + id },
      ]);
    names.add(id);
  }
};

const resolveRoad = (
  records: RecordRegistry,
  bindings: RoadBindings,
  { file, value }: RecordEntry<'road_profile'>,
) => {
  const tile = (id: string) => surfaceTile(records, file, id);
  const width = value.lanes.reduce((sum, lane) => sum + lane.width, 0);
  let left = -width / 2;
  const lanes = value.lanes.map((lane) => {
    const offset = left + lane.width / 2;
    left += lane.width;
    return { ...lane, offset, surface: tile(lane.surface) };
  });
  const core = lanes.find((lane) => lane.use === 'drive') ?? lanes[0]!;
  const profile =
    Object.values(ROAD_SURFACES).find(({ coreTile }) => bindings[coreTile] === core.surface) ??
    ROAD_SURFACES.cobble;
  const edge = value.edge;
  return {
    lanes,
    width,
    code: profile.id,
    wear: value.wear,
    edge: edge.surface ? { ...edge, surface: tile(edge.surface) } : edge,
  };
};

const validateWindows = (records: RecordRegistry) => {
  for (const row of records.all('window_style')) {
    const { file, value: windowStyle } = row;
    if (
      ![1, 24].includes(windowStyle.lit_share.length) ||
      windowStyle.grid.some((n) => !Number.isInteger(n) || n < 1 || n > 16)
    )
      throw new SourceFailureError([
        {
          file,
          code: 'world.theme',
          message: 'Expected grid dimensions from 1 to 16 and one or 24 lit fractions',
        },
      ]);
  }
};
const defaultTheme = (
  spec: WorldSettlementSpec,
  value: RecordEntry<'settlement_defaults'>['value'],
) => {
  const { v, tier } = villageProfile(spec);
  const grid = v.palette
    ? value.grid_palettes.includes(v.palette)
    : v.plan === 'grid' && !v.fortified;
  if (grid) return value.grid;
  if (
    v.plan === 'citadel' ||
    (v.fortified && v.palette && value.fortified_palettes.includes(v.palette))
  )
    return value.fortified;
  return tier === 'hamlet' ? value.compact : value.general;
};
export interface ThemeLife {
  readonly flock: string | undefined;
  readonly budget: number;
  readonly corridors: ReadonlyMap<SettlementTheme['population'][number], readonly WorldTimeStage[]>;
}

export const resolveThemes = (records: RecordRegistry, bindings: RoadBindings) => {
  const defaults = records.all('settlement_defaults');
  const row = defaults[0];
  if (!row || defaults.length !== 1)
    throw new SourceFailureError([
      {
        file: row?.file ?? '',
        code: 'world.theme',
        message: 'Expected one set of settlement defaults',
      },
    ]);
  const { file, value } = row;
  validateWindows(records);
  for (const { file, value } of records.all('vehicle'))
    if (!value.colors.length)
      throw new SourceFailureError([
        { file, code: 'world.theme', message: 'Expected at least one vehicle paint' },
      ]);
  const roads = new Map(
    records.all('road_profile').map((row) => [row, resolveRoad(records, bindings, row)]),
  );
  const life = new Map<SettlementTheme, ThemeLife>();
  const themes = new Map(
    records.all('settlement_theme').map((entry) => {
      validate(entry);
      const crossings = records.get('bridge_rules', {
        file: entry.file,
        id: entry.value.crossings,
      }).id;
      const {
        kit_set,
        scale,
        windows,
        road,
        avenue = road,
        flock,
        resident_budget,
        ...theme
      } = entry.value;
      const section = (id: string) =>
        roads.get(records.get('road_profile', { file: entry.file, id }))!;
      const street = section(road);
      const windowStyle = records.get('window_style', { file: entry.file, id: windows }).value;
      const limits = records.get('settlement_scale', { file: entry.file, id: scale }).value;
      const corridors = new Map<SettlementTheme['population'][number], readonly WorldTimeStage[]>();
      const resolved = Object.freeze({
        ...theme,
        vehicles: theme.vehicles.map((id) =>
          modelProfile(records.get('vehicle', { file: entry.file, id }).value),
        ),
        animals: theme.animals.map((id) =>
          modelProfile(records.get('animal', { file: entry.file, id }).value),
        ),
        population: theme.population.map((id) =>
          residentProfile(records.get('resident', { file: entry.file, id }), corridors),
        ),
        road: street,
        avenue: section(avenue),
        curb: street.edge.height,
        windowStyle,
        scale: limits,
        dressing: themeKits(records, entry),
        crossings,
      });
      life.set(resolved, { flock, budget: resident_budget, corridors });
      return [entry, resolved] as const;
    }),
  );
  const get = (id: string, owner = file) =>
    themes.get(records.get('settlement_theme', { file: owner, id }))!;
  const boulevard = get(value.boulevard);
  const choose = (spec: WorldSettlementSpec, owner: string) => {
    if (spec.themeRef) return get(spec.themeRef, owner);
    return get(defaultTheme(spec, value));
  };
  return {
    get,
    life,
    imports: (unit: WorldSourceUnit, owner: string) => {
      const selected = unit.settlements.map((s) => choose(s, owner));
      if (unit.boulevards.length) selected.push(boulevard);
      const lifeModels = new Set([
        ...(['resident', 'animal', 'vehicle'] as const).flatMap((kind) =>
          records.all(kind).map(({ value }) => value.model),
        ),
        ...selected.flatMap((theme) => life.get(theme)?.flock ?? []),
      ]);
      return { dressing: new Set(selected.flatMap((theme) => theme.dressing)), lifeModels };
    },
    boulevard,
    road: (surface: WorldRoadSurface) =>
      value.boulevards.includes(surface) ? boulevard : undefined,
    resolve: (source: WorldSourceUnit, owner: string): WorldSourceUnit => ({
      ...source,
      settlements: source.settlements.map((spec) => ({ ...spec, theme: choose(spec, owner) })),
    }),
  };
};

export const settlementWindows = (
  settlements: readonly WorldCompiledSettlement[],
  stage: WorldTimeStage,
) => {
  const styles = new Map<SettlementTheme['windowStyle'], WindowStyle>();
  return settlements.map((s) => {
    if (!s.theme) return s;
    const design = s.theme.windowStyle;
    const windowStyle = styles.get(design) ?? resolveWindowStyle(design, stage);
    styles.set(design, windowStyle);
    return { ...s, windowStyle };
  });
};
