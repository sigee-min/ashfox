import { isLifeName } from '../../../../library/sdk/spec/lifeModels';
import {
  ROAD_MARKINGS,
  ROAD_SURFACES,
  ROAD_TILE_ROLES,
  type RoadSurfaceDeclaration,
  type WorldRoadSurface,
} from '../../../../library/sdk/spec/roadSurfaces';
import { WORLD_TIME_STAGES, type WorldTimeStage } from '../../../../library/sdk/spec/timeStages';
import type { CompiledModel } from '../../model/compiled';
import { projectCardinalBasis, type Vec3 } from '../../model/identity';
import { buildParentChain, localCorners, restPoint } from '../../model/measurement/geometry';
import { compiledModelToProjectDocument } from '../../project/create';
import { SourceFailureError, sourceLocation } from '../../project/source/failure';
import type { RecordEntry, RecordRegistry } from '../../project/stdlib/records';
import type {
  WorldClimate,
  WorldSettlementSpec,
  WorldSettlementTier,
  WorldSourceUnit,
  WorldVillageSpec,
} from '../../project/world/contract';
import { failWorld } from '../../project/world/parseSpec';
import { effectivelyVisibleSceneNodeIds } from '../../sceneVisibility';
import type { StructureGrid } from '../structure/contract';
import { writeSpecBoxBounds } from '../structure/mesh/batch';
import { cacheBlockState } from '../structure/mesh/faceTexture';
import { doorPanelTile } from '../structure/mesh/subvoxel';
import { structureFrameOffset } from '../structure/meta/frame';
import {
  type BlockDescriptor,
  describeBlockState,
  isInteriorVoxelDescriptor,
} from '../structure/tiles/blocks';
import { emitTrimBoxes } from '../structure/trim/trim';
import type { TrimOrientedQuad } from '../structure/trim/trimEaves';
import type {
  BridgeProfile,
  RegisteredTile,
  SettlementTheme,
  WindowStyle,
  WindowTone,
} from './contract';
import { contactBounds, type PlacementGeometry, type PlacementPart } from './footprint';
import { ZERO_SPAN } from './contract';
import { computeSoilDepth } from './terrain';
import { clamp01, fnv1a32 } from '@ashfox/internal-contracts';

const kitInvalid = (file: string, message: string): never => {
  throw new SourceFailureError([{ code: 'INVALID_ASSET_SPEC', message, file }]);
};

export const kitBundle = (records: RecordRegistry, theme: RecordEntry<'dressing_theme'>) =>
  theme.value.kits.map((id) => records.get('dressing_kit', { file: theme.file, id }));

export const validateKitRoles = (rows: readonly RecordEntry<'dressing_kit'>[]) => {
  const seen = new Set<string>();
  const crops = new Set<string>();
  const borders = new Set(['boundary']);
  for (const row of rows) {
    const id = `${row.file}#${row.id}`;
    if (seen.has(id)) kitInvalid(row.file, 'Repeated dressing kit ' + row.id);
    seen.add(id);
    const { crop, items } = row.value;
    if (crop) {
      if (crops.has(crop) || borders.has(crop)) kitInvalid(row.file, 'Repeated field role ' + crop);
      crops.add(crop);
    }
    for (const item of items.filter((i) => i.at === 'hedgerow')) {
      if (crops.has(item.role!)) kitInvalid(row.file, 'Invalid field border');
      borders.add(item.role!);
    }
  }
  return [...seen];
};

const themeKits = (
  records: RecordRegistry,
  { file, value: { kit_set, dressing } }: RecordEntry<'settlement_theme'>,
) =>
  validateKitRoles([
    ...(kit_set ? kitBundle(records, records.get('dressing_theme', { file, id: kit_set })) : []),
    ...dressing.map((id) => records.get('dressing_kit', { file, id })),
  ]);

export const inferSettlementTier = (
  explicitTier: WorldSettlementTier | undefined,
  buildingCount: number,
  radius: number,
  fortified?: boolean,
): WorldSettlementTier => {
  if (explicitTier) return explicitTier;
  if (fortified) return radius >= 82 ? 'metropolis' : 'walled_city';
  if (radius >= 68) return 'walled_city';
  if (radius >= 48) return 'town';
  if (buildingCount >= 4 || radius >= 30) return 'village';
  return 'hamlet';
};

const defaultVillageSpec = (): WorldVillageSpec => ({
  plan: 'main_street',
  center: 'none',
  dressing: 'low',
  infill: false,
});

export const villageProfile = (spec: WorldSettlementSpec) => {
  const v = spec.village ?? defaultVillageSpec();
  const tier = inferSettlementTier(v.tier, spec.buildings.length, spec.radius, v.fortified);
  const basePlaza =
    v.center === 'none' ? 5 : tier === 'walled_city' || tier === 'metropolis' ? 9 : 7;
  const plazaRadius = Math.round(Math.min(basePlaza, Math.max(5, spec.radius * 0.24)));
  return { v, tier, plazaRadius };
};

export type Markings = typeof ROAD_MARKINGS;

type Surface = Required<RoadSurfaceDeclaration>;

type Paint = Markings[keyof Markings];

interface CompiledSurface {
  readonly name: string;
  readonly slope: Surface;
  readonly section: (Surface | Paint) & { readonly topRot90?: true };
  readonly mapColor: readonly [number, number, number];
}

/** Reject collisions and truncation before any code reaches the byte grid. */
export const createSurfaceLookup = (
  authored: Readonly<Record<WorldRoadSurface, RoadSurfaceDeclaration>>,
) => {
  const byId: CompiledSurface[] = [];
  const add = (id: number, value: CompiledSurface) => {
    if (!Number.isInteger(id) || id < 0 || id > 255 || byId[id])
      throw new RangeError(`Invalid or duplicate road surface ID ${id}`);
    byId[id] = value;
  };
  for (const [name, data] of Object.entries(authored)) {
    const surface = {
      ...data,
      tunnelTile: data.tunnelTile ?? data.coreTile,
    };
    add(surface.id, { name, slope: surface, section: surface, mapColor: surface.mapColor });
  }
  for (const [name, section] of Object.entries(ROAD_MARKINGS)) {
    const slope = byId[authored[section.base].id]!.slope;
    add(section.id, {
      name,
      section,
      slope,
      mapColor: 'mapColor' in section ? section.mapColor : slope.mapColor,
    });
  }
  return (id: number) => {
    const value = byId[id];
    if (!value) throw new RangeError(`Unknown road surface ID ${id}`);
    return value;
  };
};
const surfaceTile = (records: RecordRegistry, file: string, id: string) => {
  const row = records.get('surface', { file, id });
  return (row.value.tiles[0] ?? row.id) as RegisteredTile;
};

type Rule = RecordEntry<'terrain_rule'>['value'];

const invalid = (file: string, message: string): never => {
  throw new SourceFailureError([{ file, code: 'world.biome', message }]);
};

const validate = (file: string, when: Rule['when']) => {
  if (!when) return;
  for (const [name, range] of Object.entries(when)) {
    if (Array.isArray(range) && range[0] > range[1])
      invalid(file, 'Inverted terrain interval ' + name);
  }
};

const defaultTile = (
  file: string,
  id: string,
  rules: readonly { tile: RegisteredTile; when: Rule['when'] }[],
): RegisteredTile => {
  const last = rules.at(-1);
  if (!last || last.when) return invalid(file, 'Expected an unconditional final surface for ' + id);
  if (rules.slice(0, -1).some((r) => !r.when)) invalid(file, 'Unreachable surface in ' + id);
  return last.tile;
};

const debugColor = (id: string) => {
  const hash = fnv1a32(id);
  return [hash & 255, (hash >>> 8) & 255, (hash >>> 16) & 255] as const;
};

const usesStrata = ({ when }: Pick<Rule, 'when'>) =>
  when?.strata_above !== undefined || when?.strata_below !== undefined;

const validateClimate = (row: RecordEntry<'biome'>) => {
  for (const [lo, hi] of Object.values(row.value.climate ?? {}))
    if (lo > hi || lo < 0 || hi > 1) invalid(row.file, 'Invalid climate interval for ' + row.id);
};

const gridOrder = <S extends 'biome' | 'climate_profile'>(
  records: RecordRegistry,
  schema: S,
  file: string,
  refs: readonly string[],
) => {
  const entries = refs.map((id) => records.get(schema, { file, id }));
  const known = new Set(entries);
  if (known.size !== entries.length) invalid(file, 'Duplicate grid entry for ' + schema);
  for (const row of records.all(schema)) if (!known.has(row)) entries.push(row);
  if (entries.length > 256) invalid(file, 'Expected no more than 256 grid entries for ' + schema);
  return entries;
};

const resolveBiomes = (records: RecordRegistry, rows: readonly RecordEntry<'biome'>[]) => {
  const tile = (file: string, id: string) => surfaceTile(records, file, id);
  const decode = (file: string, rows: readonly Rule[]) =>
    rows.map(({ surface, when }) => {
      validate(file, when);
      return { tile: tile(file, surface), when };
    });
  return rows.map((row) => {
    validateClimate(row);
    const { id, file, value } = row;
    const overlay = value.overlay && records.get('terrain_overlay', { file, id: value.overlay });
    const rules = overlay ? decode(overlay.file, overlay.value.surfaces) : [];
    rules.push(...decode(file, value.surfaces));
    const fallback = defaultTile(file, id, rules);
    const base = value.base ? tile(file, value.base) : fallback;
    const slot = value.slot ? tile(file, value.slot) : base;

    const grain = rules.some(usesStrata);
    const start = overlay
      ? { skip: overlay.value.surfaces.length, river: overlay.value.river }
      : undefined;
    const strata = value.strata?.map((ref) => tile(file, ref));
    const embankment =
      rules.find((r) => r.when?.strata_above !== undefined)?.tile ??
      rules.find((r) => r.when?.normal_below !== undefined)?.tile ??
      base;
    const damp =
      [...rules]
        .reverse()
        .find(
          (r) =>
            r.when &&
            r.when.normal_below === undefined &&
            r.when.normal_min === undefined &&
            r.when.strata_above === undefined &&
            r.when.strata_below === undefined &&
            r.when.river_min === undefined &&
            r.when.altitude_max === undefined &&
            (r.when.noise_above !== undefined || r.when.noise_below !== undefined),
        )?.tile ?? base;
    return {
      id,
      strata,
      debug: debugColor(id),
      plants: !!value.flora?.length,
      climate: value.climate,
      splat: value.splat ?? 'vegetated',
      base,
      slot,
      embankment,
      damp,
      horizon: value.horizon,
      rules,
      grain,
      start,
    } as const;
  });
};

type Choice = RecordEntry<'climate_rule'>['value'];

const unconditional = (r: Choice) =>
  r.sediment_above === undefined &&
  r.sediment_max === undefined &&
  r.fertility_above === undefined &&
  r.temperature_below === undefined;

const decodeClimate = (
  row: RecordEntry<'climate_profile'>,
  index: ReadonlyMap<string, number>,
  records: RecordRegistry,
) => {
  const { file, value: v } = row;
  const get = (id: string) => index.get(records.get('biome', { file, id }).id)!;
  const last = v.cover.at(-1);
  const choices = v.cover.slice(0, -1);
  if (!last || !unconditional(last) || choices.some(unconditional))
    return invalid(file, 'Expected one unconditional final biome for ' + v.label);
  if (Boolean(v.frozen_cover) !== Boolean(v.snow_line))
    invalid(file, 'Expected frozen_cover and snow_line together');
  return {
    label: v.label,
    temperature: v.temperature,
    humidity: v.humidity,
    submerged: get(v.submerged),
    channel: get(v.channel),
    exposed: get(v.exposed),
    shore: v.shore === undefined ? undefined : get(v.shore),
    frozen:
      v.frozen_cover && v.snow_line
        ? { index: get(v.frozen_cover), thresholds: v.snow_line }
        : undefined,
    cover: choices.map((r) => ({
      index: get(r.biome),
      temp: r.temperature_below ?? Infinity,
      max: r.sediment_max ?? Infinity,
      min: r.sediment_above ?? -Infinity,
      fertility: r.fertility_above ?? -Infinity,
    })),
    fallback: get(last.biome),
  };
};

const resolveTerrain = (records: RecordRegistry) => {
  const catalogs = records.all('terrain_catalog');
  const catalog = catalogs[0];
  if (!catalog || catalogs.length !== 1) return invalid('', 'Expected a single terrain catalog');
  const { file, value } = catalog;
  const biomes = resolveBiomes(records, gridOrder(records, 'biome', file, value.biomes));
  const index = new Map(biomes.map((b, i) => [b.id, i]));
  const ranges = biomes.flatMap(({ climate }, index) => (climate ? [{ ...climate, index }] : []));
  const rows = gridOrder(records, 'climate_profile', file, value.climates);
  const climates = rows.map((r) => decodeClimate(r, index, records));
  const labels = climates.map((c) => c.label);
  if (new Set(labels).size !== labels.length) invalid(file, 'Duplicate climate label');
  const primary = rows.indexOf(records.get('climate_profile', { file, id: value.primary }));
  const roadTile = (role: 'arch' | 'sand' | 'masonry' | 'weathered') => {
    const rule = records.get('terrain_rule', { file, id: 'road_' + role });
    if (rule.value.when) invalid(rule.file, 'Expected unconditional road surface for ' + role);
    return surfaceTile(records, rule.file, rule.value.surface);
  };
  const primaryClimate = climates[primary]!;
  const roadBindings = {
    ...ROAD_TILE_ROLES,
    arch: roadTile('arch'),
    sand: roadTile('sand'),
    masonry: roadTile('masonry'),
    weathered: roadTile('weathered'),
    embankment: biomes[primaryClimate.exposed]!.embankment,
    damp: biomes[primaryClimate.fallback]!.damp,
  } as const;
  // Lane profiles select a byte code by their core tile.
  const cores = Object.values(ROAD_SURFACES).map(({ coreTile }) => roadBindings[coreTile]);
  if (new Set(cores).size !== cores.length) invalid(file, 'Ambiguous road core surface');
  return { biomes, climates, labels, primary, ranges, roadBindings };
};

export type TerrainProfiles = ReturnType<typeof resolveTerrain>;

export type RoadBindings = TerrainProfiles['roadBindings'];

export const validateTerrain = (
  profiles: TerrainProfiles,
  source: WorldSourceUnit,
  file: string,
) => {
  const ids = ['any', ...profiles.biomes.map((b) => b.id)];
  const biomes = new Set(ids);
  const climates = new Set(profiles.labels);
  for (const r of source.regions)
    if (r.climate && !climates.has(r.climate))
      failWorld(file, ZERO_SPAN, 'world climate', r.climate, profiles.labels);
  for (const rule of source.scatters) {
    for (const id of rule.biomes)
      if (!biomes.has(id))
        failWorld(file, rule.span, 'scatter biome (one of ' + ids.join(', ') + ')', id, ids);
    for (const id of rule.climates)
      if (!climates.has(id)) failWorld(file, rule.span, 'world climate', id, profiles.labels);
  }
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

const validateTheme = ({ file, value, span }: RecordEntry<'settlement_theme'>) => {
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

const resolveThemes = (records: RecordRegistry, bindings: RoadBindings) => {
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
      validateTheme(entry);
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

type BridgeRule = RecordEntry<'bridge_rule'>['value'];

const invalidBridge = (file: string, message: string, code = 'world.bridge'): never => {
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
    invalidBridge(file, 'Expected a deck and pieces for every requested support');
  if (value.supports.some((limit, i) => limit <= (value.supports[i - 1] ?? 0)))
    invalidBridge(file, 'Support thresholds must be positive and increasing');
  if (value.rounding > value.clearance)
    invalidBridge(file, 'Rounding allowance exceeds crossing clearance');
  return { ...value, kit: kit.style };
};

const unconditionalBridge = (r: BridgeRule) =>
  r.min_span === undefined && r.max_span === undefined && r.below_clearance === undefined;

type Candidate = Omit<BridgeRule, 'profile'> & { readonly profile: BridgeProfile };

const decodeRules = (
  { file, value: { automatic } }: RecordEntry<'bridge_rules'>,
  get: (file: string, id: string) => BridgeProfile,
) => {
  const fallback = automatic.at(-1);
  if (!fallback || !unconditionalBridge(fallback))
    return invalidBridge(file, 'Expected a final unconditional crossing rule');
  const rules: Candidate[] = automatic.slice(0, -1).map((rule) => {
    if (unconditionalBridge(rule) || (rule.min_span ?? 0) > (rule.max_span ?? Infinity))
      invalidBridge(file, 'Unreachable crossing rule or invalid span range');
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

const resolveCaves = (records: RecordRegistry) => {
  const rows = records.all('cave_profile');
  const primary = rows.filter((r) => r.value.primary);
  const fallback = primary[0];
  if (!fallback || primary.length !== 1)
    return invalidBridge(fallback?.file ?? '', 'Expected one default cave profile', 'world.cave');
  const profiles = new Map(
    rows.map((row) => {
      const { file, value } = row;
      const surface = (id: string) => records.get('surface', { file, id }).id;
      const { height_range: h, radius_range: r, height } = value;
      if (
        (h && (h[0] < 0 || height < h[0] || height > h[1])) ||
        (r && (r[0] < 0 || r[0] > r[1] || r[1] <= 0))
      )
        invalidBridge(file, 'Invalid size range for cave profile ' + row.id, 'world.cave');
      return [
        row,
        {
          ...row,
          value: {
            ...value,
            lining: surface(value.lining),
            light_surface: surface(value.light_surface),
          },
        },
      ] as const;
    }),
  );
  return (file: string, id?: string) =>
    profiles.get(id === undefined ? fallback : records.get('cave_profile', { file, id }))!;
};

export const resolveCivilProfiles = (records: RecordRegistry) => {
  const policies = records.all('bridge_rules');
  const defaults = policies.filter((p) => p.value.authored !== undefined);
  const policy = defaults[0];
  if (!policy || defaults.length !== 1)
    return invalidBridge(policy?.file ?? '', 'Expected one default for authored crossings');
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
    cave: resolveCaves(records),
    authored: (owner: string, style?: string) => {
      if (style === undefined) return defaultProfile;
      const selected = styles.get(style);
      return (
        selected ??
        invalidBridge(
          owner,
          (selected === null ? 'Ambiguous' : 'Unknown') + ' bridge style ' + style,
        )
      );
    },
    forRoad: (theme?: SettlementTheme) => rules.get(theme?.crossings ?? policy.id)!,
  };
};

export type CivilProfiles = ReturnType<typeof resolveCivilProfiles>;
type Design = SettlementTheme['windowStyle'];

const palette = (lights: Design['upper'], lit: number) => {
  const tones: WindowTone[] = [];
  const total = lights.reduce((sum, row) => sum + row.weight, 0);
  let remaining = total;
  for (const { weight, tone } of lights) {
    remaining -= weight;
    while (tones.length < lit - Math.round((lit * remaining) / total)) tones.push(tone);
  }
  return tones;
};

export const resolveWindowStyle = (
  { grid, frame, glass, lit_share, upper, ground }: Design,
  stage: WorldTimeStage,
): WindowStyle => {
  const lit = Math.round(
    100 * (lit_share[((WORLD_TIME_STAGES.indexOf(stage) + 1) * 6) % 24] ?? lit_share[0]!),
  );
  return { grid, frame, glass, upper: palette(upper, lit), ground: palette(ground, lit) };
};

export const windowToneAt = (
  style: WindowStyle | undefined,
  worldX: number,
  worldY: number,
  worldZ: number,
  groundFloor: boolean,
): WindowTone => {
  if (!style) return 'amber';
  const cx = Math.floor(worldX / 3);
  const cy = Math.floor(worldY / 3);
  const cz = Math.floor(worldZ / 3);
  let h = (Math.imul(cx, 374761393) + Math.imul(cy, 668265263) + Math.imul(cz, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  const bucket = ((h ^ (h >>> 16)) >>> 0) % 100;
  const tones = groundFloor ? style.ground : style.upper;
  return tones[bucket - 100 + tones.length] ?? 'unlit';
};
type DraftVec = [number, number, number];

interface LocalBoxTrim {
  readonly kind: 'box';
  readonly low: Vec3;
  readonly high: Vec3;
  readonly tile: string;
  readonly skip: number;
}

export interface OrientedTrim {
  readonly kind: 'oriented';
  readonly tile: string;
  readonly quad: TrimOrientedQuad;
}

type LocalTrim = LocalBoxTrim | OrientedTrim;

export const mapTrimQuad = (
  quad: TrimOrientedQuad,
  map: (point: Vec3) => Vec3,
  normal: Vec3,
): TrimOrientedQuad => ({
  v0: map(quad.v0),
  v1: map(quad.v1),
  v2: map(quad.v2),
  v3: map(quad.v3),
  normal,
  uvs: quad.uvs,
});

export const facadeTrim = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[] = grid.states.map(describeBlockState),
): readonly LocalTrim[] => {
  const result: LocalTrim[] = [];
  const [, dy] = structureFrameOffset(grid);
  const ctx = {
    grid,
    descriptors,
    parsedStates: grid.states.map(cacheBlockState),
    maxY: grid.size[1],
  };
  emitTrimBoxes(
    ctx,
    (pos, _sample, spec, tile, skip) => {
      const low: DraftVec = [0, 0, 0];
      const high: DraftVec = [0, 0, 0];
      writeSpecBoxBounds(low, high, pos, spec, grid.size[0] / 2, grid.size[2] / 2);
      low[1] += dy;
      high[1] += dy;
      result.push({ kind: 'box', low, high, tile, skip });
      return 1;
    },
    (tile, quads) => {
      const shift = ([x, y, z]: Vec3): Vec3 => [x, y + dy, z];
      for (const quad of quads) {
        result.push({
          kind: 'oriented',
          tile,
          quad: mapTrimQuad(quad, shift, quad.normal),
        });
      }
      return quads.length;
    },
  );
  return result;
};
export const exteriorTile = (desc: BlockDescriptor) => {
  if (desc.shape === 'air' || isInteriorVoxelDescriptor(desc)) return null;
  if (desc.shape === 'door') return doorPanelTile(desc);
  return desc.shape === 'trapdoor' ? desc.top : desc.side;
};

interface Silhouette {
  readonly offset: readonly [number, number];
  readonly footprint: readonly [number, number];
  readonly height: number;
  readonly surface: string;
}

const dominant = (counts: Map<string, number>) => {
  let best = '',
    max = 0;
  for (const [tile, n] of counts)
    if (n > max) {
      best = tile;
      max = n;
    }
  return best;
};

// Count the exposed skin rather than interior partitions, foundations or furniture.
export const measureSilhouette = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): Silhouette | undefined => {
  const [width, height, depth] = grid.size;
  const origin = grid.originY ?? 0;
  const tiles = descriptors.map(exteriorTile);
  const counts = new Map<string, number>();
  let x0 = width,
    x1 = 0,
    z0 = depth,
    z1 = 0,
    top = 0;
  const stride = width * depth;
  const vox = grid.voxels;
  const visible = (idx: number) => !!tiles[vox[idx]!];
  for (let idx = Math.max(0, -origin) * stride; idx < vox.length; idx++) {
    const tile = tiles[vox[idx]!];
    if (!tile) continue;
    const x = idx % width,
      z = Math.floor(idx / width) % depth,
      y = Math.floor(idx / stride);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x + 1);
    z0 = Math.min(z0, z);
    z1 = Math.max(z1, z + 1);
    top = y + 1 + origin;
    const faces =
      Number(x === 0 || !visible(idx - 1)) +
      Number(x === width - 1 || !visible(idx + 1)) +
      Number(z === 0 || !visible(idx - width)) +
      Number(z === depth - 1 || !visible(idx + width)) +
      Number(y === height - 1 || !visible(idx + stride));
    if (faces) counts.set(tile, (counts.get(tile) ?? 0) + faces);
  }
  if (!top) return;
  return {
    offset: [(x0 + x1 - width) / 2, (z0 + z1 - depth) / 2],
    footprint: [x1 - x0, z1 - z0],
    height: top,
    surface: dominant(counts),
  };
};
type Basis = ReturnType<typeof projectCardinalBasis>;

const south = projectCardinalBasis('south');

export const fixtureVector = (
  vector: ArrayLike<number>,
  offset: number,
  basis: Basis,
  yOffset: number,
): Vec3 => {
  const [across, acrossSign] = basis.right;
  const [depth, depthSign] = basis.forward;
  return [
    vector[offset + across]! * acrossSign * south.right[1],
    vector[offset + 1]! + yOffset,
    vector[offset + depth]! * depthSign * south.forward[1],
  ];
};

const primitivePart = (points: readonly Vec3[]): PlacementPart => {
  const range = (axis: number) => {
    const values = points.map((p) => p[axis]!);
    return [Math.min(...values), Math.max(...values)] as const;
  };
  const [left, right] = range(0),
    [bottom, top] = range(1),
    [back, front] = range(2);
  return {
    center: [(left + right) / 2, bottom, (back + front) / 2],
    footprint: [right - left, front - back],
    height: top - bottom,
  };
};

const modelParts = (model: CompiledModel) => {
  const doc = compiledModelToProjectDocument(model);
  const visible = effectivelyVisibleSceneNodeIds(doc);
  const basis = projectCardinalBasis(model.forward);
  const parts: PlacementPart[] = [];
  for (const node of Object.values(doc.scene.nodes)) {
    if (!visible.has(node.id)) continue;
    const corners = localCorners(node);
    if (!corners.length) continue;
    const parents = buildParentChain(doc.scene.nodes, node, node.id);
    if (!parents.ok) throw new Error('Invalid fixture hierarchy at ' + node.id);
    const part = primitivePart(
      corners.map((corner) => {
        const [x, y, z] = fixtureVector(restPoint(corner, parents.chain), 0, basis, 0);
        const unit = model.textureDensity;
        return [x / unit, y / unit, z / unit];
      }),
    );
    if (Math.min(part.height, ...part.footprint) > 0) parts.push(part);
  }
  return parts;
};

interface Frame {
  readonly geometry: PlacementGeometry;
  readonly bounds: PlacementPart;
  readonly localOffsetY: number;
  readonly mountOffsetY: number;
}

const cache = new WeakMap<CompiledModel, Map<number | undefined, Frame>>();

/** One local frame for collision, support and both mesh paths. No scene node is changed. */
export const modelFrame = (model: CompiledModel, mountTop?: number): Frame => {
  const frames = cache.get(model) ?? new Map<number | undefined, Frame>();
  const hit = frames.get(mountTop);
  if (hit) return hit;
  const raw = modelParts(model);
  if (!raw.length) throw new Error('Fixture has no solid geometry');
  const bottom = Math.min(...raw.map((p) => p.center[1]));
  const top = Math.max(...raw.map((p) => p.center[1] + p.height));
  const mountOffsetY = mountTop === undefined ? 0 : mountTop - (top - bottom);
  const parts = raw.map(({ center: [x, y, z], ...p }) => ({
    ...p,
    center: [x, y - bottom + mountOffsetY, z] as const,
  }));
  const geometry = contactBounds(parts, mountOffsetY, top - bottom + mountOffsetY);
  const bounds = primitivePart(
    parts.flatMap(({ center: [x, y, z], footprint: [w, d], height }): Vec3[] => [
      [x - w / 2, y, z - d / 2],
      [x + w / 2, y + height, z + d / 2],
    ]),
  );
  const frame = { geometry, bounds, localOffsetY: -bottom, mountOffsetY };
  frames.set(mountTop, frame);
  cache.set(model, frames);
  return frame;
};
interface BiomeSplatResult {
  readonly biomeProfiles: TerrainProfiles['biomes'];
  readonly presentClimates: ReadonlySet<WorldClimate>;
  readonly normals: Float32Array;
  readonly biomes: Uint8Array;
  readonly splatmap: Uint8Array;
  readonly heightMin: number;
  readonly heightMax: number;
}

/** Quantizes heightfield columns to 1m integer elevation steps for seamless voxel placement. */
export const quantizeVoxelHeights = (heights: Float32Array): void => {
  for (let i = 0; i < heights.length; i += 1) {
    heights[i] = Math.round(heights[i]!) || 0;
  }
};

const computeHeightNormals = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
): Float32Array => {
  const normals = new Float32Array(gridSize * gridSize * 3);

  for (let z = 0; z < gridSize; z += 1) {
    const zm = Math.max(0, z - 1);
    const zp = Math.min(gridSize - 1, z + 1);
    const spanZ = (zp - zm) * cellSize;
    const row = z * gridSize;
    const rowM = zm * gridSize;
    const rowP = zp * gridSize;
    for (let x = 0; x < gridSize; x += 1) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(gridSize - 1, x + 1);
      const spanX = (xp - xm) * cellSize;
      const hx = spanX > 0 ? (heights[row + xm]! - heights[row + xp]!) / spanX : 0;
      const hz = spanZ > 0 ? (heights[rowM + x]! - heights[rowP + x]!) / spanZ : 0;
      const len = Math.hypot(hx, 1, hz);
      const base = (row + x) * 3;
      normals[base] = hx / len;
      normals[base + 1] = 1 / len;
      normals[base + 2] = hz / len;
    }
  }
  return normals;
};

type Climate = TerrainProfiles['climates'][number];

const classifyLand = (
  climate: Climate,
  ranges: TerrainProfiles['ranges'],
  temp: number,
  moist: number,
  sediment: number,
) => {
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!;
    if (
      temp >= r.temperature[0] &&
      temp <= r.temperature[1] &&
      moist >= r.humidity[0] &&
      moist <= r.humidity[1]
    )
      return r.index;
  }
  const fertileMoist = clamp01(moist + Math.max(0, sediment) * 0.25);
  for (let i = 0; i < climate.cover.length; i++) {
    const r = climate.cover[i]!;
    if (temp < r.temp && sediment <= r.max && sediment > r.min && fertileMoist > r.fertility)
      return r.index;
  }
  return climate.fallback;
};

const isSnowPeakCell = (
  h: number,
  seaLevel: number,
  steepDrop: number,
  temp: number,
  lines: readonly number[],
) => {
  const baseLine = seaLevel + lines[temp < 0.26 ? 1 : 0]!;
  const snowLine = baseLine + (temp - 0.2) * 28;
  if (h < snowLine) return false;
  const highAlpine = h >= snowLine + 24;
  const slopeLimit = highAlpine ? 0.56 : h >= snowLine + 10 ? 0.44 : 0.34;
  return steepDrop <= slopeLimit;
};

const classifyCellBiome = (
  h: number,
  seaLevel: number,
  slope: number,
  steepDrop: number,
  soilDepth: number,
  sediment: number,
  temp: number,
  moist: number,
  climate: Climate,
  ranges: TerrainProfiles['ranges'],
  river: number,
): number => {
  if (river > 0.32 || (sediment > 0.72 && river > 0.14 && h <= seaLevel + 14)) {
    return climate.channel;
  }
  if (h <= seaLevel - 1) return climate.submerged;
  if (h <= seaLevel + 2.5 && soilDepth > 0 && slope < 0.72 && climate.shore !== undefined) {
    return climate.shore;
  }
  if (soilDepth <= 0.06) {
    return climate.exposed;
  }
  if (climate.frozen && isSnowPeakCell(h, seaLevel, steepDrop, temp, climate.frozen.thresholds))
    return climate.frozen.index;
  return classifyLand(climate, ranges, temp, moist, sediment);
};

const writeSplatWeights = (
  splatmap: Uint8Array,
  sBase: number,
  channel: TerrainProfiles['biomes'][number]['splat'],
  soilDepth: number,
): void => {
  const rock = channel === 'rock' ? 1 : clamp01(1 - soilDepth / 0.3);
  const snow = channel === 'frozen' ? clamp01(soilDepth / 0.22) : 0;
  const sand = channel === 'sand' ? 1 - rock * 0.65 : 0;
  const grass = channel === 'vegetated' ? 1 - rock * 0.65 : 0;
  const total = rock + snow + grass + sand || 1;
  const r = Math.floor((rock / total) * 255);
  const g = Math.floor((snow / total) * 255);
  const b = Math.floor((grass / total) * 255);
  splatmap[sBase] = r;
  splatmap[sBase + 1] = g;
  splatmap[sBase + 2] = b;
  splatmap[sBase + 3] = 255 - r - g - b;
};

/** Computes vertex normals, soil-depth rock exposure, Whittaker biomes, and 4-channel splatmap (R=rock, G=snow, B=grass, A=sand). */
export const compileBiomesAndSplatmap = (
  profiles: TerrainProfiles,
  heights: Float32Array,
  temperature: Float32Array,
  moisture: Float32Array,
  climates: Uint8Array,
  riverMask: Float32Array,
  erosionField: Float32Array,
  sediment: Float32Array,
  gridSize: number,
  cellSize: number,
  seaLevel: number,
): BiomeSplatResult => {
  const count = gridSize * gridSize;
  const normals = computeHeightNormals(heights, gridSize, cellSize);
  const biomes = new Uint8Array(count);
  const splatmap = new Uint8Array(count * 4);
  const seen = new Uint8Array(profiles.climates.length);
  let heightMin = Infinity;
  let heightMax = -Infinity;

  for (let idx = 0; idx < count; idx += 1) {
    const h = heights[idx]!;
    if (h < heightMin) heightMin = h;
    if (h > heightMax) heightMax = h;
    const ny = Math.max(0.01, normals[idx * 3 + 1]!);
    const slope = Math.sqrt(Math.max(0, 1 - ny * ny)) / ny;
    const steepDrop = 1 - ny;
    const sedVal = sediment[idx]!;
    const soilDepth = computeSoilDepth(slope, erosionField[idx]!, sedVal, h - seaLevel);
    const index = climates[idx]!;
    seen[index] = 1;
    const biomeIdx = classifyCellBiome(
      h,
      seaLevel,
      slope,
      steepDrop,
      soilDepth,
      sedVal,
      temperature[idx]!,
      moisture[idx]!,
      profiles.climates[index]!,
      profiles.ranges,
      riverMask[idx]!,
    );
    biomes[idx] = biomeIdx;
    writeSplatWeights(splatmap, idx * 4, profiles.biomes[biomeIdx]!.splat, soilDepth);
  }

  const presentClimates = new Set(profiles.labels.filter((_, i) => seen[i]));
  return {
    biomeProfiles: profiles.biomes,
    normals,
    biomes,
    splatmap,
    heightMin,
    heightMax,
    presentClimates,
  };
};
