import type { AshfoxBlock, AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import { assertClosedProps, assertSimpleAssign } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import type {
  WorldAtmospherePreset,
  WorldAtmosphereSpec,
  WorldErosionSpec,
  WorldHydrologySpec,
  WorldPlacementSpec,
  WorldRegionSpec,
  WorldRoadSpec,
  WorldRouteSpec,
  WorldScatterSpec,
  WorldSettlementSpec,
  WorldTerrainEdge,
  WorldTerrainSpec,
} from './contract';
import {
  parseCloudsBlock,
  parseClusterBlock,
  parsePlacementStmt,
  parseValleyMistBlock,
  splitBlockSubBlocks,
} from './parseExtra';
import {
  collectWorldProps,
  failWorld,
  readAngleDeg,
  readAtmospherePreset,
  readAvoidList,
  readBool,
  readClimate,
  readClimateList,
  readColorHex,
  readIdent,
  readLandform,
  readNum,
  readPositiveNum,
  readWorldHeight,
  readRouteKind,
  readSlopeLimit,
  readBiomeList,
  readSurface,
  readTerrainEdge,
  readUnitInterval,
  readVec2,
  readWaypoint,
  readWaypointList,
} from './parseSpec';
import { assertTerrainMeshBudget, assertTerrainSize } from './terrainBudget';

const TERRAIN_KEYS = new Set([
  'size',
  'chunk_size',
  'streaming',
  'sea_level',
  'ocean_floor',
  'seed',
  'chunk_quads',
  'edge',
]);

export interface ParsedTerrainBlock extends Omit<WorldTerrainSpec, 'edge'> {
  readonly edge?: WorldTerrainEdge;
}
const EROSION_KEYS = new Set(['hydraulic', 'thermal']);
const HYDROLOGY_KEYS = new Set(['rivers', 'lakes']);
const ATMOSPHERE_KEYS = new Set([
  'preset',
  'sun_elevation',
  'sun_azimuth',
  'fog_color',
  'fog_density',
]);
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
const SETTLEMENT_KEYS = new Set(['at', 'radius', 'safe_zone', 'elevation']);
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

export const ATMOSPHERE_DEFAULTS: Readonly<Record<WorldAtmospherePreset, WorldAtmosphereSpec>> = {
  golden_hour: {
    preset: 'golden_hour',
    sunElevationDeg: 22,
    sunAzimuthDeg: 235,
    fogColor: '#e8c49e',
    fogDensity: 0.0022,
  },
  clear_day: {
    preset: 'clear_day',
    sunElevationDeg: 52,
    sunAzimuthDeg: 210,
    fogColor: '#cfe4f7',
    fogDensity: 0.0012,
  },
  overcast: {
    preset: 'overcast',
    sunElevationDeg: 38,
    sunAzimuthDeg: 185,
    fogColor: '#b9c4cf',
    fogDensity: 0.0035,
  },
  twilight: {
    preset: 'twilight',
    sunElevationDeg: 10,
    sunAzimuthDeg: 265,
    fogColor: '#5c6687',
    fogDensity: 0.0028,
  },
};

const readNonNegFactor = (
  exprs: Map<string, AshfoxExpr>,
  key: string,
  def: number,
  file: string,
): number => {
  const expr = exprs.get(key);
  if (!expr) return def;
  if (expr.kind === 'boolean') return expr.value ? def : 0;
  const val = readNum(expr, file);
  if (!Number.isFinite(val) || val < 0) return failWorld(file, expr.span, '>= 0', String(val));
  return val;
};

const parseErosionBlock = (block: AshfoxBlock | null, file: string): WorldErosionSpec => {
  if (!block) return { hydraulic: 0.5, thermal: 0.35 };
  const { exprs } = collectWorldProps(block, file, EROSION_KEYS);
  return {
    hydraulic: readNonNegFactor(exprs, 'hydraulic', 0.5, file),
    thermal: readNonNegFactor(exprs, 'thermal', 0.35, file),
  };
};

const parseHydrologyBlock = (block: AshfoxBlock | null, file: string): WorldHydrologySpec => {
  if (!block) return { rivers: 4, lakes: 1 };
  const { exprs } = collectWorldProps(block, file, HYDROLOGY_KEYS);
  return {
    rivers: readNonNegFactor(exprs, 'rivers', 4, file),
    lakes: readNonNegFactor(exprs, 'lakes', 1, file),
  };
};

export const parseAtmosphereBlock = (stmt: AshfoxNamedBlock, file: string): WorldAtmosphereSpec => {
  const { exprs, subs } = splitBlockSubBlocks(
    stmt.block,
    ATMOSPHERE_KEYS,
    ['clouds', 'valley_mist'],
    file,
  );
  const preset = exprs.has('preset')
    ? readAtmospherePreset(exprs.get('preset')!, file)
    : 'clear_day';
  const base = ATMOSPHERE_DEFAULTS[preset];
  const fogDensity = exprs.has('fog_density')
    ? readNum(exprs.get('fog_density')!, file)
    : base.fogDensity;
  if (!Number.isFinite(fogDensity) || fogDensity < 0) {
    return failWorld(file, stmt.span, 'fog_density >= 0', String(fogDensity));
  }
  const clouds = subs.has('clouds') ? parseCloudsBlock(subs.get('clouds')!, file) : undefined;
  const valleyMist = subs.has('valley_mist')
    ? parseValleyMistBlock(subs.get('valley_mist')!, file)
    : undefined;
  return {
    preset,
    sunElevationDeg: exprs.has('sun_elevation')
      ? readAngleDeg(exprs.get('sun_elevation')!, file)
      : base.sunElevationDeg,
    sunAzimuthDeg: exprs.has('sun_azimuth')
      ? readAngleDeg(exprs.get('sun_azimuth')!, file)
      : base.sunAzimuthDeg,
    fogColor: exprs.has('fog_color') ? readColorHex(exprs.get('fog_color')!, file) : base.fogColor,
    fogDensity,
    ...(clouds ? { clouds } : {}),
    ...(valleyMist ? { valleyMist } : {}),
  };
};

const recordTerrainAssign = (
  exprs: Map<string, AshfoxExpr>,
  spans: Map<string, SourceSpan>,
  stmt: Extract<AshfoxBlock['statements'][number], { kind: 'assign' }>,
  file: string,
): void => {
  assertSimpleAssign(stmt, file, failWorld);
  if (exprs.has(stmt.path)) {
    failWorld(file, stmt.span, `unique property "${stmt.path}"`, stmt.path);
  }
  exprs.set(stmt.path, stmt.value);
  spans.set(stmt.path, stmt.span);
};

const splitTerrainSubBlocks = (stmt: AshfoxNamedBlock, file: string) => {
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  let erosionBlock: AshfoxBlock | null = null;
  let hydrologyBlock: AshfoxBlock | null = null;
  for (const child of stmt.block.statements) {
    if (child.kind === 'assign') {
      recordTerrainAssign(exprs, spans, child, file);
    } else if (child.kind === 'named-block' && child.blockKind === 'erosion') {
      if (erosionBlock) failWorld(file, child.span, 'single erosion block', 'duplicate');
      erosionBlock = child.block;
    } else if (child.kind === 'named-block' && child.blockKind === 'hydrology') {
      if (hydrologyBlock) failWorld(file, child.span, 'single hydrology block', 'duplicate');
      hydrologyBlock = child.block;
    } else {
      failWorld(file, child.span, 'terrain property, erosion, or hydrology', child.kind);
    }
  }
  assertClosedProps(
    exprs.keys(),
    TERRAIN_KEYS,
    stmt.block.span,
    (k) => spans.get(k)!,
    file,
    failWorld,
  );
  return { exprs, erosionBlock, hydrologyBlock };
};

const readTerrainChunkQuads = (
  exprs: Map<string, AshfoxExpr>,
  size: number,
  chunkSize: number,
  chunksPerAxis: number,
  stmt: AshfoxNamedBlock,
  file: string,
): number => {
  const rawQuads = Math.max(
    4,
    Math.min(128, chunkSize, Math.floor(Math.min(size, 256) / chunksPerAxis)),
  );
  const defaultQuads = Math.max(4, Math.floor(rawQuads / 4) * 4);
  const chunkQuads = exprs.has('chunk_quads')
    ? Math.round(readPositiveNum(exprs.get('chunk_quads')!, file, 'chunk_quads'))
    : defaultQuads;
  if (chunkQuads < 4 || chunkQuads > 128 || chunkQuads % 4 !== 0) {
    return failWorld(file, stmt.span, 'chunk_quads divisible by 4 in [4, 128]', String(chunkQuads));
  }
  return chunkQuads;
};

export const parseTerrainBlock = (stmt: AshfoxNamedBlock, file: string): ParsedTerrainBlock => {
  const { exprs, erosionBlock, hydrologyBlock } = splitTerrainSubBlocks(stmt, file);
  const size = exprs.has('size') ? readPositiveNum(exprs.get('size')!, file, 'terrain size') : 512;
  assertTerrainSize(size, exprs.get('size')?.span ?? stmt.span, file);
  const chunkSize = exprs.has('chunk_size')
    ? readPositiveNum(exprs.get('chunk_size')!, file, 'chunk_size')
    : Math.min(128, size);
  const chunksPerAxis = size / chunkSize;
  if (!Number.isInteger(chunksPerAxis) || chunksPerAxis < 1 || chunksPerAxis > 32) {
    return failWorld(
      file,
      exprs.get('chunk_size')?.span ?? stmt.span,
      'chunk_size dividing size into 1..32 chunks per axis',
      `${size}/${chunkSize}`,
    );
  }
  const chunkQuads = readTerrainChunkQuads(exprs, size, chunkSize, chunksPerAxis, stmt, file);
  assertTerrainMeshBudget(
    { size, chunkSize, chunksPerAxis, chunkQuads },
    {
      size: exprs.get('size')?.span,
      chunkSize: exprs.get('chunk_size')?.span,
      chunkQuads: exprs.get('chunk_quads')?.span,
      block: stmt.span,
    },
    file,
  );
  const seaLevel = exprs.has('sea_level')
    ? readWorldHeight(exprs.get('sea_level')!, file, 'sea_level')
    : 0;
  const oceanFloor = exprs.has('ocean_floor')
    ? readWorldHeight(exprs.get('ocean_floor')!, file, 'ocean_floor')
    : seaLevel - 24;
  if (oceanFloor >= seaLevel) {
    return failWorld(file, stmt.span, 'ocean_floor < sea_level', `${oceanFloor} >= ${seaLevel}`);
  }
  const edge = exprs.has('edge') ? readTerrainEdge(exprs.get('edge')!, file) : undefined;
  return {
    size,
    chunkSize,
    streaming: exprs.has('streaming') ? readBool(exprs.get('streaming')!, file) : false,
    seaLevel,
    oceanFloor,
    seed: exprs.has('seed') ? Math.round(readNum(exprs.get('seed')!, file)) : 1,
    chunkQuads,
    ...(edge !== undefined ? { edge } : {}),
    erosion: parseErosionBlock(erosionBlock, file),
    hydrology: parseHydrologyBlock(hydrologyBlock, file),
  };
};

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

const collectSettlementParts = (stmt: AshfoxNamedBlock, file: string) => {
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  const places: WorldPlacementSpec[] = [];
  let flattenBlock: AshfoxBlock | null = null;
  for (const child of stmt.block.statements) {
    if (child.kind === 'assign') {
      assertSimpleAssign(child, file, failWorld);
      exprs.set(child.path, child.value);
      spans.set(child.path, child.span);
    } else if (child.kind === 'named-block' && child.blockKind === 'flatten') {
      flattenBlock = child.block;
    } else if (child.kind === 'bare' && child.stmtKind === 'place') {
      places.push(parsePlacementStmt(child, file));
    } else {
      failWorld(file, child.span, 'settlement property, flatten, or place', child.kind);
    }
  }
  assertClosedProps(
    exprs.keys(),
    SETTLEMENT_KEYS,
    stmt.block.span,
    (k) => spans.get(k)!,
    file,
    failWorld,
  );
  return { exprs, places, flattenBlock };
};

export const parseSettlementBlock = (stmt: AshfoxNamedBlock, file: string): WorldSettlementSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'settlement <name>', 'anonymous');
  const { exprs, places, flattenBlock } = collectSettlementParts(stmt, file);
  const at = exprs.has('at')
    ? readVec2(exprs.get('at')!, file)
    : failWorld(file, stmt.span, 'settlement at = (x, z);', 'missing');
  const radius = exprs.has('radius')
    ? readPositiveNum(exprs.get('radius')!, file, 'settlement radius')
    : 48;
  const flatProps = flattenBlock
    ? collectWorldProps(flattenBlock, file, FLATTEN_KEYS).exprs
    : new Map<string, AshfoxExpr>();
  const elevExpr = flatProps.get('elevation') ?? exprs.get('elevation');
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
    places,
  };
};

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
  const scaleExpr = exprs.get('scale');
  const scaleRange: readonly [number, number] = !scaleExpr
    ? [0.85, 1.15]
    : scaleExpr.kind === 'tuple'
      ? readVec2(scaleExpr, file)
      : [readPositiveNum(scaleExpr, file, 'scale'), readPositiveNum(scaleExpr, file, 'scale')];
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
    avoid: exprs.has('avoid')
      ? readAvoidList(exprs.get('avoid')!, file)
      : (['settlements', 'roads', 'water'] as const),
    scaleRange,
    seedOffset: exprs.has('seed') ? Math.round(readNum(exprs.get('seed')!, file)) : index + 1,
    ...(cluster ? { cluster } : {}),
  };
};
