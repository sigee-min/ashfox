import { worldFields } from '../../../../library/sdk/language/world';
import type { AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import {
  WORLD_LANDFORMS,
  WORLD_ROAD_SURFACES,
  WORLD_ROUTE_KINDS,
  WORLD_SCATTER_AVOIDS,
  WORLD_SETTLEMENT_PALETTES,
  WORLD_SETTLEMENT_TIERS,
  WORLD_VILLAGE_CENTERS,
  WORLD_VILLAGE_DRESSINGS,
  WORLD_VILLAGE_PLANS,
  type WorldRegionSpec,
  type WorldRoadProfileRef,
  type WorldRoadSpec,
  type WorldRoadSurface,
  type WorldRouteSpec,
  type WorldScatterSpec,
  type WorldSettlementSpec,
  type WorldVillageSpec,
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
  readBool,
  readDistrictList,
  readEnum,
  readIdent,
  readList,
  readNonNeg,
  readNum,
  readPositiveNum,
  readRange,
  readSlopeLimit,
  readVec2,
  readWaypoint,
  readWorldHeight,
} from './parseSpec';

/** Parses a named `region` block controlling landform, elevation, and climate blending. */
export const parseRegionBlock = (stmt: AshfoxNamedBlock, file: string): WorldRegionSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'region <name>', 'anonymous');
  const f = readWorldBlock(stmt.block, file, worldFields.region, undefined, stmt.span);
  const landform = readEnum(
    f.req('landform', 'region landform'),
    WORLD_LANDFORMS,
    file,
    'world landform',
    'landform kind',
  );
  const radius = f.get('radius', 256, (e) => readPositiveNum(e, file, 'region radius'));
  const climate = f.opt('climate', (e) => readIdent(e, file, 'climate kind'));
  return {
    name,
    landform,
    at: f.get('at', [0, 0] as const, (e) => readVec2(e, file)),
    radius,
    elevation: f.get('elevation', 85, (e) => readWorldHeight(e, file, 'region elevation')),
    ...(climate !== undefined ? { climate } : {}),
    blend: f.get('blend', radius * 0.25, (e) => readNonNeg(e, file, 'blend')),
    coastalPlain: f.get('coastal_plain', 0.45, (e) => readRange(e, file, 'coastal_plain', 0, 1)),
    coastWarp: f.get('coast_warp', 0.3, (e) => readRange(e, file, 'coast_warp', 0, 1)),
    ruggedness: f.get('ruggedness', 0.5, (e) => readRange(e, file, 'ruggedness', 0, 1)),
  };
};

const VILLAGE_KEYS = [
  'theme',
  'plan',
  'center',
  'dressing',
  'tier',
  'fortified',
  'palette',
  'districts',
  'infill',
  'vista_target',
] as const;

const parseSettlementVillage = (
  f: ReturnType<typeof readWorldBlock>,
  hasBuildingsBlock: boolean,
  file: string,
): WorldVillageSpec | undefined => {
  if (!hasBuildingsBlock && !VILLAGE_KEYS.some((k) => f.exprs.has(k))) return undefined;
  const dressing = f.opt('dressing', (e) =>
    readEnum(e, WORLD_VILLAGE_DRESSINGS, file, 'village dressing'),
  );
  const tier = f.opt('tier', (e) => readEnum(e, WORLD_SETTLEMENT_TIERS, file, 'settlement tier'));
  const fortified = f.opt('fortified', (e) => readBool(e, file));
  const palette = f.opt('palette', (e) =>
    readEnum(e, WORLD_SETTLEMENT_PALETTES, file, 'settlement palette'),
  );
  const districts = f.opt('districts', (e) => readDistrictList(e, file));
  const infill = f.opt('infill', (e) => readBool(e, file));
  const vistaTarget = f.opt('vista_target', (e) => readWaypoint(e, file));
  return {
    plan: f.get('plan', 'plaza_ring', (e) =>
      readEnum(e, WORLD_VILLAGE_PLANS, file, 'village plan'),
    ),
    center: f.get('center', 'well', (e) =>
      readEnum(e, WORLD_VILLAGE_CENTERS, file, 'village center'),
    ),
    ...(dressing !== undefined ? { dressing } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(fortified !== undefined ? { fortified } : {}),
    ...(palette !== undefined ? { palette } : {}),
    ...(districts !== undefined ? { districts } : {}),
    ...(infill !== undefined ? { infill } : {}),
    ...(vistaTarget !== undefined ? { vistaTarget } : {}),
  };
};

/** Parses a named `settlement` block with grading pad or declarative village configuration. */
export const parseSettlementBlock = (stmt: AshfoxNamedBlock, file: string): WorldSettlementSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'settlement <name>', 'anonymous');
  const f = splitBlockSubBlocks(stmt.block, worldFields.settlement, file, stmt.span);
  const flattenBlock = f.subs.get('flatten');
  const buildingsBlock = f.subs.get('buildings') ?? null;
  const at = readVec2(f.req('at', 'settlement at = (x, z);'), file);
  const buildings = parseBuildingsBlock(buildingsBlock, file);
  const village = parseSettlementVillage(f, buildingsBlock !== null, file);
  const tierRadius = WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS[village?.tier ?? 'hamlet'];
  const defaultRadius = village ? Math.max(tierRadius, 16 + buildings.length * 3) : 48;
  const radius = f.get('radius', Math.min(defaultRadius, WORLD_SETTLEMENT_RADIUS_MAX), (e) =>
    readPositiveNum(e, file, 'settlement radius', WORLD_SETTLEMENT_RADIUS_MAX),
  );
  const flat = flattenBlock ? readWorldBlock(flattenBlock, file, worldFields.flatten) : null;
  const elevation = flat?.opt('elevation', (e) => readWorldHeight(e, file, 'settlement elevation'));
  const themeRef = f.opt('theme', (e) => readIdent(e, file, 'settlement theme'));
  return {
    name,
    at,
    radius,
    ...(themeRef !== undefined ? { themeRef } : {}),
    safeZone: f.get('safe_zone', radius * 1.25, (e) => readPositiveNum(e, file, 'safe_zone')),
    flatten: {
      blend: flat
        ? flat.get('blend', radius * 0.35, (e) => readPositiveNum(e, file, 'flatten.blend'))
        : radius * 0.35,
      ...(elevation !== undefined ? { elevation } : {}),
    },
    buildings,
    ...(village ? { village } : {}),
    span: stmt.span,
  };
};

const parseRoadSurface = (
  expr: AshfoxExpr,
  file: string,
): WorldRoadSurface | WorldRoadProfileRef => {
  if (expr.kind === 'path' && expr.value.includes('.')) {
    const parts = expr.value.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return failWorld(
        file,
        expr.span,
        'qualified road_profile reference (alias.Name)',
        expr.value,
      );
    }
    return { ref: expr.value, span: expr.span };
  }
  return readEnum(expr, WORLD_ROAD_SURFACES, file, 'road surface');
};

const parsePathFields = <S extends WorldRoadSurface | WorldRoadProfileRef>(
  stmt: AshfoxNamedBlock,
  f: ReturnType<typeof readWorldBlock>,
  file: string,
  label: 'road' | 'route',
  defaults: {
    readonly width: number;
    readonly maxSlope: number;
    readonly surface: WorldRoadSurface;
  },
  readSurface: (expr: AshfoxExpr) => S,
) => {
  const widthExpr = f.exprs.get('width');
  const surfaceExpr = f.exprs.get('surface');
  return {
    name: stmt.name ?? failWorld(file, stmt.span, `${label} <name>`, 'anonymous'),
    from: readWaypoint(f.req('from', `${label} from`), file),
    through: f.get('through', [], (e) => readList(e, (el) => readWaypoint(el, file))),
    to: readWaypoint(f.req('to', `${label} to`), file),
    width: widthExpr
      ? readPositiveNum(widthExpr, file, `${label} width`, WORLD_ROAD_MAX_WIDTH)
      : defaults.width,
    ...(label === 'road' && widthExpr ? { widthSpan: widthExpr.span } : {}),
    maxSlope: f.get('max_slope', defaults.maxSlope, (e) => readSlopeLimit(e, file)),
    surface: surfaceExpr ? readSurface(surfaceExpr) : defaults.surface,
    span: stmt.span,
  };
};

/** Parses a named `road` block connecting world waypoints. */
export const parseRoadBlock = (stmt: AshfoxNamedBlock, file: string): WorldRoadSpec =>
  parsePathFields(
    stmt,
    readWorldBlock(stmt.block, file, worldFields.road, undefined, stmt.span),
    file,
    'road',
    { width: 5, maxSlope: 0.22, surface: 'cobble' },
    (e) => parseRoadSurface(e, file),
  );

/** Parses a named `route` block (trade route or trail) connecting world waypoints. */
export const parseRouteBlock = (stmt: AshfoxNamedBlock, file: string): WorldRouteSpec => {
  const f = readWorldBlock(stmt.block, file, worldFields.route, undefined, stmt.span);
  const kind = f.get('kind', 'trade', (e) => readEnum(e, WORLD_ROUTE_KINDS, file, 'route kind'));
  return {
    ...parsePathFields(
      stmt,
      f,
      file,
      'route',
      {
        width: 3.5,
        maxSlope: 0.3,
        surface: kind === 'trail' ? 'dirt' : 'gravel',
      },
      (e) => readEnum(e, WORLD_ROAD_SURFACES, file, 'road surface'),
    ),
    kind,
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
  const habitat = exprs.get('habitat');
  const density = exprs.get('density');
  if (stmt.name || !habitat || !density) {
    return failWorld(file, stmt.span, 'flora habitat and density', 'flora');
  }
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
  if (stmt.name || query?.kind !== 'map' || !query.entries.length) {
    return failWorld(file, stmt.span, 'one nonempty query', kind);
  }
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
  if (!along && !spacing) {
    return { minSpacing: min ? readPositiveNum(min, file, 'min_spacing') : 8 };
  }
  if (
    !along ||
    readIdent(along, file, 'along') !== 'road' ||
    !spacing ||
    cluster ||
    min ||
    fields.has('density')
  ) {
    return failWorld(file, stmt.span, 'along = road with spacing only', stmt.name!);
  }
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
  const f = splitBlockSubBlocks(stmt.block, worldFields.scatter, file, stmt.span);
  const cluster = parseClusterBlock(f.subs.get('cluster') ?? null, file);
  const hasExplicitAvoid = f.exprs.has('avoid');
  return {
    name,
    ...plantingTarget(f.exprs, file, stmt),
    biomes: f.get('biome', ['any'] as const, (e) =>
      readList(e, (el) => readIdent(el, file, 'scatter biome')),
    ),
    climates: f.get('climate', [], (e) => readList(e, (el) => readIdent(el, file, 'climate kind'))),
    density: f.get('density', 0.04, (e) => readRange(e, file, 'density', 0, 1)),
    ...scatterSpacing(f.exprs, file, stmt, !!cluster),
    avoid: f.get('avoid', ['settlements', 'roads', 'water'] as const, (e) =>
      readList(e, (el) =>
        readEnum(el, WORLD_SCATTER_AVOIDS, file, 'scatter avoid target', 'avoid target'),
      ),
    ),
    hasExplicitAvoid,
    scaleRange: readScatterScaleRange(f.exprs.get('scale'), file),
    seedOffset: f.get('seed', index + 1, (e) => Math.round(readNum(e, file))),
    ...(cluster ? { cluster } : {}),
    span: stmt.span,
  };
};
