import { worldFields } from '../../../../library/sdk/language/world';
import type { AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';

import type {
  WorldRegionSpec,
  WorldRoadSpec,
  WorldRouteSpec,
  WorldScatterSpec,
  WorldSettlementSpec,
  WorldVillageSpec,
} from './contract';
import { parseClusterBlock, splitBlockSubBlocks } from './parseExtra';
import {
  WORLD_SETTLEMENT_RADIUS_MAX,
  WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS,
  WORLD_ROAD_MAX_WIDTH,
} from './limits';
import { parseBuildingsBlock } from './parseVillage';
import {
  readWorldBlock,
  failWorld,
  readAvoidList,
  readBiomeList,
  readBool,
  readClimate,
  readClimateList,
  readDistrictList,
  readIdent,
  readLandform,
  readNum,
  readPositiveNum,
  readRouteKind,
  readSettlementPalette,
  readSettlementTier,
  readSlopeLimit,
  readSurface,
  readUnitInterval,
  readVec2,
  readVillageCenter,
  readVillageDressing,
  readVillagePlan,
  readWaypoint,
  readWaypointList,
  readWorldHeight,
} from './parseSpec';

/** Parses a named `region` block controlling landform, elevation, and climate blending. */
export const parseRegionBlock = (stmt: AshfoxNamedBlock, file: string): WorldRegionSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'region <name>', 'anonymous');
  const { exprs } = readWorldBlock(stmt.block, file, worldFields.region);
  const landform = exprs.has('landform')
    ? readLandform(exprs.get('landform')!, file)
    : failWorld(file, stmt.span, 'region landform', 'missing');
  const radius = exprs.has('radius')
    ? readPositiveNum(exprs.get('radius')!, file, 'region radius')
    : 256;
  const blend = exprs.has('blend') ? readNum(exprs.get('blend')!, file) : radius * 0.25;
  if (blend < 0) return failWorld(file, exprs.get('blend')!.span, 'blend >= 0', String(blend));
  const coastalPlain = exprs.has('coastal_plain')
    ? readUnitInterval(exprs.get('coastal_plain')!, file, 'coastal_plain')
    : 0.45;
  const coastWarp = exprs.has('coast_warp')
    ? readUnitInterval(exprs.get('coast_warp')!, file, 'coast_warp')
    : 0.3;
  const ruggedness = exprs.has('ruggedness')
    ? readUnitInterval(exprs.get('ruggedness')!, file, 'ruggedness')
    : 0.5;
  return {
    name,
    landform,
    at: exprs.has('at') ? readVec2(exprs.get('at')!, file) : ([0, 0] as const),
    radius,
    elevation: exprs.has('elevation')
      ? readWorldHeight(exprs.get('elevation')!, file, 'region elevation')
      : 85,
    ...(exprs.has('climate') && { climate: readClimate(exprs.get('climate')!, file) }),
    blend,
    coastalPlain,
    coastWarp,
    ruggedness,
  };
};

const readLayoutLength = (expr: AshfoxExpr, file: string, label: string, limit: number): number => {
  const value = readPositiveNum(expr, file, label);
  if (value > limit) return failWorld(file, expr.span, `${label} <= ${limit}`, String(value));
  return value;
};

const parseSettlementVillage = (
  exprs: ReadonlyMap<string, AshfoxExpr>,
  hasBuildingsBlock: boolean,
  file: string,
): WorldVillageSpec | undefined => {
  const hasVillageKey =
    exprs.has('theme') ||
    exprs.has('plan') ||
    exprs.has('center') ||
    exprs.has('dressing') ||
    exprs.has('tier') ||
    exprs.has('fortified') ||
    exprs.has('palette') ||
    exprs.has('districts') ||
    exprs.has('infill') ||
    exprs.has('vista_target');
  if (!hasVillageKey && !hasBuildingsBlock) return undefined;
  return {
    plan: exprs.has('plan') ? readVillagePlan(exprs.get('plan')!, file) : 'plaza_ring',
    center: exprs.has('center') ? readVillageCenter(exprs.get('center')!, file) : 'well',
    ...(exprs.has('dressing')
      ? { dressing: readVillageDressing(exprs.get('dressing')!, file) }
      : {}),
    ...(exprs.has('tier') ? { tier: readSettlementTier(exprs.get('tier')!, file) } : {}),
    ...(exprs.has('fortified') ? { fortified: readBool(exprs.get('fortified')!, file) } : {}),
    ...(exprs.has('palette')
      ? { palette: readSettlementPalette(exprs.get('palette')!, file) }
      : {}),
    ...(exprs.has('districts')
      ? { districts: readDistrictList(exprs.get('districts')!, file) }
      : {}),
    ...(exprs.has('infill') ? { infill: readBool(exprs.get('infill')!, file) } : {}),
    ...(exprs.has('vista_target')
      ? { vistaTarget: readWaypoint(exprs.get('vista_target')!, file) }
      : {}),
  };
};

/** Parses a named `settlement` block with grading pad or declarative village configuration. */
export const parseSettlementBlock = (stmt: AshfoxNamedBlock, file: string): WorldSettlementSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'settlement <name>', 'anonymous');
  const { exprs, subs } = splitBlockSubBlocks(stmt.block, worldFields.settlement, file);
  const flattenBlock = subs.get('flatten'),
    buildingsBlock = subs.get('buildings') ?? null;
  const at = exprs.has('at')
    ? readVec2(exprs.get('at')!, file)
    : failWorld(file, stmt.span, 'settlement at = (x, z);', 'missing');
  const buildings = parseBuildingsBlock(buildingsBlock, file);
  const village = parseSettlementVillage(exprs, buildingsBlock !== null, file);
  const tierRadius = WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS[village?.tier ?? 'hamlet'];
  const defaultRadius = village ? Math.max(tierRadius, 16 + buildings.length * 3) : 48;
  const radius = exprs.has('radius')
    ? readLayoutLength(exprs.get('radius')!, file, 'settlement radius', WORLD_SETTLEMENT_RADIUS_MAX)
    : Math.min(defaultRadius, WORLD_SETTLEMENT_RADIUS_MAX);
  const flatProps = flattenBlock
    ? readWorldBlock(flattenBlock, file, worldFields.flatten).exprs
    : new Map<string, AshfoxExpr>();
  const elevExpr = flatProps.get('elevation');
  return {
    name,
    at,
    radius,
    ...(exprs.has('theme')
      ? { themeRef: readIdent(exprs.get('theme')!, file, 'settlement theme') }
      : {}),
    safeZone: exprs.has('safe_zone')
      ? readPositiveNum(exprs.get('safe_zone')!, file, 'safe_zone')
      : radius * 1.25,
    flatten: {
      blend: flatProps.has('blend')
        ? readPositiveNum(flatProps.get('blend')!, file, 'flatten.blend')
        : radius * 0.35,
      ...(elevExpr ? { elevation: readWorldHeight(elevExpr, file, 'settlement elevation') } : {}),
    },
    buildings,
    ...(village ? { village } : {}),
    span: stmt.span,
  };
};

/** Parses a named `road` block connecting world waypoints. */
export const parseRoadBlock = (stmt: AshfoxNamedBlock, file: string): WorldRoadSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'road <name>', 'anonymous');
  const { exprs } = readWorldBlock(stmt.block, file, worldFields.road);
  return {
    name,
    from: exprs.has('from')
      ? readWaypoint(exprs.get('from')!, file)
      : failWorld(file, stmt.span, 'road from', 'missing'),
    through: exprs.has('through') ? readWaypointList(exprs.get('through')!, file) : [],
    to: exprs.has('to')
      ? readWaypoint(exprs.get('to')!, file)
      : failWorld(file, stmt.span, 'road to', 'missing'),
    width: exprs.has('width')
      ? readLayoutLength(exprs.get('width')!, file, 'road width', WORLD_ROAD_MAX_WIDTH)
      : 5,
    maxSlope: exprs.has('max_slope') ? readSlopeLimit(exprs.get('max_slope')!, file) : 0.22,
    surface: exprs.has('surface') ? readSurface(exprs.get('surface')!, file) : 'cobble',
    span: stmt.span,
  };
};

/** Parses a named `route` block (trade route or trail) connecting world waypoints. */
export const parseRouteBlock = (stmt: AshfoxNamedBlock, file: string): WorldRouteSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'route <name>', 'anonymous');
  const { exprs } = readWorldBlock(stmt.block, file, worldFields.route);
  const kind = exprs.has('kind') ? readRouteKind(exprs.get('kind')!, file) : 'trade';
  return {
    name,
    kind,
    from: exprs.has('from')
      ? readWaypoint(exprs.get('from')!, file)
      : failWorld(file, stmt.span, 'route from', 'missing'),
    through: exprs.has('through') ? readWaypointList(exprs.get('through')!, file) : [],
    to: exprs.has('to')
      ? readWaypoint(exprs.get('to')!, file)
      : failWorld(file, stmt.span, 'route to', 'missing'),
    width: exprs.has('width')
      ? readLayoutLength(exprs.get('width')!, file, 'route width', WORLD_ROAD_MAX_WIDTH)
      : 3.5,
    maxSlope: exprs.has('max_slope') ? readSlopeLimit(exprs.get('max_slope')!, file) : 0.3,
    surface: exprs.has('surface')
      ? readSurface(exprs.get('surface')!, file)
      : kind === 'trail'
        ? 'dirt'
        : 'gravel',
    span: stmt.span,
  };
};

const readScatterScaleRange = (
  expr: AshfoxExpr | undefined,
  file: string,
): readonly [number, number] => {
  if (!expr) return [0.85, 1.15];
  if (expr.kind !== 'tuple') {
    const scale = readPositiveNum(expr, file, 'scale');
    return [scale, scale];
  }
  if (expr.elements.length !== 2) {
    return failWorld(file, expr.span, 'scale (min, max) tuple', `${expr.elements.length} elements`);
  }
  const min = readPositiveNum(expr.elements[0]!, file, 'scale minimum');
  const max = readPositiveNum(expr.elements[1]!, file, 'scale maximum');
  if (min > max) {
    return failWorld(file, expr.span, 'scale minimum <= maximum', `${min} > ${max}`);
  }
  return [min, max];
};

const plantingTarget = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
  stmt: AshfoxNamedBlock,
) => {
  const asset = fields.get('asset');
  const query = fields.get('query');
  if (asset && !query) return { asset: readIdent(asset, file, stmt.blockKind + ' asset') };
  if (asset || query?.kind !== 'map' || !query.entries.length)
    return failWorld(
      file,
      stmt.span,
      'one ' + stmt.blockKind + ' asset or nonempty query',
      stmt.name ?? stmt.blockKind,
    );
  return { asset: '', query: readTags(query, file) };
};
const readTags = (query: Extract<AshfoxExpr, { kind: 'map' }>, file: string) => {
  const tags: Record<string, string[]> = {};
  for (const { key, value, span } of query.entries) {
    if (!['all', 'any', 'none'].includes(key) || Object.hasOwn(tags, key))
      return failWorld(file, span, 'unique all, any or none clause', key);
    if (value.kind !== 'list' || !value.elements.length)
      return failWorld(file, span, 'nonempty tag list', key);
    tags[key] = value.elements.map((tag) => readIdent(tag, file, 'asset tag'));
  }
  return tags;
};
export const parseFloraQuery = (stmt: AshfoxNamedBlock, file: string) => {
  const { exprs } = readWorldBlock(stmt.block, file, worldFields.flora);
  const habitat = exprs.get('habitat'),
    density = exprs.get('density');
  if (stmt.name || !habitat || !density)
    return failWorld(file, stmt.span, 'flora habitat and density', 'flora');
  return {
    ...plantingTarget(exprs, file, stmt),
    habitat: readIdent(habitat, file, 'habitat'),
    density: readPositiveNum(density, file, 'density'),
  };
};
export const parseGrowthQuery = (
  stmt: AshfoxNamedBlock,
  file: string,
  kind: 'trees' | 'natural',
) => {
  const { exprs } = readWorldBlock(stmt.block, file, worldFields[kind]);
  const query = exprs.get('query');
  if (stmt.name || query?.kind !== 'map' || !query.entries.length)
    return failWorld(file, stmt.span, 'one nonempty query', kind);
  return { kind, query: readTags(query, file), span: stmt.span };
};

const scatterSpacing = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
  stmt: AshfoxNamedBlock,
  cluster: boolean,
) => {
  const along = fields.get('along');
  const spacing = fields.get('spacing');
  const min = fields.get('min_spacing');
  if (!along && !spacing)
    return { minSpacing: min ? readPositiveNum(min, file, 'min_spacing') : 8 };
  if (
    !along ||
    readIdent(along, file, 'along') !== 'road' ||
    !spacing ||
    cluster ||
    min ||
    fields.has('density')
  )
    return failWorld(file, stmt.span, 'along = road with spacing only', stmt.name!);
  const minSpacing = readNum(spacing, file, new Set(['plain', 'unit', 'block', 'metre']));
  if (minSpacing < 1) return failWorld(file, spacing.span, 'spacing >= 1m', String(minSpacing));
  return { along: 'road' as const, minSpacing };
};

/** Parses a named `scatter` block distributing prop assets across biomes and climates. */
export const parseScatterBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  index: number,
): WorldScatterSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'scatter <name>', 'anonymous');
  const { exprs, subs } = splitBlockSubBlocks(stmt.block, worldFields.scatter, file);
  const cluster = parseClusterBlock(subs.get('cluster') ?? null, file);
  const density = exprs.has('density') ? readNum(exprs.get('density')!, file) : 0.04;
  if (!Number.isFinite(density) || density < 0 || density > 1) {
    return failWorld(file, stmt.span, 'density in [0, 1]', String(density));
  }
  const scaleRange = readScatterScaleRange(exprs.get('scale'), file);
  const hasExplicitAvoid = exprs.has('avoid');
  return {
    name,
    ...plantingTarget(exprs, file, stmt),
    biomes: exprs.has('biome') ? readBiomeList(exprs.get('biome')!, file) : ['any'],
    climates: exprs.has('climate') ? readClimateList(exprs.get('climate')!, file) : [],
    density,
    ...scatterSpacing(exprs, file, stmt, !!cluster),
    avoid: hasExplicitAvoid
      ? readAvoidList(exprs.get('avoid')!, file)
      : (['settlements', 'roads', 'water'] as const),
    hasExplicitAvoid,
    scaleRange,
    seedOffset: exprs.has('seed') ? Math.round(readNum(exprs.get('seed')!, file)) : index + 1,
    ...(cluster ? { cluster } : {}),
    span: stmt.span,
  };
};
