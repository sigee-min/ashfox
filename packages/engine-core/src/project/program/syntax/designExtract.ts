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
type DeclarationFailure = (span: SourceSpan, expected: string, actual: string) => never;
type DesignCheckFailure = (designName: string, checkName: string, span: SourceSpan) => never;

export interface DesignCheck {
  readonly name: string;
  readonly expr: AshfoxExpr;
  readonly span: SourceSpan;
}

const parseDeclaredFieldUnit = (
  items: readonly Extract<AshfoxStatement, { readonly kind: 'bare' }>['items'][number][],
  eqIndex: number,
  reject: DeclarationFailure | undefined,
  span: SourceSpan,
): AshfoxUnit | null => {
  const colonIndex = items.findIndex((item) => item.kind === 'symbol' && item.value === ':');
  if (reject && (colonIndex !== 0 || eqIndex !== 2))
    reject(span, 'typed design field', 'malformed declaration');
  if (colonIndex < 0 || eqIndex !== colonIndex + 2) return null;
  const typeItem = items[colonIndex + 1];
  if (typeItem?.kind !== 'expr' || typeItem.value.kind !== 'path') {
    reject?.(span, 'design field type', 'missing type');
    return null;
  }
  return DECLARED_DESIGN_UNITS[typeItem.value.value] ?? null;
};

export const extractDesignCheck = (stmt: AshfoxStatement): DesignCheck | null => {
  if (stmt.kind !== 'bare' || stmt.stmtKind !== 'check' || stmt.block || stmt.items.length !== 3)
    return null;
  const [name, equals, value] = stmt.items;
  if (
    name?.kind !== 'expr' ||
    name.value.kind !== 'path' ||
    name.value.segments.length !== 1 ||
    equals?.kind !== 'symbol' ||
    equals.value !== '=' ||
    value?.kind !== 'expr'
  )
    return null;
  return { name: name.value.value, expr: value.value, span: stmt.span };
};

const collectStatement = (
  stmt: AshfoxStatement,
  reject: DeclarationFailure | undefined,
): readonly [string, AshfoxExpr] | DesignCheck | null => {
  if (stmt.kind === 'assign') {
    if (stmt.segments.length !== 1 || stmt.easing !== null)
      reject?.(stmt.span, 'simple design field', stmt.path);
    return [stmt.path, stmt.value];
  }
  if (stmt.kind !== 'bare') return null;
  if (stmt.stmtKind === 'check') {
    const check = extractDesignCheck(stmt);
    if (!check) reject?.(stmt.span, 'named design check', stmt.stmtKind);
    return check;
  }
  const { items, stmtKind, span } = stmt;
  const eq = items.findIndex((item) => item.kind === 'symbol' && item.value === '=');
  const value = items[eq + 1];
  if (eq < 0 || value?.kind !== 'expr') return null;
  if (stmt.block || items.length !== eq + 2)
    reject?.(span, 'design field or named check', stmtKind);
  const unit = parseDeclaredFieldUnit(items, eq, reject, span);
  return [stmtKind, coerceDesignExprUnit(value.value, unit)];
};

const collectDesignBlock = (
  block: AshfoxNamedBlock,
  reject: DeclarationFailure | undefined,
): {
  readonly fields: ReadonlyMap<string, AshfoxExpr>;
  readonly checks: readonly DesignCheck[];
} => {
  const fields = new Map<string, AshfoxExpr>();
  const checks: DesignCheck[] = [];
  for (const inner of block.block.statements) {
    const entry = collectStatement(inner, reject);
    if (!entry) {
      reject?.(inner.span, 'design field or named check', inner.kind);
      continue;
    }
    if ('expr' in entry) {
      checks.push(entry);
      continue;
    }
    const [name, value] = entry;
    if (reject && fields.has(name))
      reject(inner.span, `unique field ${block.name}.${name}`, 'duplicate');
    fields.set(name, value);
  }
  return { fields: freeze(fields), checks };
};

export const hasDesignChecks = (declaration: AshfoxNamedBlock) =>
  declaration.block.statements.some((item) => item.kind === 'bare' && item.stmtKind === 'check');

const registerTypedDesign = (
  declaration: AshfoxNamedBlock,
  name: string,
  typedDesigns: Map<string, TypedDesign>,
): boolean => {
  if (!declaration.typedDesign) return false;
  typedDesigns.set(name, declaration.typedDesign);
  return !hasDesignChecks(declaration);
};

/** Extracts exported `design` AST fields and `check` constraints from an `ashfox 1` module AST. */
export const extractExportedDesignData = (
  statements: readonly AshfoxStatement[],
  onFailure?: DesignCheckFailure,
  reject?: DeclarationFailure,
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
    if (stmt.kind !== 'export' || stmt.declaration.blockKind !== 'design') continue;
    const { name } = stmt.declaration;
    if (!name) {
      reject?.(stmt.span, 'named design', 'missing name');
      continue;
    }
    if (reject && (out.has(name) || typedDesigns.has(name)))
      reject(stmt.span, `unique exported design ${name}`, 'duplicate');
    if (registerTypedDesign(stmt.declaration, name, typedDesigns)) continue;
    const { fields, checks } = collectDesignBlock(stmt.declaration, reject);
    out.set(name, fields as ReadonlyMap<string, DesignAstExpr>);
    if (checks.length > 0) {
      checksByDesign.push({
        designName: name,
        checks: checks as readonly {
          readonly name: string;
          readonly expr: DesignAstExpr;
          readonly span: SourceSpan;
        }[],
      });
      checksRecord[name] = checks;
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
