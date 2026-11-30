import { freeze } from '../../../immutable';
import type { AshfoxExpr, AshfoxStatement } from './blockAst';

export type ExportedDesignMap = ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>;

const extractDesignField = (stmt: AshfoxStatement): readonly [string, AshfoxExpr] | null => {
  if (stmt.kind === 'assign') return [stmt.path, stmt.value];
  if (stmt.kind !== 'bare') return null;
  const eqIndex = stmt.items.findIndex((item) => item.kind === 'symbol' && item.value === '=');
  if (eqIndex < 0) return null;
  const valItem = stmt.items[eqIndex + 1];
  return valItem?.kind === 'expr' ? [stmt.stmtKind, valItem.value] : null;
};

/** Extracts exported `design` blocks from an `ashfox 1` module AST. */
export const extractExportedDesigns = (
  statements: readonly AshfoxStatement[],
): ExportedDesignMap => {
  const out = new Map<string, ReadonlyMap<string, AshfoxExpr>>();
  for (const stmt of statements) {
    if (
      stmt.kind !== 'export' ||
      stmt.declaration.blockKind !== 'design' ||
      !stmt.declaration.name
    ) {
      continue;
    }
    const fields = new Map<string, AshfoxExpr>();
    for (const inner of stmt.declaration.block.statements) {
      const entry = extractDesignField(inner);
      if (entry) fields.set(entry[0], entry[1]);
    }
    out.set(stmt.declaration.name, freeze(fields));
  }
  return freeze(out);
};
