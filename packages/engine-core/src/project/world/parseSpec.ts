import type { AshfoxBlock, AshfoxExpr, AshfoxUnit } from '../program/syntax/blockAst';
import {
  assertClosedChoice,
  assertClosedProps,
  assertSimpleAssign,
  createDomainFail,
  decodeSignedNumber,
} from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import {
  WORLD_BRIDGE_STYLES,
  WORLD_CAVE_LIGHTINGS,
  WORLD_CAVE_PROFILES,
  WORLD_CHAMBER_PILLARS,
  WORLD_CLIMATES,
  WORLD_DISTRICTS,
  WORLD_LANDFORMS,
  WORLD_ROAD_SURFACES,
  WORLD_ROUTE_KINDS,
  WORLD_SCATTER_AVOIDS,
  WORLD_SCATTER_BIOMES,
  WORLD_SETTLEMENT_PALETTES,
  WORLD_SETTLEMENT_TIERS,
  WORLD_TERRAIN_EDGES,
  WORLD_VILLAGE_CENTERS,
  WORLD_VILLAGE_DRESSINGS,
  WORLD_VILLAGE_PLANS,
  WorldInputError,
  type WorldBridgeStyle,
  type WorldCaveLighting,
  type WorldCaveProfile,
  type WorldChamberPillars,
  type WorldClimate,
  type WorldDistrictRole,
  type WorldDistrictNames,
  type WorldLandform,
  type WorldRoadSurface,
  type WorldRouteKind,
  type WorldScatterAvoid,
  type WorldScatterBiome,
  type WorldSettlementPalette,
  type WorldSettlementTier,
  type WorldTerrainEdge,
  type WorldVillageCenter,
  type WorldVillageDressing,
  type WorldVillagePlan,
  type WorldWaypointRef,
} from './contract';
import { WORLD_HEIGHT_LIMIT, withinWorldHeight } from './limits';

export const failWorld = createDomainFail('world.syntax', 'world', (detail) => {
  throw new WorldInputError(detail);
});

/** Fails a world `import` that is not a relative structure source consumed by `place`. */
export const failWorldImport = createDomainFail('world.import', 'world', (detail) => {
  throw new WorldInputError(detail);
});

/** Fails an authored world coordinate that lies outside the terrain square. */
export const failWorldBounds = createDomainFail('world.bounds', 'world', (detail) => {
  throw new WorldInputError(detail);
});

/** Fails a settlement layout that the resolved structure footprints make impossible. */
export const failWorldLayout = createDomainFail('world.layout', 'world', (detail) => {
  throw new WorldInputError(detail);
});

const LENGTH_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'unit', 'block']);
const ANGLE_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'degree', 'ratio']);
const FACING_DEG: Readonly<Record<string, number>> = {
  north: 180,
  south: 0,
  east: 90,
  west: 270,
};

interface BlockPropMap {
  readonly exprs: Map<string, AshfoxExpr>;
  readonly spans: Map<string, SourceSpan>;
}

export const recordWorldProp = (
  exprs: Map<string, AshfoxExpr>,
  spans: Map<string, SourceSpan>,
  stmt: Extract<AshfoxBlock['statements'][number], { kind: 'assign' }>,
  file: string,
): void => {
  assertSimpleAssign(stmt, file, failWorld, 'key = value;');
  if (exprs.has(stmt.path)) {
    failWorld(file, stmt.span, `unique property "${stmt.path}"`, stmt.path);
  }
  exprs.set(stmt.path, stmt.value);
  spans.set(stmt.path, stmt.span);
};

export const collectWorldProps = (
  block: AshfoxBlock,
  file: string,
  allowed: ReadonlySet<string>,
): BlockPropMap => {
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  for (const stmt of block.statements) {
    if (stmt.kind !== 'assign') {
      return failWorld(file, stmt.span, 'property assignment', stmt.kind);
    }
    recordWorldProp(exprs, spans, stmt, file);
  }
  assertClosedProps(exprs.keys(), allowed, block.span, (k) => spans.get(k)!, file, failWorld);
  return { exprs, spans };
};

export const readNum = (
  expr: AshfoxExpr,
  file: string,
  units: ReadonlySet<AshfoxUnit> = LENGTH_UNITS,
): number => {
  const res = decodeSignedNumber(expr, units);
  if (!res.ok) {
    return failWorld(file, res.span, 'finite numeric literal', res.actual);
  }
  return res.value;
};

export const readPositiveNum = (expr: AshfoxExpr, file: string, label: string): number => {
  const value = readNum(expr, file);
  if (!Number.isFinite(value) || value <= 0) {
    return failWorld(file, expr.span, `positive ${label}`, String(value));
  }
  return value;
};

/** Every authored world height shares one closed range, so no typo-scale value reaches meshing. */
export const readWorldHeight = (expr: AshfoxExpr, file: string, label: string): number => {
  const value = readNum(expr, file);
  if (!withinWorldHeight(value)) {
    return failWorld(
      file,
      expr.span,
      `${label} in [-${WORLD_HEIGHT_LIMIT}, ${WORLD_HEIGHT_LIMIT}]`,
      String(value),
    );
  }
  return value;
};

export const readUnitInterval = (expr: AshfoxExpr, file: string, label: string): number => {
  const value = readNum(expr, file);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    return failWorld(file, expr.span, `${label} in [0, 1]`, String(value));
  }
  return value;
};

export const readBool = (expr: AshfoxExpr, file: string): boolean => {
  if (expr.kind !== 'boolean') {
    return failWorld(file, expr.span, 'boolean (true or false)', expr.kind);
  }
  return expr.value;
};

export const readIdent = (expr: AshfoxExpr, file: string, expected = 'identifier'): string => {
  if (expr.kind === 'path' || expr.kind === 'string') return expr.value;
  return failWorld(file, expr.span, expected, expr.kind);
};

export const readVec2 = (expr: AshfoxExpr, file: string): readonly [number, number] => {
  if (expr.kind !== 'tuple' || expr.elements.length !== 2) {
    return failWorld(file, expr.span, '(x, z) tuple', expr.kind);
  }
  return [readNum(expr.elements[0]!, file), readNum(expr.elements[1]!, file)];
};

export const readOffsetVec3 = (
  expr: AshfoxExpr,
  file: string,
): readonly [number, number, number] => {
  if (expr.kind !== 'tuple') {
    return failWorld(file, expr.span, '(x, z) or (x, y, z) tuple', expr.kind);
  }
  if (expr.elements.length === 2) {
    return [readNum(expr.elements[0]!, file), 0, readNum(expr.elements[1]!, file)];
  }
  if (expr.elements.length === 3) {
    return [
      readNum(expr.elements[0]!, file),
      readNum(expr.elements[1]!, file),
      readNum(expr.elements[2]!, file),
    ];
  }
  return failWorld(file, expr.span, '(x, z) or (x, y, z) tuple', `${expr.elements.length}-tuple`);
};

export const readFacingDeg = (expr: AshfoxExpr, file: string): number => {
  if (expr.kind === 'path' || expr.kind === 'string') {
    const key = assertClosedChoice(
      expr.value,
      ['north', 'south', 'east', 'west'] as const,
      file,
      expr.span,
      'cardinal facing or degree angle',
      failWorld,
    );
    return FACING_DEG[key]!;
  }
  return readNum(expr, file, ANGLE_UNITS);
};

export const readSlopeLimit = (expr: AshfoxExpr, file: string): number => {
  const res = decodeSignedNumber(expr, ANGLE_UNITS);
  if (!res.ok) return failWorld(file, res.span, 'slope ratio or angle (deg/%)', res.actual);
  const raw =
    expr.kind === 'number' && expr.unit === 'degree'
      ? Math.tan((res.value * Math.PI) / 180)
      : res.value;
  if (!Number.isFinite(raw) || raw <= 0 || raw > 2) {
    return failWorld(file, expr.span, 'slope in (0, 2]', String(raw));
  }
  return raw;
};

export const readLandform = (expr: AshfoxExpr, file: string): WorldLandform =>
  assertClosedChoice(
    readIdent(expr, file, 'landform kind'),
    WORLD_LANDFORMS,
    file,
    expr.span,
    'world landform',
    failWorld,
  );

export const readTerrainEdge = (expr: AshfoxExpr, file: string): WorldTerrainEdge =>
  assertClosedChoice(
    readIdent(expr, file, 'terrain edge'),
    WORLD_TERRAIN_EDGES,
    file,
    expr.span,
    'terrain edge',
    failWorld,
  );

export const readClimate = (expr: AshfoxExpr, file: string): WorldClimate =>
  assertClosedChoice(
    readIdent(expr, file, 'climate kind'),
    WORLD_CLIMATES,
    file,
    expr.span,
    'world climate',
    failWorld,
  );

export const readSurface = (expr: AshfoxExpr, file: string): WorldRoadSurface =>
  assertClosedChoice(
    readIdent(expr, file, 'road surface'),
    WORLD_ROAD_SURFACES,
    file,
    expr.span,
    'road surface',
    failWorld,
  );

export const readRouteKind = (expr: AshfoxExpr, file: string): WorldRouteKind =>
  assertClosedChoice(
    readIdent(expr, file, 'route kind'),
    WORLD_ROUTE_KINDS,
    file,
    expr.span,
    'route kind',
    failWorld,
  );

export const readWaypoint = (expr: AshfoxExpr, file: string): WorldWaypointRef => {
  if (expr.kind === 'tuple') return { kind: 'point', at: readVec2(expr, file) };
  if (expr.kind === 'path' || expr.kind === 'string') {
    return { kind: 'anchor', name: expr.value };
  }
  return failWorld(file, expr.span, 'settlement/region name or (x, z)', expr.kind);
};

export const readWaypointList = (expr: AshfoxExpr, file: string): readonly WorldWaypointRef[] => {
  if (expr.kind === 'list') return expr.elements.map((el) => readWaypoint(el, file));
  return [readWaypoint(expr, file)];
};

export const readBiomeList = (expr: AshfoxExpr, file: string): readonly WorldScatterBiome[] => {
  const items = expr.kind === 'list' ? expr.elements : [expr];
  return items.map((el) =>
    assertClosedChoice(
      readIdent(el, file, 'scatter biome'),
      WORLD_SCATTER_BIOMES,
      file,
      el.span,
      `scatter biome (one of ${WORLD_SCATTER_BIOMES.join(', ')})`,
      failWorld,
    ),
  );
};

export const readClimateList = (expr: AshfoxExpr, file: string): readonly WorldClimate[] => {
  if (expr.kind === 'list') return expr.elements.map((el) => readClimate(el, file));
  return [readClimate(expr, file)];
};

export const readAvoidList = (expr: AshfoxExpr, file: string): readonly WorldScatterAvoid[] => {
  const items = expr.kind === 'list' ? expr.elements : [expr];
  return items.map((el) =>
    assertClosedChoice(
      readIdent(el, file, 'avoid target'),
      WORLD_SCATTER_AVOIDS,
      file,
      el.span,
      'scatter avoid target',
      failWorld,
    ),
  );
};

export const readCaveProfile = (expr: AshfoxExpr, file: string): WorldCaveProfile =>
  assertClosedChoice(
    readIdent(expr, file, 'cave profile'),
    WORLD_CAVE_PROFILES,
    file,
    expr.span,
    'cave profile',
    failWorld,
  );

export const readCaveLighting = (expr: AshfoxExpr, file: string): WorldCaveLighting =>
  assertClosedChoice(
    readIdent(expr, file, 'cave lighting'),
    WORLD_CAVE_LIGHTINGS,
    file,
    expr.span,
    'cave lighting',
    failWorld,
  );

export const readChamberPillars = (expr: AshfoxExpr, file: string): WorldChamberPillars =>
  assertClosedChoice(
    readIdent(expr, file, 'chamber pillars'),
    WORLD_CHAMBER_PILLARS,
    file,
    expr.span,
    'chamber pillars',
    failWorld,
  );

export const readPositiveVec3 = (
  expr: AshfoxExpr,
  file: string,
  label: string,
): readonly [number, number, number] => {
  if (expr.kind !== 'tuple' || expr.elements.length !== 3) {
    return failWorld(file, expr.span, `${label} (x, y, z) tuple`, expr.kind);
  }
  return [
    readPositiveNum(expr.elements[0]!, file, `${label}.x`),
    readPositiveNum(expr.elements[1]!, file, `${label}.y`),
    readPositiveNum(expr.elements[2]!, file, `${label}.z`),
  ];
};

export const readBridgeStyle = (expr: AshfoxExpr, file: string): WorldBridgeStyle =>
  assertClosedChoice(
    readIdent(expr, file, 'bridge style'),
    WORLD_BRIDGE_STYLES,
    file,
    expr.span,
    'bridge style',
    failWorld,
  );

export const readVillagePlan = (expr: AshfoxExpr, file: string): WorldVillagePlan =>
  assertClosedChoice(
    readIdent(expr, file, 'village plan'),
    WORLD_VILLAGE_PLANS,
    file,
    expr.span,
    'village plan',
    failWorld,
  );

export const readVillageCenter = (expr: AshfoxExpr, file: string): WorldVillageCenter =>
  assertClosedChoice(
    readIdent(expr, file, 'village center'),
    WORLD_VILLAGE_CENTERS,
    file,
    expr.span,
    'village center',
    failWorld,
  );

export const readVillageDressing = (expr: AshfoxExpr, file: string): WorldVillageDressing =>
  assertClosedChoice(
    readIdent(expr, file, 'village dressing'),
    WORLD_VILLAGE_DRESSINGS,
    file,
    expr.span,
    'village dressing',
    failWorld,
  );

export const readSettlementTier = (expr: AshfoxExpr, file: string): WorldSettlementTier =>
  assertClosedChoice(
    readIdent(expr, file, 'settlement tier'),
    WORLD_SETTLEMENT_TIERS,
    file,
    expr.span,
    'settlement tier',
    failWorld,
  );

export const readSettlementPalette = (expr: AshfoxExpr, file: string): WorldSettlementPalette =>
  assertClosedChoice(
    readIdent(expr, file, 'settlement palette'),
    WORLD_SETTLEMENT_PALETTES,
    file,
    expr.span,
    'settlement palette',
    failWorld,
  );

const districtRoles = new Map<string, WorldDistrictRole>(
  WORLD_DISTRICTS.map(({ name, role }) => [name, role]),
);
const behaviors = WORLD_DISTRICTS.map(({ role }) => role);

const readDistrict = (el: AshfoxExpr, file: string): readonly [string, WorldDistrictRole] => {
  if (el.kind !== 'tuple') {
    const name = readIdent(el, file, 'district role');
    const role = districtRoles.get(name);
    if (!role) return failWorld(file, el.span, 'district role', name);
    return [name, role];
  }
  if (el.elements.length !== 2)
    return failWorld(file, el.span, '(district name, behavior)', el.kind);
  const name = readIdent(el.elements[0]!, file, 'district name');
  if (!name.trim() || districtRoles.has(name))
    return failWorld(file, el.elements[0]!.span, 'new district name', name);
  const behavior = el.elements[1]!;
  return [
    name,
    assertClosedChoice(
      readIdent(behavior, file),
      behaviors,
      file,
      behavior.span,
      'district behavior',
      failWorld,
    ),
  ];
};

export const readDistrictList = (expr: AshfoxExpr, file: string): WorldDistrictNames => {
  const items = expr.kind === 'list' ? expr.elements : [expr];
  if (!items.length) return failWorld(file, expr.span, 'non-empty district list', '[]');
  const names = new Set<string>();
  const roles: Partial<Record<WorldDistrictRole, string>> = {};
  for (const el of items) {
    const [name, role] = readDistrict(el, file);
    if (names.has(name) || roles[role] !== undefined)
      return failWorld(file, el.span, 'unique district name and behavior', name);
    names.add(name);
    roles[role] = name;
  }
  return roles;
};

export const readCoord2Or3 = (
  expr: AshfoxExpr,
  file: string,
  readY = readNum,
): {
  readonly pos: readonly [number, number, number];
  readonly hasY: boolean;
} => {
  if (expr.kind !== 'tuple') {
    return failWorld(file, expr.span, '(x, z) or (x, y, z) tuple', expr.kind);
  }
  if (expr.elements.length === 2) {
    return {
      pos: [readNum(expr.elements[0]!, file), 0, readNum(expr.elements[1]!, file)],
      hasY: false,
    };
  }
  if (expr.elements.length === 3) {
    return {
      pos: [
        readNum(expr.elements[0]!, file),
        readY(expr.elements[1]!, file),
        readNum(expr.elements[2]!, file),
      ],
      hasY: true,
    };
  }
  return failWorld(file, expr.span, '(x, z) or (x, y, z) tuple', `${expr.elements.length}-tuple`);
};
