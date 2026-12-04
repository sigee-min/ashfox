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

interface BuildingHeader {
  readonly structure: string;
  readonly explicitAlias?: string;
  readonly block: AshfoxBlock | null;
}

const parseBarePlaceBuilding = (stmt: AshfoxBareStmt, file: string): BuildingHeader => {
  const exprs = stmt.items.filter((i) => i.kind === 'expr').map((i) => i.value);
  if (exprs.length === 1) {
    return { structure: readIdent(exprs[0]!, file, 'structure name'), block: stmt.block };
  }
  if (exprs.length === 2) {
    return {
      structure: readIdent(exprs[0]!, file, 'structure name'),
      explicitAlias: readIdent(exprs[1]!, file, 'building alias'),
      block: stmt.block,
    };
  }
  if (exprs.length === 3 && exprs[1]!.kind === 'path' && exprs[1]!.value === 'as') {
    return {
      structure: readIdent(exprs[0]!, file, 'structure name'),
      explicitAlias: readIdent(exprs[2]!, file, 'building alias'),
      block: stmt.block,
    };
  }
  return failWorld(file, stmt.span, '<structure> [as <alias>] { ... }', 'malformed building');
};

const parseBareBuildingHeader = (stmt: AshfoxBareStmt, file: string): BuildingHeader => {
  if (stmt.stmtKind === 'place') return parseBarePlaceBuilding(stmt, file);
  const exprs = stmt.items.filter((i) => i.kind === 'expr').map((i) => i.value);
  if (exprs.length !== stmt.items.length) {
    return failWorld(file, stmt.span, '<structure> [as <alias>] { ... }', 'malformed building');
  }
  if (exprs.length === 0) return { structure: stmt.stmtKind, block: stmt.block };
  if (exprs.length === 1) {
    return {
      structure: stmt.stmtKind,
      explicitAlias: readIdent(exprs[0]!, file, 'building alias'),
      block: stmt.block,
    };
  }
  if (exprs.length === 2 && exprs[0]!.kind === 'path' && exprs[0]!.value === 'as') {
    return {
      structure: stmt.stmtKind,
      explicitAlias: readIdent(exprs[1]!, file, 'building alias'),
      block: stmt.block,
    };
  }
  return failWorld(file, stmt.span, '<structure> [as <alias>] { ... }', 'malformed building');
};

const parseBuildingHeader = (stmt: AshfoxStatement, file: string): BuildingHeader => {
  if (stmt.kind === 'bare') return parseBareBuildingHeader(stmt, file);
  if (stmt.kind === 'named-block') {
    if (stmt.blockKind === 'place') {
      const structure =
        stmt.name ?? failWorld(file, stmt.span, 'place <structure> { ... }', 'anonymous');
      return { structure, block: stmt.block };
    }
    return {
      structure: stmt.blockKind,
      ...(stmt.name ? { explicitAlias: stmt.name } : {}),
      block: stmt.block,
    };
  }
  return failWorld(file, stmt.span, 'building entry', stmt.kind);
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

/** Parses a `buildings { ... }` sub-block inside a declarative village `settlement`. */
export const parseBuildingsBlock = (
  block: AshfoxBlock | null,
  usedAliases: Set<string>,
  file: string,
): readonly WorldVillageBuildingSpec[] => {
  if (!block) return [];
  return block.statements.map((stmt) => parseSingleBuilding(stmt, usedAliases, file));
};
