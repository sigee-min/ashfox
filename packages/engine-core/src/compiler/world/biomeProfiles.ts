import { fnv1a32 } from '@ashfox/internal-contracts';
import { failWorld } from '../../project/world/parseSpec';
import type { WorldSourceUnit } from '../../project/world/contract';
import { ZERO_SPAN } from './presetScope';
import type { RecordEntry, RecordRegistry } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';

import { ROAD_TILE_ROLES, ROAD_SURFACES } from '../../../../library/sdk/spec/roadSurfaces';
import type { RegisteredTile } from './contractWorldEnv';

export const surfaceTile = (records: RecordRegistry, file: string, id: string) => {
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
export type BiomeProfiles = ReturnType<typeof resolveBiomes>;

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

export const resolveTerrain = (records: RecordRegistry) => {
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
