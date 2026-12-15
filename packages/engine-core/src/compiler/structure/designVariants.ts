import type { StructureCatalog } from './tiles/catalog';
import { createPropMeasure } from '../assets/assetProfile';
import type { CompiledModel } from '../../model/compiled';
import type {
  ResolvedStructureUnit,
  StructureParamValue,
  StructureSourceUnit,
} from '../../project/structure/contract';
import { evaluateScalarExpr } from '../../project/structure/expr';
import { compileEvaluatedStructure, requireStructureEntry } from './compile';
import { evaluateResolvedStructure } from './eval';
import { resolveStructureUnitDesigns, type ResolvedStructureDesigns } from './designResolve';
import type { TextureAsset } from '../../model/texture';
import type { HooksDocument } from '../../hooks/contract';
import type {
  EvaluatedStructureResult,
  StructureAuditEvaluator,
  StructureGrid,
  StructureProduct,
} from './contract';
import { failEval } from './weather/weathering';

/** Own `export design` names of a structure entry, in declaration order. */
const structureDesignNames = (unit: StructureSourceUnit): readonly string[] =>
  Object.keys(unit.rawDesigns ?? {});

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
 * block.
 */
const structureDesignVariantUnit = (
  rootPath: string,
  unit: ResolvedStructureUnit,
  designs: Readonly<Record<string, Readonly<Record<string, StructureParamValue>>>>,
  designName: string,
): ResolvedStructureUnit => {
  const design =
    designs[designName] ?? failEval(rootPath, 'structure.syntax', `unknown design "${designName}"`);
  for (const [field, value] of Object.entries(design)) {
    assertOverride(rootPath, designName, field, unit.params[field], value);
  }
  const params: Record<string, StructureParamValue> = {};
  for (const name of Object.keys(unit.params)) {
    const override = design[name];
    const source = unit.paramSources?.[name];
    if (override !== undefined) {
      params[name] = override;
    } else if (source !== undefined) {
      params[name] = evaluateScalarExpr(source, params, rootPath, 'params');
    } else {
      params[name] = unit.params[name]!;
    }
  }
  return { ...unit, params };
};

/** Resolve authored references once, before any variant can replace their only use. */
function* designVariants(
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, specifier: string) => string,
): IterableIterator<readonly [string, ResolvedStructureDesigns]> {
  const root = units.get(rootPath);
  if (!root) return;
  const names = structureDesignNames(root);
  if (names.length === 0) return;
  const resolved = resolveStructureUnitDesigns(units, relative);
  const resolvedRoot = resolved.units.get(rootPath)!;
  const designs =
    resolved.designs.get(rootPath) ??
    failEval(rootPath, 'structure.syntax', 'missing resolved designs');
  // Both consumers finish evaluation before advancing. Only the root slot changes.
  const batch = { ...resolved, units: new Map(resolved.units) };
  for (const name of names) {
    batch.units.set(rootPath, structureDesignVariantUnit(rootPath, resolvedRoot, designs, name));
    yield [name, batch];
  }
}

/**
 * Compiles every own `designs` variant of one structure entry (for example all growth stages
 * of a tree-tagged species) into its own deterministic product, keyed by design name.
 * Entries without designs yield an empty map; callers compile the base entry as usual.
 */
export const compileStructureDesignVariants = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
  evaluateAudit: StructureAuditEvaluator,
  resolveHooks?: (grid: StructureGrid) => HooksDocument | undefined,
  tileTextureCache?: Map<string, TextureAsset>,
  profileId = rootPath,
  measureProp: ReturnType<typeof createPropMeasure> = createPropMeasure(),
): ReadonlyMap<string, StructureProduct> => {
  const out = new Map<string, StructureProduct>();
  for (const [designName, variant] of designVariants(rootPath, units, relative)) {
    out.set(
      designName,
      // No evaluated-grid cache: it is keyed by entry path and would return the base grid.
      compileEvaluatedStructure(
        catalog,
        rootPath,
        requireStructureEntry(rootPath, variant.units),
        evaluateResolvedStructure(catalog, rootPath, variant, relative),
        customModels,
        evaluateAudit,
        resolveHooks,
        tileTextureCache,
        `${profileId}#${designName}`,
        measureProp,
      ),
    );
  }
  return out;
};

/** Pair each resolved design with its own grid, bypassing the path-only base cache. */
export const evaluateStructureDesigns = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, specifier: string) => string,
): ReadonlyMap<string, EvaluatedStructureResult> => {
  const results = new Map<string, EvaluatedStructureResult>();
  for (const [name, variant] of designVariants(rootPath, units, relative)) {
    results.set(name, evaluateResolvedStructure(catalog, rootPath, variant, relative));
  }
  return results;
};
