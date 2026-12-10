import type { CompiledModel } from '../../model/compiled';
import type { StructureParamValue, StructureSourceUnit } from '../../project/structure/contract';
import { evaluateScalarExpr } from '../../project/structure/expr';
import { compileStructureUnits } from './compile';
import { evaluateStructure } from './eval';
import { resolveOwnStructureDesigns, resolveStructureUnitDesigns } from './designResolve';
import type { TextureAsset } from '../../model/texture';
import type { HooksDocument } from '../../hooks/contract';
import type { StructureAuditEvaluator, StructureGrid, StructureProduct } from './contract';
import { failEval } from './weather/weathering';

/** Own `export design` names of a structure entry, in declaration order. */
const structureDesignNames = (unit: StructureSourceUnit): readonly string[] =>
  Object.keys(unit.designs ?? {});

const assertOverride = (
  rootPath: string,
  designName: string,
  field: string,
  base: StructureParamValue | undefined,
  value: StructureParamValue,
): void => {
  if (base === undefined) {
    failEval(rootPath, 'structure.syntax', `design "${designName}.${field}" names no param`);
  }
  if (typeof base !== typeof value) {
    failEval(
      rootPath,
      'structure.syntax',
      `design "${designName}.${field}" is ${typeof value}, param is ${typeof base}`,
    );
  }
};

/**
 * One structure entry re-parameterised by its own `export design` record: matching `params`
 * take the canonical typed design values and every derived scalar param is re-evaluated in
 * declaration order, so a design variant compiles exactly like a hand-edited copy of the params
 * block. Untouched design-reference params stay raw so compilation still records their imports.
 */
const structureDesignVariantUnit = (
  rootPath: string,
  unit: StructureSourceUnit,
  resolvedParams: Readonly<Record<string, StructureParamValue>>,
  designs: Readonly<Record<string, Readonly<Record<string, StructureParamValue>>>>,
  designName: string,
): StructureSourceUnit => {
  const design =
    designs[designName] ?? failEval(rootPath, 'structure.syntax', `unknown design "${designName}"`);
  for (const [field, value] of Object.entries(design)) {
    assertOverride(rootPath, designName, field, resolvedParams[field], value);
  }
  const typed: Record<string, StructureParamValue> = {};
  const params: Record<string, StructureParamValue> = {};
  for (const name of Object.keys(unit.params)) {
    const override = design[name];
    const source = unit.paramSources?.[name];
    if (override !== undefined) {
      typed[name] = params[name] = override;
    } else if (source !== undefined) {
      typed[name] = params[name] = evaluateScalarExpr(source, typed, rootPath, 'params');
    } else {
      typed[name] = resolvedParams[name]!;
      params[name] = unit.params[name]!;
    }
  }
  return { ...unit, params };
};

/** Root-swapped unit maps, one per own `export design` of the entry, in declaration order. */
const designVariantUnitMaps = (
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, specifier: string) => string,
): readonly (readonly [string, ReadonlyMap<string, StructureSourceUnit>])[] => {
  const root = units.get(rootPath);
  if (!root) return [];
  const names = structureDesignNames(root);
  if (names.length === 0) return [];
  const resolvedRoot = resolveStructureUnitDesigns(units, relative, new Map()).get(rootPath)!;
  const designs = resolveOwnStructureDesigns(units, rootPath, relative);
  return names.map((designName) => {
    const variantUnits = new Map(units);
    variantUnits.set(
      rootPath,
      structureDesignVariantUnit(rootPath, root, resolvedRoot.params, designs, designName),
    );
    return [designName, variantUnits] as const;
  });
};

/**
 * Compiles every own `designs` variant of one structure entry (for example all growth stages
 * of a `role = tree` species) into its own deterministic product, keyed by design name.
 * Entries without designs yield an empty map; callers compile the base entry as usual.
 */
export const compileStructureDesignVariants = (
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
  evaluateAudit: StructureAuditEvaluator,
  resolveHooks?: (grid: StructureGrid) => HooksDocument | undefined,
  tileTextureCache?: Map<string, TextureAsset>,
): ReadonlyMap<string, StructureProduct> => {
  const out = new Map<string, StructureProduct>();
  for (const [designName, variantUnits] of designVariantUnitMaps(rootPath, units, relative)) {
    out.set(
      designName,
      // No evaluated-grid cache: it is keyed by entry path and would return the base grid.
      compileStructureUnits(
        rootPath,
        variantUnits,
        customModels,
        relative,
        evaluateAudit,
        undefined,
        resolveHooks,
        tileTextureCache,
      ),
    );
  }
  return out;
};

/**
 * Evaluates only the voxel grid of every own `designs` variant (no audit, mesh or hooks),
 * keyed by design name in declaration order; consumers that stamp the blocks elsewhere (world
 * tree stamping) need nothing more.
 */
export const evaluateStructureDesignGrids = (
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, specifier: string) => string,
): ReadonlyMap<string, StructureGrid> =>
  new Map(
    designVariantUnitMaps(rootPath, units, relative).map(([designName, variantUnits]) => [
      designName,
      evaluateStructure(rootPath, variantUnits, relative).grid,
    ]),
  );
