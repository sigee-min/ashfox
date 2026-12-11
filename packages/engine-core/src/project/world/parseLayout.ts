import type { AshfoxBlock, AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import { assertClosedProps } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import type {
  WorldRegionSpec,
  WorldRoadSpec,
  WorldRouteSpec,
  WorldScatterSpec,
  WorldSettlementSpec,
  WorldSettlementTier,
  WorldVillageSpec,
} from './contract';
import { parseClusterBlock, splitBlockSubBlocks } from './parseExtra';
import { WORLD_SETTLEMENT_RADIUS_MAX } from './limits';
import { parseBuildingsBlock } from './parseVillage';
import {
  collectWorldProps,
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
  recordWorldProp,
} from './parseSpec';

const REGION_KEYS = new Set([
  'landform',
  'at',
  'radius',
  'elevation',
  'climate',
  'blend',
  'coastal_plain',
  'coast_warp',
  'ruggedness',
]);
const SETTLEMENT_KEYS = new Set([
  'at',
  'radius',
  'safe_zone',
  'plan',
  'center',
  'dressing',
  'tier',
  'fortified',
  'palette',
  'districts',
  'infill',
  'vista_target',
]);
const FLATTEN_KEYS = new Set(['blend', 'elevation']);
const ROAD_KEYS = new Set(['from', 'through', 'to', 'width', 'max_slope', 'surface']);
const ROUTE_KEYS = new Set(['kind', 'from', 'through', 'to', 'width', 'max_slope', 'surface']);
const SCATTER_KEYS = new Set([
  'asset',
  'biome',
  'climate',
  'density',
  'min_spacing',
  'avoid',
  'scale',
  'seed',
]);

/** Parses a named `region` block controlling landform, elevation, and climate blending. */
export const parseRegionBlock = (stmt: AshfoxNamedBlock, file: string): WorldRegionSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'region <name>', 'anonymous');
  const { exprs } = collectWorldProps(stmt.block, file, REGION_KEYS);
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
    climate: exprs.has('climate') ? readClimate(exprs.get('climate')!, file) : 'temperate',
    blend,
    coastalPlain,
    coastWarp,
    ruggedness,
  };
};

const applySettlementStmt = (
  child: AshfoxNamedBlock['block']['statements'][number],
  state: {
    exprs: Map<string, AshfoxExpr>;
    spans: Map<string, SourceSpan>;
    flattenBlock: AshfoxBlock | null;
    buildingsBlock: AshfoxBlock | null;
  },
  file: string,
): void => {
  if (child.kind === 'assign') {
    recordWorldProp(state.exprs, state.spans, child, file);
    return;
  }
  if (child.kind === 'named-block' && child.blockKind === 'flatten') {
    if (state.flattenBlock) failWorld(file, child.span, 'single flatten block', 'duplicate');
    state.flattenBlock = child.block;
    return;
  }
  if (child.kind === 'named-block' && child.blockKind === 'buildings') {
    if (state.buildingsBlock) failWorld(file, child.span, 'single buildings block', 'duplicate');
    state.buildingsBlock = child.block;
    return;
  }
  failWorld(file, child.span, 'settlement property, flatten, or buildings', child.kind);
};

const collectSettlementParts = (stmt: AshfoxNamedBlock, file: string) => {
  const state = {
    exprs: new Map<string, AshfoxExpr>(),
    spans: new Map<string, SourceSpan>(),
    flattenBlock: null as AshfoxBlock | null,
    buildingsBlock: null as AshfoxBlock | null,
  };
  for (const child of stmt.block.statements) applySettlementStmt(child, state, file);
  assertClosedProps(
    state.exprs.keys(),
    SETTLEMENT_KEYS,
    stmt.block.span,
    (k) => state.spans.get(k)!,
    file,
    failWorld,
  );
  return state;
};

const TIER_DEFAULT_RADIUS: Readonly<Record<WorldSettlementTier, number>> = {
  hamlet: 28,
  village: 38,
  town: 54,
  walled_city: 72,
  metropolis: 92,
};

const readSettlementRadius = (expr: AshfoxExpr, file: string): number => {
  const radius = readPositiveNum(expr, file, 'settlement radius');
  if (radius > WORLD_SETTLEMENT_RADIUS_MAX) {
    return failWorld(
      file,
      expr.span,
      `settlement radius <= ${WORLD_SETTLEMENT_RADIUS_MAX}`,
      String(radius),
    );
  }
  return radius;
};

const parseSettlementVillage = (
  exprs: ReadonlyMap<string, AshfoxExpr>,
  hasBuildingsBlock: boolean,
  file: string,
): WorldVillageSpec | undefined => {
  const hasVillageKey =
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
  const { exprs, flattenBlock, buildingsBlock } = collectSettlementParts(stmt, file);
  const at = exprs.has('at')
    ? readVec2(exprs.get('at')!, file)
    : failWorld(file, stmt.span, 'settlement at = (x, z);', 'missing');
  const buildings = parseBuildingsBlock(buildingsBlock, file);
  const village = parseSettlementVillage(exprs, buildingsBlock !== null, file);
  const tierRadius = TIER_DEFAULT_RADIUS[village?.tier ?? 'hamlet'];
  const defaultRadius = village ? Math.max(tierRadius, 16 + buildings.length * 3) : 48;
  const radius = exprs.has('radius')
    ? readSettlementRadius(exprs.get('radius')!, file)
    : Math.min(defaultRadius, WORLD_SETTLEMENT_RADIUS_MAX);
  const flatProps = flattenBlock
    ? collectWorldProps(flattenBlock, file, FLATTEN_KEYS).exprs
    : new Map<string, AshfoxExpr>();
  const elevExpr = flatProps.get('elevation');
  return {
    name,
    at,
    radius,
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
  const { exprs } = collectWorldProps(stmt.block, file, ROAD_KEYS);
  return {
    name,
    from: exprs.has('from')
      ? readWaypoint(exprs.get('from')!, file)
      : failWorld(file, stmt.span, 'road from', 'missing'),
    through: exprs.has('through') ? readWaypointList(exprs.get('through')!, file) : [],
    to: exprs.has('to')
      ? readWaypoint(exprs.get('to')!, file)
      : failWorld(file, stmt.span, 'road to', 'missing'),
    width: exprs.has('width') ? readPositiveNum(exprs.get('width')!, file, 'road width') : 5,
    maxSlope: exprs.has('max_slope') ? readSlopeLimit(exprs.get('max_slope')!, file) : 0.22,
    surface: exprs.has('surface') ? readSurface(exprs.get('surface')!, file) : 'cobble',
    span: stmt.span,
  };
};

/** Parses a named `route` block (trade route or trail) connecting world waypoints. */
export const parseRouteBlock = (stmt: AshfoxNamedBlock, file: string): WorldRouteSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'route <name>', 'anonymous');
  const { exprs } = collectWorldProps(stmt.block, file, ROUTE_KEYS);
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
    width: exprs.has('width') ? readPositiveNum(exprs.get('width')!, file, 'route width') : 3.5,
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

/** Parses a named `scatter` block distributing prop assets across biomes and climates. */
export const parseScatterBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  index: number,
): WorldScatterSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'scatter <name>', 'anonymous');
  const { exprs, subs } = splitBlockSubBlocks(stmt.block, SCATTER_KEYS, ['cluster'], file);
  const cluster = parseClusterBlock(subs.get('cluster') ?? null, file);
  const density = exprs.has('density') ? readNum(exprs.get('density')!, file) : 0.04;
  if (!Number.isFinite(density) || density < 0 || density > 1) {
    return failWorld(file, stmt.span, 'density in [0, 1]', String(density));
  }
  const scaleRange = readScatterScaleRange(exprs.get('scale'), file);
  const hasExplicitAvoid = exprs.has('avoid');
  return {
    name,
    asset: exprs.has('asset')
      ? readIdent(exprs.get('asset')!, file, 'scatter asset')
      : failWorld(file, stmt.span, 'scatter asset', 'missing'),
    biomes: exprs.has('biome') ? readBiomeList(exprs.get('biome')!, file) : ['any'],
    climates: exprs.has('climate') ? readClimateList(exprs.get('climate')!, file) : [],
    density,
    minSpacing: exprs.has('min_spacing')
      ? readPositiveNum(exprs.get('min_spacing')!, file, 'min_spacing')
      : 8,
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
