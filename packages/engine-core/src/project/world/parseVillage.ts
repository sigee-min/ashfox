import type {
  AshfoxBareStmt,
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import type { WorldTowerStackSpec, WorldVillageBuildingSpec } from './contract';
import { WORLD_HEIGHT_LIMIT } from './limits';
import {
  collectWorldProps,
  failWorld,
  readFacingDeg,
  readIdent,
  readNum,
  readOffsetVec3,
  readVec2,
} from './parseSpec';

const PLACEMENT_KEYS = ['at', 'offset', 'facing'] as const;
const BUILDING_KEYS = new Set<string>(PLACEMENT_KEYS);
const TOWER_MODULE_KEYS = ['podium', 'shaft', 'crown'] as const;
const TOWER_KEYS = new Set<string>([...TOWER_MODULE_KEYS, 'floors', ...PLACEMENT_KEYS]);
const PLAIN_UNITS = new Set(['plain'] as const);
const BUILDING_SYNTAX = '<structure> [as <alias>] [{ at | offset; facing; }];';
const TOWER_SYNTAX =
  'tower <id> { podium = <structure>; shaft = <structure>; floors = <int>; crown = <structure>; }';

interface BuildingHeader {
  readonly structure: string;
  readonly explicitAlias?: string;
  readonly block: AshfoxBlock | null;
}

const parseBareBuildingHeader = (stmt: AshfoxBareStmt, file: string): BuildingHeader => {
  if (stmt.stmtKind === 'place') return failWorld(file, stmt.span, BUILDING_SYNTAX, 'place');
  const exprs = stmt.items.filter((i) => i.kind === 'expr').map((i) => i.value);
  if (exprs.length !== stmt.items.length) {
    return failWorld(file, stmt.span, BUILDING_SYNTAX, 'malformed building');
  }
  if (exprs.length === 0) return { structure: stmt.stmtKind, block: stmt.block };
  if (exprs.length === 2 && exprs[0]!.kind === 'path' && exprs[0]!.value === 'as') {
    return {
      structure: stmt.stmtKind,
      explicitAlias: readIdent(exprs[1]!, file, 'building alias'),
      block: stmt.block,
    };
  }
  return failWorld(file, stmt.span, BUILDING_SYNTAX, 'malformed building');
};

const parseBuildingHeader = (stmt: AshfoxStatement, file: string): BuildingHeader => {
  if (stmt.kind === 'bare') return parseBareBuildingHeader(stmt, file);
  if (
    stmt.kind === 'named-block' &&
    stmt.blockKind !== 'place' &&
    stmt.name === null &&
    stmt.typeRef === null &&
    stmt.implementsRef === null &&
    stmt.forRef === null
  ) {
    return { structure: stmt.blockKind, block: stmt.block };
  }
  return failWorld(file, stmt.span, BUILDING_SYNTAX, stmt.kind);
};

const allocateBuildingAlias = (
  structure: string,
  explicitAlias: string | undefined,
  usedAliases: Set<string>,
  span: SourceSpan,
  file: string,
): string => {
  if (explicitAlias !== undefined) {
    if (usedAliases.has(explicitAlias)) {
      return failWorld(file, span, 'unique building alias', explicitAlias);
    }
    usedAliases.add(explicitAlias);
    return explicitAlias;
  }
  if (!usedAliases.has(structure)) {
    usedAliases.add(structure);
    return structure;
  }
  let suffix = 2;
  while (usedAliases.has(`${structure}_${suffix}`)) suffix += 1;
  const generated = `${structure}_${suffix}`;
  usedAliases.add(generated);
  return generated;
};

type PlacementProps = Pick<WorldVillageBuildingSpec, 'at' | 'offset' | 'facingDeg'>;

const readPlacementProps = (
  props: ReadonlyMap<string, AshfoxExpr> | null,
  span: SourceSpan,
  file: string,
): PlacementProps => {
  if (props?.has('at') && props.has('offset')) {
    failWorld(file, span, 'at or offset (not both)', 'both at and offset');
  }
  return {
    ...(props?.has('at') ? { at: readVec2(props.get('at')!, file) } : {}),
    ...(props?.has('offset') ? { offset: readOffsetVec3(props.get('offset')!, file) } : {}),
    ...(props?.has('facing') ? { facingDeg: readFacingDeg(props.get('facing')!, file) } : {}),
  };
};

const isTowerStmt = (stmt: AshfoxStatement): stmt is AshfoxNamedBlock =>
  stmt.kind === 'named-block' && stmt.blockKind === 'tower' && stmt.name !== null;

const readTowerFloors = (expr: AshfoxExpr, file: string): number => {
  const floors = readNum(expr, file, PLAIN_UNITS);
  if (!Number.isInteger(floors) || floors < 1 || floors > WORLD_HEIGHT_LIMIT) {
    return failWorld(file, expr.span, `integer floors in 1..${WORLD_HEIGHT_LIMIT}`, `${floors}`);
  }
  return floors;
};

/** `tower <id> { ... }`: the podium is the placed building; shaft repeats and crown stack on it. */
const parseTowerBuilding = (
  stmt: AshfoxNamedBlock,
  usedAliases: Set<string>,
  file: string,
): WorldVillageBuildingSpec => {
  const props = collectWorldProps(stmt.block, file, TOWER_KEYS).exprs;
  const [podium, shaft, crown] = TOWER_MODULE_KEYS.map((key) => {
    const expr = props.get(key) ?? failWorld(file, stmt.span, TOWER_SYNTAX, `missing ${key}`);
    return readIdent(expr, file, `${key} structure`);
  });
  const floorsExpr = props.get('floors') ?? failWorld(file, stmt.span, TOWER_SYNTAX, 'no floors');
  const tower: WorldTowerStackSpec = {
    shaft: shaft!,
    floors: readTowerFloors(floorsExpr, file),
    crown: crown!,
    span: stmt.span,
  };
  return {
    structure: podium!,
    alias: allocateBuildingAlias(podium!, stmt.name!, usedAliases, stmt.span, file),
    tower,
    ...readPlacementProps(props, stmt.span, file),
    span: stmt.span,
  };
};

const parseSingleBuilding = (
  stmt: AshfoxStatement,
  usedAliases: Set<string>,
  file: string,
): WorldVillageBuildingSpec => {
  if (isTowerStmt(stmt)) return parseTowerBuilding(stmt, usedAliases, file);
  const header = parseBuildingHeader(stmt, file);
  const props = header.block ? collectWorldProps(header.block, file, BUILDING_KEYS).exprs : null;
  const placement = readPlacementProps(props, stmt.span, file);
  const alias = allocateBuildingAlias(
    header.structure,
    header.explicitAlias,
    usedAliases,
    stmt.span,
    file,
  );
  return { structure: header.structure, alias, ...placement, span: stmt.span };
};

/** Parses a `buildings { ... }` sub-block inside a `settlement`. */
export const parseBuildingsBlock = (
  block: AshfoxBlock | null,
  file: string,
): readonly WorldVillageBuildingSpec[] => {
  if (!block) return [];
  const usedAliases = new Set<string>();
  return block.statements.map((stmt) => parseSingleBuilding(stmt, usedAliases, file));
};
