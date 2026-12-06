import { resolveCrossModuleDesigns, type CrossDesignModuleInput } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../source/contract';
import type { AshfoxExpr } from './blockAst';
import type { DesignCheck } from './designExtract';

interface CrossDesignUnitInput {
  readonly imports: readonly { readonly path: string; readonly alias: string }[];
  readonly rawDesigns?: Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>;
  readonly designChecks?: Readonly<Record<string, readonly DesignCheck[]>>;
}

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
): ReadonlyMap<string, Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>> =>
  resolveCrossModuleDesigns(
    units as ReadonlyMap<string, CrossDesignModuleInput<SourceSpan>>,
    resolveImport,
    onImportUsed,
    onCheckFailure,
  ) as ReadonlyMap<string, Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>>;
