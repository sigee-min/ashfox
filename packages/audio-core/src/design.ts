import {
  DECLARED_DESIGN_UNITS,
  DESIGN_UNIT_TO_SHORT,
  ashfoxNumberRatio,
  coerceDesignExprUnit,
  parseDesignExpr,
  resolveCrossModuleDesigns,
  resolveDesignFields,
  verifyDesignChecks,
  type CrossDesignModuleInput,
  type DesignAstExpr,
  type DesignValue,
  type LineTableSpan,
} from '@ashfox/internal-contracts';
import type { ParamEntry } from './soundUnits';

type OffsetSpan = {
  readonly start: { readonly offset: number; readonly line: number; readonly column: number };
  readonly end: { readonly offset: number; readonly line: number; readonly column: number };
};

export interface SoundDesignCheck {
  readonly name: string;
  readonly expr: DesignAstExpr;
  readonly span: OffsetSpan;
}

export interface PendingSoundDesign {
  readonly designId: string;
  readonly fields: Record<string, ParamEntry>;
  readonly rawDesigns: Record<string, DesignAstExpr>;
  readonly checks: readonly SoundDesignCheck[];
}

interface CrossSoundDesignUnit {
  readonly imports: readonly { readonly path: string; readonly alias: string }[];
  readonly designs?: Readonly<Record<string, Readonly<Record<string, ParamEntry>>>>;
  readonly pendingDesigns?: readonly PendingSoundDesign[];
}

const offsetToSpan = (offset: number): OffsetSpan => ({
  start: { offset, line: 1, column: 1 },
  end: { offset, line: 1, column: 1 },
});

const INVALID_EXPR = (offset: number): DesignAstExpr => ({
  kind: 'path',
  segments: ['__invalid__'],
  value: '__invalid__',
  span: offsetToSpan(offset) as LineTableSpan,
});

export const parseSoundDesignFieldExpr = (
  raw: string,
  fieldType: string,
  offset: number,
): DesignAstExpr => {
  const parsed = parseDesignExpr(raw);
  if (!parsed) return INVALID_EXPR(offset);
  const declared = DECLARED_DESIGN_UNITS[fieldType] ?? null;
  return { ...coerceDesignExprUnit(parsed, declared), span: offsetToSpan(offset) };
};

export const parseSoundDesignCheckExpr = (
  name: string,
  offset: number,
  raw: string,
): SoundDesignCheck => ({
  name,
  expr: { ...(parseDesignExpr(raw) ?? INVALID_EXPR(offset)), span: offsetToSpan(offset) },
  span: offsetToSpan(offset),
});

type FailAt = (offset: number, msg: string) => never;

type FailInUnit = (file: string, offset: number, msg: string) => never;

// Sum of operand widths bounds product width. Their product estimates the
// bit operations of long multiplication, even when reduction cancels the result.
const MAX_PRODUCT_BITS = 4096;
const MAX_PRODUCT_WORK = 64 * 1024 * 1024;
const bitLength = (n: bigint) => (n < 0n ? -n : n).toString(2).length;

const createProductBudget = (failAt: FailInUnit) => {
  let remaining = MAX_PRODUCT_WORK;
  return (file: string, offset: number) => (a: bigint, b: bigint) => {
    const left = bitLength(a);
    const right = bitLength(b);
    if (left + right > MAX_PRODUCT_BITS)
      failAt(
        file,
        offset,
        `sound.design-budget: Product exceeds the ${MAX_PRODUCT_BITS}-bit estimate limit.`,
      );
    remaining -= left * right;
    if (remaining < 0)
      failAt(file, offset, 'sound.design-budget: Cumulative multiplication work exceeded.');
    return a * b;
  };
};

const exprToParamEntry = (expr: DesignAstExpr, failAt: FailAt): ParamEntry | null => {
  if (expr.kind === 'boolean') return { value: expr.value };
  if (expr.kind === 'string' || expr.kind === 'color') return { value: expr.value };
  if (expr.kind !== 'number') return null;
  const value = ashfoxNumberRatio(expr);
  if (!Number.isFinite(value))
    failAt(expr.span.start.offset, 'sound.nonfinite: Expected a finite design value.');
  const unit = DESIGN_UNIT_TO_SHORT[expr.unit];
  return unit && unit !== 'ratio' ? { value, unit } : { value };
};

const syncResolvedFields = (
  pending: readonly PendingSoundDesign[],
  resolved: ReadonlyMap<string, ReadonlyMap<string, DesignAstExpr>>,
  out: Record<string, Record<string, ParamEntry>>,
  failAt: FailAt,
): void => {
  for (const design of pending) {
    const map = resolved.get(design.designId);
    if (map) {
      for (const [field, expr] of map) {
        if (field in design.fields) continue;
        const entry = exprToParamEntry(expr, failAt);
        if (entry) design.fields[field] = entry;
      }
    }
    out[design.designId] = design.fields;
  }
};

/** Evaluates intra-module sound `design` expressions and `check` invariants using exact BigInt math. */
export const resolvePendingSoundDesigns = (
  pending: readonly PendingSoundDesign[],
  designsOut: Record<string, Record<string, ParamEntry>>,
  failAt: FailAt,
  hasExternalImports = false,
): void => {
  if (pending.length === 0) return;
  const designMap = new Map<string, ReadonlyMap<string, DesignAstExpr>>();
  const checksByDesign: Array<{
    readonly designName: string;
    readonly checks: readonly SoundDesignCheck[];
  }> = [];
  for (const design of pending) {
    designMap.set(design.designId, new Map(Object.entries(design.rawDesigns)));
    if (design.checks.length > 0) {
      checksByDesign.push({ designName: design.designId, checks: design.checks });
    }
  }
  const cache = new Map<string, DesignValue | null>();
  const active = new Set<string>();
  const ctx = {
    productAt: createProductBudget((_, offset, msg) => failAt(offset, msg)),
    deferUnresolvedChecks: hasExternalImports,
  };
  verifyDesignChecks(
    designMap,
    checksByDesign,
    cache,
    active,
    (designName, checkName, span) =>
      failAt(
        span.start.offset,
        `asset.design-check: Design check "${designName}.${checkName}" failed.`,
      ),
    ctx,
  );
  resolveDesignFields(designMap, cache, active, ctx);
  syncResolvedFields(pending, designMap, designsOut, failAt);
};

export const literalEntryToDesignAst = (
  entry: ParamEntry,
  fieldType = '',
  offset = 0,
): DesignAstExpr => {
  const span = offsetToSpan(offset);
  if (typeof entry.value === 'boolean') {
    return { kind: 'boolean', value: entry.value, span };
  }
  if (typeof entry.value === 'number') {
    const parsed = parseDesignExpr(`${entry.value}${entry.unit ?? ''}`);
    if (!parsed) return INVALID_EXPR(offset);
    return coerceDesignExprUnit(parsed, DECLARED_DESIGN_UNITS[fieldType] ?? null);
  }
  const isColor = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/.test(entry.value);
  return { kind: isColor ? 'color' : 'string', value: entry.value, span };
};

const buildCrossInputs = (units: ReadonlyMap<string, CrossSoundDesignUnit>) => {
  const inputs = new Map<string, CrossDesignModuleInput<OffsetSpan>>();
  const outByUnit = new Map<string, Record<string, Record<string, ParamEntry>>>();
  for (const [unitPath, unit] of units) {
    const rawDesigns: Record<string, Record<string, DesignAstExpr>> = {};
    const designChecks: Record<string, readonly SoundDesignCheck[]> = {};
    const outDesigns: Record<string, Record<string, ParamEntry>> = {};
    for (const [designId, fields] of Object.entries(unit.designs ?? {})) {
      rawDesigns[designId] = {};
      outDesigns[designId] = { ...fields };
      for (const [f, entry] of Object.entries(fields))
        rawDesigns[designId]![f] = literalEntryToDesignAst(entry);
    }
    for (const pending of unit.pendingDesigns ?? []) {
      rawDesigns[pending.designId] = {
        ...(rawDesigns[pending.designId] ?? {}),
        ...pending.rawDesigns,
      };
      outDesigns[pending.designId] = { ...(outDesigns[pending.designId] ?? {}), ...pending.fields };
      if (pending.checks.length > 0) designChecks[pending.designId] = pending.checks;
    }
    inputs.set(unitPath, { imports: unit.imports, rawDesigns, designChecks });
    outByUnit.set(unitPath, outDesigns);
  }
  return { inputs, outByUnit };
};

/** Resolves cross-module `alias.Design.field` references across imported sound units. */
export const resolveCrossModuleSoundDesigns = (
  units: ReadonlyMap<string, CrossSoundDesignUnit>,
  relativePath: (owner: string, specifier: string) => string,
  onImportUsed: (owner: string, alias: string) => void,
  failAt: FailInUnit,
): ReadonlyMap<string, Readonly<Record<string, Readonly<Record<string, ParamEntry>>>>> => {
  const { inputs, outByUnit } = buildCrossInputs(units);
  const resolved = resolveCrossModuleDesigns<OffsetSpan>(
    inputs,
    relativePath,
    onImportUsed,
    (filePath, designName, checkName, span) =>
      failAt(
        filePath,
        span.start.offset,
        `asset.design-check: Design check "${designName}.${checkName}" failed.`,
      ),
    createProductBudget(failAt),
  );
  for (const [unitPath, designMap] of resolved) {
    const failInUnit: FailAt = (offset, msg) => failAt(unitPath, offset, msg);
    const outDesigns = outByUnit.get(unitPath)!;
    for (const [designId, fields] of Object.entries(designMap)) {
      const target = outDesigns[designId] ?? (outDesigns[designId] = {});
      for (const [field, expr] of Object.entries(fields)) {
        if (field in target) continue;
        const entry = exprToParamEntry(expr, failInUnit);
        if (entry) target[field] = entry;
      }
    }
  }
  return outByUnit;
};
