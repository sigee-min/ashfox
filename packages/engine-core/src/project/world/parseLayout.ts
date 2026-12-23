import { worldFields } from '../../../../library/sdk/language/world';
import type { AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import {
  WORLD_EDGE_BLENDS,
  WORLD_GRADE_MODES,
  WORLD_LANDFORMS,
  WORLD_ROAD_SURFACES,
  WORLD_ROUTE_KINDS,
  WORLD_SCATTER_AVOIDS,
  WORLD_SCATTER_EXCLUDE_TAGS,
  WORLD_SETTLEMENT_PALETTES,
  WORLD_SETTLEMENT_TIERS,
  WORLD_SUBDIVISION_MODES,
  WORLD_VILLAGE_CENTERS,
  WORLD_VILLAGE_DRESSINGS,
  WORLD_VILLAGE_PLANS,
  type WorldCorridorControls,
  type WorldFlattenSpec,
  type WorldPendingConstraint,
  type WorldRegionSpec,
  type WorldRoadProfileRef,
  type WorldRoadSpec,
  type WorldRoadSurface,
  type WorldRouteSpec,
  type WorldScatterExcludeTag,
  type WorldScatterSpec,
  type WorldSettlementRecipeSpec,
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
import { failWorld } from './failure';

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

const readNumTuple2 = (
  expr: AshfoxExpr,
  file: string,
  label: string,
  ordered: boolean,
  readEl: (e: AshfoxExpr, f: string, l: string) => number = (e, f) => readNum(e, f),
): readonly [number, number] => {
  if (expr.kind !== 'tuple' || expr.elements.length !== 2) {
    return failWorld(file, expr.span, `${label} (min, max) tuple`, expr.kind);
  }
  const a = readEl(expr.elements[0]!, file, `${label} min`);
  const b = readEl(expr.elements[1]!, file, `${label} max`);
  if (ordered && a > b) {
    return failWorld(file, expr.span, `${label} min <= max`, `${a} > ${b}`);
  }
  return [a, b];
};

const readNumTuple3NonNeg = (
  expr: AshfoxExpr,
  file: string,
  label: string,
): readonly [number, number, number] => {
  if (expr.kind !== 'tuple' || expr.elements.length !== 3) {
    return failWorld(file, expr.span, `${label} (front, side, back) tuple`, expr.kind);
  }
  return [
    readNonNeg(expr.elements[0]!, file, `${label}.front`),
    readNonNeg(expr.elements[1]!, file, `${label}.side`),
    readNonNeg(expr.elements[2]!, file, `${label}.back`),
  ];
};

const parseFlattenSpec = (
  flattenBlock: AshfoxNamedBlock['block'] | undefined,
  radius: number,
  file: string,
): WorldFlattenSpec => {
  const defaultFalloff = radius * 0.35;
  if (!flattenBlock) {
    return {
      noiseDamp: 0,
      smoothRadius: 2,
      falloffRadius: defaultFalloff,
      retainingThreshold: 2,
      edgeBlend: 'quintic',
    };
  }
  const flat = readWorldBlock(flattenBlock, file, worldFields.flatten);
  const elevation = flat.opt('elevation', (e) => readWorldHeight(e, file, 'settlement elevation'));
  const noiseDamp = flat.get('noise_damp', 0, (e) =>
    readRange(e, file, 'flatten.noise_damp', 0, 1),
  );
  const smoothRadius = flat.get('smooth_radius', 2, (e) =>
    readNonNeg(e, file, 'flatten.smooth_radius'),
  );
  if (noiseDamp > 0 && smoothRadius <= 0) {
    failWorld(
      file,
      flat.spans.get('smooth_radius') ?? flattenBlock.span,
      'positive flatten.smooth_radius when noise_damp > 0',
      String(smoothRadius),
    );
  }
  const falloffRadius = flat.get('falloff_radius', defaultFalloff, (e) =>
    readNonNeg(e, file, 'flatten.falloff_radius'),
  );
  const retainingThreshold = flat.get('retaining_threshold', 2, (e) =>
    readNonNeg(e, file, 'flatten.retaining_threshold'),
  );
  const edgeBlend = flat.get('edge_blend', 'quintic', (e) =>
    readEnum(e, WORLD_EDGE_BLENDS, file, 'flatten.edge_blend'),
  );
  return {
    ...(elevation !== undefined ? { elevation } : {}),
    noiseDamp,
    smoothRadius,
    falloffRadius,
    retainingThreshold,
    edgeBlend,
    span: flattenBlock.span,
  };
};

const parseSettlementRecipe = (
  f: ReturnType<typeof readWorldBlock>,
  file: string,
): {
  readonly recipe?: WorldSettlementRecipeSpec;
  readonly spans: readonly WorldPendingConstraint[];
} => {
  const spans: WorldPendingConstraint[] = [];
  const mark = (field: string, owner: string) => {
    const span = f.spans.get(field);
    if (span) spans.push({ owner, field, track: 'S4', span });
  };
  const owner = 'settlement';
  const subdivision = f.opt('subdivision', (e) => {
    mark('subdivision', owner);
    return readEnum(e, WORLD_SUBDIVISION_MODES, file, 'settlement subdivision');
  });
  const axisWeights = f.opt('axis_weights', (e) => {
    mark('axis_weights', owner);
    return readNumTuple2(e, file, 'axis_weights', false, (el, fl, lb) => readNonNeg(el, fl, lb));
  });
  const spacing = f.opt('spacing', (e) => {
    mark('spacing', owner);
    return readNonNeg(e, file, 'settlement spacing');
  });
  const setbacks = f.opt('setbacks', (e) => {
    mark('setbacks', owner);
    return readNumTuple3NonNeg(e, file, 'settlement setbacks');
  });
  const parcelArea = f.opt('parcel_area', (e) => {
    mark('parcel_area', owner);
    return readNumTuple2(e, file, 'parcel_area', true, readPositiveNum);
  });
  const frontageBounds = f.opt('frontage_bounds', (e) => {
    mark('frontage_bounds', owner);
    return readNumTuple2(e, file, 'frontage_bounds', true, readPositiveNum);
  });
  const uses = f.opt('uses', (e) => {
    mark('uses', owner);
    return readList(e, (el) => readIdent(el, file, 'settlement use tag'));
  });
  const contourBias = f.opt('contour_bias', (e) => {
    mark('contour_bias', owner);
    return readRange(e, file, 'settlement contour_bias', 0, 1);
  });
  if (!spans.length) return { spans };
  return {
    recipe: {
      ...(subdivision !== undefined ? { subdivision } : {}),
      ...(axisWeights !== undefined ? { axisWeights } : {}),
      ...(spacing !== undefined ? { spacing } : {}),
      ...(setbacks !== undefined ? { setbacks } : {}),
      ...(parcelArea !== undefined ? { parcelArea } : {}),
      ...(frontageBounds !== undefined ? { frontageBounds } : {}),
      ...(uses !== undefined ? { uses } : {}),
      ...(contourBias !== undefined ? { contourBias } : {}),
    },
    spans,
  };
};

/** Parses a named `settlement` block with grading pad or declarative village configuration. */
export const parseSettlementBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  pending?: WorldPendingConstraint[],
): WorldSettlementSpec => {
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
  const flatten = parseFlattenSpec(flattenBlock, radius, file);
  const { recipe, spans } = parseSettlementRecipe(f, file);
  if (pending && spans.length) {
    for (const s of spans) pending.push({ ...s, owner: `settlement ${name}` });
  }
  const themeRef = f.opt('theme', (e) => readIdent(e, file, 'settlement theme'));
  return {
    name,
    at,
    radius,
    ...(themeRef !== undefined ? { themeRef } : {}),
    safeZone: f.get('safe_zone', radius * 1.25, (e) => readPositiveNum(e, file, 'safe_zone')),
    flatten,
    ...(recipe ? { recipe } : {}),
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

const parseCorridorControls = (
  f: ReturnType<typeof readWorldBlock>,
  file: string,
  owner: string,
  pending?: WorldPendingConstraint[],
): WorldCorridorControls => {
  const mark = (field: string) => {
    const span = f.spans.get(field);
    if (pending && span) pending.push({ owner, field, track: 'S1', span });
  };
  const contourBias = f.opt('contour_bias', (e) => {
    mark('contour_bias');
    return readRange(e, file, `${owner}.contour_bias`, 0, 1);
  });
  const gradeMode = f.opt('grade_mode', (e) => {
    mark('grade_mode');
    return readEnum(e, WORLD_GRADE_MODES, file, `${owner}.grade_mode`);
  });
  const edgeBlend = f.opt('edge_blend', (e) =>
    readEnum(e, WORLD_EDGE_BLENDS, file, `${owner}.edge_blend`),
  );
  const clearanceMask = f.opt('clearance_mask', (e) => {
    mark('clearance_mask');
    return readList(e, (el) => readIdent(el, file, 'clearance mask tag'));
  });
  const noiseDamp = f.opt('noise_damp', (e) => readRange(e, file, `${owner}.noise_damp`, 0, 1));
  const smoothRadius = f.opt('smooth_radius', (e) => readNonNeg(e, file, `${owner}.smooth_radius`));
  if (noiseDamp !== undefined && noiseDamp > 0 && smoothRadius !== undefined && smoothRadius <= 0) {
    failWorld(
      file,
      f.spans.get('smooth_radius')!,
      `positive ${owner}.smooth_radius when noise_damp > 0`,
      String(smoothRadius),
    );
  }
  const falloffRadius = f.opt('falloff_radius', (e) =>
    readNonNeg(e, file, `${owner}.falloff_radius`),
  );
  const retainingThreshold = f.opt('retaining_threshold', (e) =>
    readNonNeg(e, file, `${owner}.retaining_threshold`),
  );
  return {
    ...(contourBias !== undefined ? { contourBias } : {}),
    ...(gradeMode !== undefined ? { gradeMode } : {}),
    ...(edgeBlend !== undefined ? { edgeBlend } : {}),
    ...(clearanceMask !== undefined ? { clearanceMask } : {}),
    ...(noiseDamp !== undefined ? { noiseDamp } : {}),
    ...(smoothRadius !== undefined ? { smoothRadius } : {}),
    ...(falloffRadius !== undefined ? { falloffRadius } : {}),
    ...(retainingThreshold !== undefined ? { retainingThreshold } : {}),
  };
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
  pending?: WorldPendingConstraint[],
) => {
  const name = stmt.name ?? failWorld(file, stmt.span, `${label} <name>`, 'anonymous');
  const widthExpr = f.exprs.get('width');
  const surfaceExpr = f.exprs.get('surface');
  return {
    name,
    from: readWaypoint(f.req('from', `${label} from`), file),
    through: f.get('through', [], (e) => readList(e, (el) => readWaypoint(el, file))),
    to: readWaypoint(f.req('to', `${label} to`), file),
    width: widthExpr
      ? readPositiveNum(widthExpr, file, `${label} width`, WORLD_ROAD_MAX_WIDTH)
      : defaults.width,
    ...(label === 'road' && widthExpr ? { widthSpan: widthExpr.span } : {}),
    maxSlope: f.get('max_slope', defaults.maxSlope, (e) => readSlopeLimit(e, file)),
    surface: surfaceExpr ? readSurface(surfaceExpr) : defaults.surface,
    ...parseCorridorControls(f, file, `${label} ${name}`, pending),
    span: stmt.span,
  };
};

/** Parses a named `road` block connecting world waypoints. */
export const parseRoadBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  pending?: WorldPendingConstraint[],
): WorldRoadSpec =>
  parsePathFields(
    stmt,
    readWorldBlock(stmt.block, file, worldFields.road, undefined, stmt.span),
    file,
    'road',
    { width: 5, maxSlope: 0.22, surface: 'cobble' },
    (e) => parseRoadSurface(e, file),
    pending,
  );

/** Parses a named `route` block (trade route or trail) connecting world waypoints. */
export const parseRouteBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  pending?: WorldPendingConstraint[],
): WorldRouteSpec => {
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
      pending,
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

const readScatterExcludeTag = (expr: AshfoxExpr, file: string): WorldScatterExcludeTag => {
  const raw = readIdent(expr, file, 'exclude mask tag');
  const tag = WORLD_SCATTER_EXCLUDE_TAGS.find((entry) => entry === raw.toLowerCase());
  if (!tag) {
    return failWorld(file, expr.span, 'scatter exclude_mask tag', raw, WORLD_SCATTER_EXCLUDE_TAGS);
  }
  return tag;
};

const parseScatterSpatialFields = (
  f: ReturnType<typeof readWorldBlock>,
  file: string,
  owner: string,
  hasEdgeAlong: boolean,
  pending?: WorldPendingConstraint[],
) => {
  const mark = (field: string) => {
    const span = f.spans.get(field);
    if (pending && span) pending.push({ owner, field, track: 'S3', span });
  };
  const corridorBand = f.opt('corridor_band', (e) => {
    mark('corridor_band');
    return readNumTuple2(e, file, 'corridor_band', true);
  });
  const coastBand = f.opt('coast_band', (e) => {
    mark('coast_band');
    return readNumTuple2(e, file, 'coast_band', true);
  });
  const slopeRange = f.opt('slope_range', (e) => {
    mark('slope_range');
    return readNumTuple2(e, file, 'slope_range', true, (el, fl, lb) => readRange(el, fl, lb, 0, 2));
  });
  const elevationRange = f.opt('elevation_range', (e) => {
    mark('elevation_range');
    return readNumTuple2(e, file, 'elevation_range', true, readWorldHeight);
  });
  const alongEdge = f.opt('along_edge', (e) => {
    mark('along_edge');
    if (e.kind !== 'tuple' || e.elements.length !== 2) {
      return failWorld(file, e.span, 'along_edge (offset, step) tuple', e.kind);
    }
    return [
      readNum(e.elements[0]!, file),
      readPositiveNum(e.elements[1]!, file, 'along_edge step'),
    ] as const;
  });
  const inset = f.opt('inset', (e) => {
    mark('inset');
    return readNonNeg(e, file, 'scatter inset');
  });
  const poissonSpacing = f.opt('poisson_spacing', (e) => {
    mark('poisson_spacing');
    return readPositiveNum(e, file, 'poisson_spacing');
  });
  const excludeMask = f.opt('exclude_mask', (e) => {
    mark('exclude_mask');
    return readList(e, (el) => readScatterExcludeTag(el, file));
  });
  if (inset !== undefined && !hasEdgeAlong && alongEdge === undefined) {
    failWorld(
      file,
      f.spans.get('inset')!,
      'inset requires along = road or along_edge',
      String(inset),
    );
  }
  return {
    ...(corridorBand !== undefined ? { corridorBand } : {}),
    ...(coastBand !== undefined ? { coastBand } : {}),
    ...(slopeRange !== undefined ? { slopeRange } : {}),
    ...(elevationRange !== undefined ? { elevationRange } : {}),
    ...(alongEdge !== undefined ? { alongEdge } : {}),
    ...(inset !== undefined ? { inset } : {}),
    ...(poissonSpacing !== undefined ? { poissonSpacing } : {}),
    ...(excludeMask !== undefined ? { excludeMask } : {}),
  };
};

/** Parses a named `scatter` block distributing prop assets across biomes and climates. */
export const parseScatterBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  index: number,
  pending?: WorldPendingConstraint[],
): WorldScatterSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'scatter <name>', 'anonymous');
  const f = splitBlockSubBlocks(stmt.block, worldFields.scatter, file, stmt.span);
  const cluster = parseClusterBlock(f.subs.get('cluster') ?? null, file);
  const hasExplicitAvoid = f.exprs.has('avoid');
  const spacing = scatterSpacing(f.exprs, file, stmt, !!cluster);
  return {
    name,
    ...plantingTarget(f.exprs, file, stmt),
    biomes: f.get('biome', ['any'] as const, (e) =>
      readList(e, (el) => readIdent(el, file, 'scatter biome')),
    ),
    climates: f.get('climate', [], (e) => readList(e, (el) => readIdent(el, file, 'climate kind'))),
    density: f.get('density', 0.04, (e) => readRange(e, file, 'density', 0, 1)),
    ...spacing,
    avoid: f.get('avoid', ['settlements', 'roads', 'water'] as const, (e) =>
      readList(e, (el) =>
        readEnum(el, WORLD_SCATTER_AVOIDS, file, 'scatter avoid target', 'avoid target'),
      ),
    ),
    hasExplicitAvoid,
    scaleRange: readScatterScaleRange(f.exprs.get('scale'), file),
    seedOffset: f.get('seed', index + 1, (e) => Math.round(readNum(e, file))),
    ...(cluster ? { cluster } : {}),
    ...parseScatterSpatialFields(f, file, `scatter ${name}`, spacing.along === 'road', pending),
    span: stmt.span,
  };
};
