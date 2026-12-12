import type { TypedDesign } from './schemas';
import {
  DECLARED_DESIGN_UNITS,
  coerceDesignExprUnit,
  resolveDesignFields,
  verifyDesignChecks,
  type DesignAstExpr,
  type DesignEvalContext,
  type DesignValue,
} from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { SourceSpan } from '../../source/contract';
import type { AshfoxExpr, AshfoxNamedBlock, AshfoxStatement, AshfoxUnit } from './blockAst';

type ExportedDesignMap = ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>;
type DesignCheckFailure = (designName: string, checkName: string, span: SourceSpan) => never;

export interface DesignCheck {
  readonly name: string;
  readonly expr: AshfoxExpr;
  readonly span: SourceSpan;
}

const parseDeclaredFieldUnit = (
  items: readonly Extract<AshfoxStatement, { readonly kind: 'bare' }>['items'][number][],
  eqIndex: number,
): AshfoxUnit | null => {
  const colonIndex = items.findIndex((item) => item.kind === 'symbol' && item.value === ':');
  if (colonIndex < 0 || eqIndex !== colonIndex + 2) return null;
  const typeItem = items[colonIndex + 1];
  if (typeItem?.kind !== 'expr' || typeItem.value.kind !== 'path') return null;
  return DECLARED_DESIGN_UNITS[typeItem.value.value] ?? null;
};

const extractDesignField = (stmt: AshfoxStatement): readonly [string, AshfoxExpr] | null => {
  if (stmt.kind === 'assign') return [stmt.path, stmt.value];
  if (stmt.kind !== 'bare' || stmt.stmtKind === 'check') return null;
  const eqIndex = stmt.items.findIndex((item) => item.kind === 'symbol' && item.value === '=');
  if (eqIndex < 0) return null;
  const valItem = stmt.items[eqIndex + 1];
  if (valItem?.kind !== 'expr') return null;
  const unit = parseDeclaredFieldUnit(stmt.items, eqIndex);
  return [stmt.stmtKind, coerceDesignExprUnit(valItem.value, unit)];
};

const extractDesignCheck = (stmt: AshfoxStatement): DesignCheck | null => {
  if (stmt.kind !== 'bare' || stmt.stmtKind !== 'check') return null;
  const eqIndex = stmt.items.findIndex((item) => item.kind === 'symbol' && item.value === '=');
  if (eqIndex < 0) return null;
  const valItem = stmt.items[eqIndex + 1];
  if (valItem?.kind !== 'expr') return null;
  const nameItem = stmt.items[0];
  const name =
    nameItem?.kind === 'expr' && nameItem.value.kind === 'path' ? nameItem.value.value : 'check';
  return { name, expr: valItem.value, span: stmt.span };
};

const collectDesignBlock = (
  block: AshfoxNamedBlock,
): {
  readonly fields: ReadonlyMap<string, AshfoxExpr>;
  readonly checks: readonly DesignCheck[];
} => {
  const fields = new Map<string, AshfoxExpr>();
  const checks: DesignCheck[] = [];
  for (const inner of block.block.statements) {
    const check = extractDesignCheck(inner);
    if (check) checks.push(check);
    else {
      const entry = extractDesignField(inner);
      if (entry) fields.set(entry[0], entry[1]);
    }
  }
  return { fields: freeze(fields), checks };
};

const hasDesignChecks = (declaration: AshfoxNamedBlock) =>
  declaration.block.statements.some((item) => item.kind === 'bare' && item.stmtKind === 'check');

/** Extracts exported `design` AST fields and `check` constraints from an `ashfox 1` module AST. */
export const extractExportedDesignData = (
  statements: readonly AshfoxStatement[],
  onFailure?: DesignCheckFailure,
  context?: DesignEvalContext,
): {
  readonly designs: ExportedDesignMap;
  readonly typedDesigns: ReadonlyMap<string, TypedDesign>;
  readonly checks: Readonly<Record<string, readonly DesignCheck[]>>;
} => {
  const typedDesigns = new Map<string, TypedDesign>();
  const out = new Map<string, ReadonlyMap<string, DesignAstExpr>>();
  const checksByDesign: Array<{
    readonly designName: string;
    readonly checks: readonly {
      readonly name: string;
      readonly expr: DesignAstExpr;
      readonly span: SourceSpan;
    }[];
  }> = [];
  const checksRecord: Record<string, readonly DesignCheck[]> = {};
  for (const stmt of statements) {
    if (
      stmt.kind !== 'export' ||
      stmt.declaration.blockKind !== 'design' ||
      !stmt.declaration.name
    ) {
      continue;
    }
    if (stmt.declaration.typedDesign) {
      typedDesigns.set(stmt.declaration.name, stmt.declaration.typedDesign);
      if (!hasDesignChecks(stmt.declaration)) continue;
    }
    const { fields, checks } = collectDesignBlock(stmt.declaration);
    out.set(stmt.declaration.name, fields as ReadonlyMap<string, DesignAstExpr>);
    if (checks.length > 0) {
      checksByDesign.push({
        designName: stmt.declaration.name,
        checks: checks as readonly {
          readonly name: string;
          readonly expr: DesignAstExpr;
          readonly span: SourceSpan;
        }[],
      });
      checksRecord[stmt.declaration.name] = checks;
    }
  }
  const cache = new Map<string, DesignValue | null>();
  const active = new Set<string>();
  verifyDesignChecks(out, checksByDesign, cache, active, onFailure, context);
  resolveDesignFields(out, cache, active);
  return {
    typedDesigns: freeze(typedDesigns),
    designs: freeze(out) as ExportedDesignMap,
    checks: checksRecord,
  };
};
