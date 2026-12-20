import type { ParcelRecipe, SubdivisionMode } from './parcelSplit';
import { resolveWindowStyle } from './windowStyle';
import type { WorldCompiledSettlement, SettlementTheme, WindowStyle } from './contract';
import type { WorldTimeStage } from '../../../../library/sdk/spec/timeStages';
import { isLifeName } from '../../../../library/sdk/spec/lifeModels';
import { type RoadBindings } from './biomeProfiles';
import {
  resolveDirectRoadProfile,
  resolveRoadProfile,
  type ResolvedRoadProfile,
} from './roadProfile';
import type { RecordRegistry, RecordEntry } from '../../project/stdlib/records';
import type {
  WorldRoadSpec,
  WorldRoadSurface,
  WorldRouteSpec,
  WorldSettlementSpec,
  WorldSourceUnit,
} from '../../project/world/contract';
import { SourceFailureError, sourceLocation } from '../../project/source/failure';
import { themeKits } from './dressing/kits';
import { villageProfile } from './village/profiles';

const failTheme = (
  file: string,
  message: string,
  span?: RecordEntry<'settlement_theme'>['span'],
): never => {
  throw new SourceFailureError([
    {
      file,
      code: 'world.theme',
      ...(span ? { location: sourceLocation(file, span) } : {}),
      message,
    },
  ]);
};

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
      if (hours.has(h % 24)) failTheme(file, 'Overlapping schedule for ' + id);
      hours.add(h % 24);
    }
    if (from === to) failTheme(file, 'Empty activity period for ' + id);
  }
  const { corridor, ...resident } = modelProfile(value);
  const profile = { ...resident, trade: value.trade ?? id };
  if (corridor) corridors.set(profile, corridor);
  return profile;
};

const validateRecipeFields = (
  file: string,
  value: RecordEntry<'settlement_theme'>['value'],
  span?: RecordEntry<'settlement_theme'>['span'],
) => {
  if (
    value.axis_weights &&
    (value.axis_weights[0] < 0 ||
      value.axis_weights[1] < 0 ||
      value.axis_weights[0] + value.axis_weights[1] <= 0)
  ) {
    failTheme(file, 'axis_weights must be nonnegative with a positive sum', span);
  }
  if (
    value.parcel_area &&
    (value.parcel_area[0] <= 0 || value.parcel_area[1] < value.parcel_area[0])
  ) {
    failTheme(file, 'parcel_area must be positive and ordered [min, max]', span);
  }
  if (
    value.frontage_bounds &&
    (value.frontage_bounds[0] <= 0 || value.frontage_bounds[1] < value.frontage_bounds[0])
  ) {
    failTheme(file, 'frontage_bounds must be positive and ordered [min, max]', span);
  }
  if (value.setbacks && value.setbacks.some((v) => v < 0)) {
    failTheme(file, 'setbacks must be nonnegative', span);
  }
  if (value.spacing !== undefined && value.spacing < 0) {
    failTheme(file, 'spacing must be nonnegative', span);
  }
  if (value.contour_bias !== undefined && (value.contour_bias < 0 || value.contour_bias > 1)) {
    failTheme(file, 'contour_bias must be within [0, 1]', span);
  }
};

const validate = ({ file, value, span }: RecordEntry<'settlement_theme'>) => {
  validateRecipeFields(file, value, span);
  if (value.flock !== undefined && !isLifeName(value.flock)) {
    failTheme(file, 'Invalid flock model ' + value.flock, span);
  }
  for (const rule of [value.plaza_trees, value.alley_trees, value.yard_trees]) {
    const [min, max] = rule.counts;
    const [lo, hi] = rule.coverage;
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
    ) {
      failTheme(file, 'Expected ordered nonnegative tree counts and canopy fractions within [0,1]');
    }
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
    ) {
      failTheme(file, 'Invalid district name or range for ' + id);
    }
    names.add(id);
  }
};

const defaultTheme = (
  spec: WorldSettlementSpec,
  value: RecordEntry<'settlement_defaults'>['value'],
) => {
  const { v, tier } = villageProfile(spec);
  if (v.palette ? value.grid_palettes.includes(v.palette) : v.plan === 'grid' && !v.fortified)
    return value.grid;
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
    failTheme(row?.file ?? '', 'Expected one set of settlement defaults');
  const { file, value } = row!;
  for (const { file: wFile, value: w } of records.all('window_style')) {
    if (
      ![1, 24].includes(w.lit_share.length) ||
      w.grid.some((n) => !Number.isInteger(n) || n < 1 || n > 16)
    ) {
      failTheme(wFile, 'Expected grid dimensions from 1 to 16 and one or 24 lit fractions');
    }
  }
  for (const { file: vFile, value: v } of records.all('vehicle')) {
    if (!v.colors.length) failTheme(vFile, 'Expected at least one vehicle paint');
  }
  const roads = new Map(
    records.all('road_profile').map((r) => [r, resolveRoadProfile(records, bindings, r)]),
  );
  const directProfiles = new WeakMap<WorldRoadSpec, ResolvedRoadProfile>();
  const life = new Map<SettlementTheme, ThemeLife>();
  const themes = new Map(
    records.all('settlement_theme').map((entry) => {
      validate(entry);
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
        windowStyle: records.get('window_style', { file: entry.file, id: windows }).value,
        scale: records.get('settlement_scale', { file: entry.file, id: scale }).value,
        dressing: themeKits(records, entry),
        crossings: records.get('bridge_rules', { file: entry.file, id: entry.value.crossings }).id,
      });
      life.set(resolved, { flock, budget: resident_budget, corridors });
      return [entry, resolved] as const;
    }),
  );
  const get = (id: string, owner = file) =>
    themes.get(records.get('settlement_theme', { file: owner, id }))!;
  const boulevard = get(value.boulevard);
  const choose = (spec: WorldSettlementSpec, owner: string) =>
    spec.themeRef ? get(spec.themeRef, owner) : get(defaultTheme(spec, value));
  return {
    get,
    life,
    imports: (unit: WorldSourceUnit, owner: string) => {
      const selected = unit.settlements.map((s) => choose(s, owner));
      if (unit.boulevards.length) selected.push(boulevard);
      const lifeModels = new Set([
        ...(['resident', 'animal', 'vehicle'] as const).flatMap((kind) =>
          records.all(kind).map((r) => r.value.model),
        ),
        ...selected.flatMap((theme) => life.get(theme)?.flock ?? []),
      ]);
      return { dressing: new Set(selected.flatMap((theme) => theme.dressing)), lifeModels };
    },
    boulevard,
    road: (surface: WorldRoadSurface) =>
      value.boulevards.includes(surface) ? boulevard : undefined,
    profile: (item: WorldRoadSpec | WorldRouteSpec) => directProfiles.get(item),
    resolve: (source: WorldSourceUnit, owner: string): WorldSourceUnit => ({
      ...source,
      settlements: source.settlements.map((spec) => ({ ...spec, theme: choose(spec, owner) })),
      roads: source.roads.map((spec) => {
        if (typeof spec.surface === 'string') return spec;
        const { road, profile } = resolveDirectRoadProfile(records, bindings, spec, owner);
        directProfiles.set(road, profile);
        return road;
      }),
    }),
  };
};

/**
 * Single domain-neutral resolver combining per-settlement `.ashfox` recipe overrides with
 * `settlement_theme` defaults. All parcel subdivision, frontage, setback, spacing, contour
 * bias, and use-mix policy flows through this one record.
 */
export const resolveSettlementRecipe = (
  spec: WorldSettlementSpec,
  theme: SettlementTheme | undefined,
  seed: number,
  slopeAt?: ParcelRecipe['slopeAt'],
): ParcelRecipe => {
  const r = spec.recipe;
  const mode: SubdivisionMode =
    r?.subdivision ?? theme?.subdivision ?? (theme?.features.straight_streets ? 'grid' : 'obb');
  const axisWeights = r?.axisWeights ?? theme?.axis_weights ?? ([1, 1] as const);
  const spacing = r?.spacing ?? theme?.spacing ?? 1;
  const setbacks = r?.setbacks ?? theme?.setbacks ?? ([1, 1, 2] as const);
  const parcelArea = r?.parcelArea ?? theme?.parcel_area ?? ([32, 360] as const);
  const frontageBounds = r?.frontageBounds ?? theme?.frontage_bounds ?? ([5, 32] as const);
  const uses = r?.uses ?? theme?.uses ?? (['dwelling', 'civic', 'yard'] as const);
  const contourBias = r?.contourBias ?? theme?.contour_bias ?? 0.5;
  return {
    mode,
    axisWeights,
    spacing,
    setbacks,
    parcelArea,
    frontageBounds,
    uses,
    contourBias,
    seed,
    ...(slopeAt ? { slopeAt } : {}),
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
