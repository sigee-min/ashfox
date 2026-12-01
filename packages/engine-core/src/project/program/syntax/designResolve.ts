import type { SourceSpan } from '../../source/contract';
import type { AshfoxExpr } from './blockAst';
import {
  evalDesignExpr,
  resolveFieldsInDesigns,
  verifyChecks,
  type DesignCheck,
  type DesignEvalContext,
  type EvalValue,
} from './designExtract';

export interface CrossDesignUnitInput {
  readonly imports: readonly { readonly path: string; readonly alias: string }[];
  readonly rawDesigns?: Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>;
  readonly designChecks?: Readonly<Record<string, readonly DesignCheck[]>>;
}

type DesignFieldMap = Map<string, ReadonlyMap<string, AshfoxExpr>>;

const toDesignFieldMap = (
  record?: Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>,
): DesignFieldMap => {
  const out: DesignFieldMap = new Map();
  for (const [designName, fields] of Object.entries(record ?? {})) {
    out.set(designName, new Map(Object.entries(fields)));
  }
  return out;
};

interface ResolveContextArgs {
  readonly units: ReadonlyMap<string, CrossDesignUnitInput>;
  readonly designsByUnit: ReadonlyMap<string, DesignFieldMap>;
  readonly resolveImport: (ownerPath: string, specifier: string) => string;
  readonly cache: Map<string, EvalValue | null>;
  readonly active: Set<string>;
  readonly onImportUsed?: (ownerPath: string, alias: string) => void;
}

const makeEvalContext = (ownerPath: string, args: ResolveContextArgs): DesignEvalContext => ({
  unitKey: ownerPath,
  external: (rawPath: string): EvalValue | null => {
    const parts = rawPath.split('.');
    if (parts.length !== 3) return null;
    const [alias, designName, fieldName] = parts as [string, string, string];
    const imp = args.units.get(ownerPath)?.imports.find((i) => i.alias === alias);
    if (!imp) return null;
    args.onImportUsed?.(ownerPath, alias);
    const targetPath = args.resolveImport(ownerPath, imp.path);
    const targetDesigns = args.designsByUnit.get(targetPath);
    const targetExpr = targetDesigns?.get(designName)?.get(fieldName);
    if (!targetDesigns || !targetExpr) return null;
    const key = `${targetPath}\u0000${designName}.${fieldName}`;
    if (args.cache.has(key)) return args.cache.get(key) ?? null;
    if (args.active.has(key)) return null;
    args.active.add(key);
    const val = evalDesignExpr(
      targetExpr,
      designName,
      targetDesigns,
      args.cache,
      args.active,
      makeEvalContext(targetPath, args),
    );
    args.active.delete(key);
    args.cache.set(key, val);
    return val;
  },
});

const toResolvedRecord = (
  map: DesignFieldMap,
): Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>> => {
  const out: Record<string, Readonly<Record<string, AshfoxExpr>>> = {};
  for (const [designName, fields] of map) out[designName] = Object.fromEntries(fields.entries());
  return out;
};

/** Evaluates cross-module `alias.Design.field` references, validates deferred `check`s, and marks import usage. */
export const resolveCrossModuleDesignGraph = (
  units: ReadonlyMap<string, CrossDesignUnitInput>,
  resolveImport: (ownerPath: string, specifier: string) => string,
  onImportUsed?: (ownerPath: string, alias: string) => void,
  onCheckFailure?: (
    filePath: string,
    designName: string,
    checkName: string,
    span: SourceSpan,
  ) => never,
): ReadonlyMap<string, Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>> => {
  const designsByUnit = new Map<string, DesignFieldMap>();
  for (const [unitPath, unit] of units) {
    designsByUnit.set(unitPath, toDesignFieldMap(unit.rawDesigns));
  }
  const cache = new Map<string, EvalValue | null>();
  const active = new Set<string>();
  const args: ResolveContextArgs = {
    units,
    designsByUnit,
    resolveImport,
    cache,
    active,
    onImportUsed,
  };
  for (const [unitPath, unit] of units) {
    const unitDesigns = designsByUnit.get(unitPath)!;
    const checksByDesign = Object.entries(unit.designChecks ?? {}).map(([designName, checks]) => ({
      designName,
      checks,
    }));
    const ctx = makeEvalContext(unitPath, args);
    if (checksByDesign.length > 0) {
      verifyChecks(
        unitDesigns,
        checksByDesign,
        cache,
        active,
        onCheckFailure ? (d, c, s) => onCheckFailure(unitPath, d, c, s) : undefined,
        ctx,
      );
    }
    resolveFieldsInDesigns(unitDesigns, cache, active, ctx);
  }
  const out = new Map<string, Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>>();
  for (const [unitPath, unitDesigns] of designsByUnit)
    out.set(unitPath, toResolvedRecord(unitDesigns));
  return out;
};
