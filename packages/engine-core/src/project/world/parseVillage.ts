import type { AshfoxBareStmt, AshfoxBlock, AshfoxStatement } from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import type { WorldVillageBuildingSpec } from './contract';
import {
  collectWorldProps,
  failWorld,
  readFacingDeg,
  readIdent,
  readOffsetVec3,
  readVec2,
} from './parseSpec';

const BUILDING_KEYS = new Set(['at', 'offset', 'facing']);
const BUILDING_SYNTAX = '<structure> [as <alias>] [{ at | offset; facing; }];';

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

const parseSingleBuilding = (
  stmt: AshfoxStatement,
  usedAliases: Set<string>,
  file: string,
): WorldVillageBuildingSpec => {
  const header = parseBuildingHeader(stmt, file);
  const props = header.block ? collectWorldProps(header.block, file, BUILDING_KEYS).exprs : null;
  if (props?.has('at') && props.has('offset')) {
    failWorld(file, stmt.span, 'at or offset (not both)', 'both at and offset');
  }
  const alias = allocateBuildingAlias(
    header.structure,
    header.explicitAlias,
    usedAliases,
    stmt.span,
    file,
  );
  return {
    structure: header.structure,
    alias,
    ...(props?.has('at') ? { at: readVec2(props.get('at')!, file) } : {}),
    ...(props?.has('offset') ? { offset: readOffsetVec3(props.get('offset')!, file) } : {}),
    ...(props?.has('facing') ? { facingDeg: readFacingDeg(props.get('facing')!, file) } : {}),
    span: stmt.span,
  };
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
