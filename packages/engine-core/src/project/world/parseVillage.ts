import { readQuery } from '../program/syntax/domainFields';
import { worldFields, towerModules } from '../../../../library/sdk/language/world';
import type {
  AshfoxBareStmt,
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import {
  WORLD_FOUNDATION_RULES,
  type WorldPlacementControls,
  type WorldTowerStackSpec,
  type WorldVillageBuildingSpec,
} from './contract';
import { WORLD_HEIGHT_LIMIT } from './limits';
import {
  readWorldBlock,
  readCoord2Or3,
  readEnum,
  readFacingDeg,
  readIdent,
  readNonNeg,
  readNum,
  readVec2,
} from './parseSpec';
import { failWorld } from './failure';

const PLAIN_UNITS = new Set(['plain'] as const);
const BUILDING_SYNTAX = 'use <alias> : <structure> { at | offset; facing; }';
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
  if (exprs.length === 0) return { structure: stmt.stmtKind, block: null };
  if (exprs.length === 2 && exprs[0]!.kind === 'path' && exprs[0]!.value === 'as') {
    return {
      structure: stmt.stmtKind,
      explicitAlias: readIdent(exprs[1]!, file, 'building alias'),
      block: null,
    };
  }
  return failWorld(file, stmt.span, BUILDING_SYNTAX, 'malformed building');
};

const parseBuildingHeader = (stmt: AshfoxStatement, file: string): BuildingHeader => {
  if (stmt.kind === 'bare') return parseBareBuildingHeader(stmt, file);
  if (stmt.kind === 'named-block' && stmt.blockKind === 'use' && stmt.name && stmt.typeRef)
    return { structure: stmt.typeRef, explicitAlias: stmt.name, block: stmt.block };
  if (
    stmt.kind === 'named-block' &&
    stmt.blockKind !== 'place' &&
    stmt.name === null &&
    stmt.typeRef === null
  ) {
    return { structure: stmt.blockKind, block: stmt.block };
  }
  return failWorld(file, stmt.span, BUILDING_SYNTAX, stmt.kind);
};

/** Single deterministic settlement-local allocator for authored, infill, and vacant-lot IDs. */
export interface SettlementAliasAllocator {
  /** Reserves an explicit alias, returning false when already owned in this settlement. */
  reserve(alias: string): boolean;
  /** Allocates `base` or `base_2`, `base_3`, ... without colliding with reserved aliases. */
  allocateNamed(base: string): string;
  /** Allocates `prefix_1`, `prefix_2`, ... without colliding with reserved aliases. */
  allocateIndexed(prefix: string): string;
}

/** Creates one settlement-local alias allocator seeded with any already-owned IDs. */
export const createSettlementAliasAllocator = (
  seed: Iterable<string> = [],
): SettlementAliasAllocator => {
  const used = new Set<string>(seed);
  const namedNext = new Map<string, number>();
  const indexedNext = new Map<string, number>();
  return {
    reserve: (alias) => {
      if (used.has(alias)) return false;
      used.add(alias);
      return true;
    },
    allocateNamed: (base) => {
      if (!used.has(base)) {
        used.add(base);
        return base;
      }
      let suffix = namedNext.get(base) ?? 2;
      while (used.has(`${base}_${suffix}`)) suffix += 1;
      const generated = `${base}_${suffix}`;
      used.add(generated);
      namedNext.set(base, suffix + 1);
      return generated;
    },
    allocateIndexed: (prefix) => {
      let index = indexedNext.get(prefix) ?? 1;
      while (used.has(`${prefix}_${index}`)) index += 1;
      const generated = `${prefix}_${index}`;
      used.add(generated);
      indexedNext.set(prefix, index + 1);
      return generated;
    },
  };
};

const allocateBuildingAlias = (
  structure: string,
  explicitAlias: string | undefined,
  aliases: SettlementAliasAllocator,
  span: SourceSpan,
  file: string,
): string => {
  if (explicitAlias !== undefined) {
    if (!aliases.reserve(explicitAlias)) {
      return failWorld(file, span, 'unique building alias', explicitAlias);
    }
    return explicitAlias;
  }
  return aliases.allocateNamed(structure);
};

type PlacementProps = Pick<WorldVillageBuildingSpec, 'at' | 'offset' | 'facingDeg'> &
  WorldPlacementControls;

const readPlacementProps = (
  props: ReadonlyMap<string, AshfoxExpr> | null,
  span: SourceSpan,
  file: string,
): PlacementProps => {
  if (props?.has('at') && props.has('offset')) {
    failWorld(file, span, 'at or offset (not both)', 'both at and offset');
  }
  const foundationRule = props?.get('foundation_rule')
    ? readEnum(props.get('foundation_rule')!, WORLD_FOUNDATION_RULES, file, 'foundation_rule')
    : undefined;
  const entryAnchor = props?.get('entry_anchor')
    ? readCoord2Or3(props.get('entry_anchor')!, file).pos
    : undefined;
  const clearance = props?.get('clearance')
    ? readNonNeg(props.get('clearance')!, file, 'clearance')
    : undefined;
  return {
    ...(props?.has('at') ? { at: readVec2(props.get('at')!, file) } : {}),
    ...(props?.has('offset') ? { offset: readCoord2Or3(props.get('offset')!, file).pos } : {}),
    ...(props?.has('facing') ? { facingDeg: readFacingDeg(props.get('facing')!, file) } : {}),
    ...(foundationRule !== undefined ? { foundationRule } : {}),
    ...(entryAnchor !== undefined ? { entryAnchor } : {}),
    ...(clearance !== undefined ? { clearance } : {}),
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
  aliases: SettlementAliasAllocator,
  file: string,
): WorldVillageBuildingSpec => {
  const f = readWorldBlock(stmt.block, file, worldFields.tower, undefined, stmt.span);
  const [podium, shaft, crown] = towerModules.map((key) => {
    const expr = f.exprs.get(key) ?? failWorld(file, stmt.span, TOWER_SYNTAX, `missing ${key}`);
    return readIdent(expr, file, `${key} structure`);
  });
  const floorsExpr = f.exprs.get('floors') ?? failWorld(file, stmt.span, TOWER_SYNTAX, 'no floors');
  const tower: WorldTowerStackSpec = {
    shaft: shaft!,
    floors: readTowerFloors(floorsExpr, file),
    crown: crown!,
    span: stmt.span,
  };
  return {
    structure: podium!,
    alias: allocateBuildingAlias(podium!, stmt.name!, aliases, stmt.span, file),
    tower,
    ...readPlacementProps(f.exprs, stmt.span, file),
    span: stmt.span,
  };
};

const buildingSelection = (props: ReadonlyMap<string, AshfoxExpr> | null, file: string) => {
  const query = props?.get('query');
  const choices = props?.get('alternatives');
  if (!query && !choices) return {};
  if (!query) return failWorld(file, choices!.span, 'query for building alternatives', 'absent');
  if (choices && (choices.kind !== 'list' || choices.elements.length > 127))
    return failWorld(file, choices.span, 'up to 127 alternative structures', choices.kind);
  return {
    selection: {
      query: readQuery(query, file, failWorld),
      alternatives:
        choices?.elements.map((item) => readIdent(item, file, 'alternative structure')) ?? [],
    },
  };
};

const parseSingleBuilding = (
  stmt: AshfoxStatement,
  aliases: SettlementAliasAllocator,
  file: string,
): WorldVillageBuildingSpec => {
  if (isTowerStmt(stmt)) return parseTowerBuilding(stmt, aliases, file);
  const header = parseBuildingHeader(stmt, file);
  const props = header.block
    ? readWorldBlock(header.block, file, worldFields.building).exprs
    : null;
  const placement = readPlacementProps(props, stmt.span, file);
  const alias = allocateBuildingAlias(
    header.structure,
    header.explicitAlias,
    aliases,
    stmt.span,
    file,
  );
  return {
    structure: header.structure,
    alias,
    ...buildingSelection(props, file),
    ...placement,
    span: stmt.span,
  };
};

/** Parses a `buildings { ... }` sub-block inside a `settlement`. */
export const parseBuildingsBlock = (
  block: AshfoxBlock | null,
  file: string,
): readonly WorldVillageBuildingSpec[] => {
  if (!block) return [];
  const aliases = createSettlementAliasAllocator();
  return block.statements.map((stmt) => parseSingleBuilding(stmt, aliases, file));
};
