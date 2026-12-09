import type { CompiledModel } from '../../model/compiled';
import type { StructureParamValue, StructureSourceUnit } from '../../project/structure/contract';
import { evaluateScalarExpr } from '../../project/structure/expr';
import { compileStructureUnits } from './compile';
import type { StructureAuditEvaluator, StructureProduct } from './contract';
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
 * take the design values and every derived scalar param is re-evaluated in declaration order,
 * so a design variant compiles exactly like a hand-edited copy of the params block.
 */
const structureDesignVariantUnit = (
  rootPath: string,
  unit: StructureSourceUnit,
  designName: string,
): StructureSourceUnit => {
  const design =
    unit.designs?.[designName] ??
    failEval(rootPath, 'structure.syntax', `unknown design "${designName}"`);
  for (const [field, value] of Object.entries(design)) {
    assertOverride(rootPath, designName, field, unit.params[field], value);
  }
  const params: Record<string, StructureParamValue> = {};
  for (const [name, base] of Object.entries(unit.params)) {
    const override = design[name];
    const source = unit.paramSources?.[name];
    params[name] =
      override !== undefined
        ? override
        : source !== undefined
          ? evaluateScalarExpr(source, params, rootPath, 'params')
          : base;
  }
  return { ...unit, params };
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
): ReadonlyMap<string, StructureProduct> => {
  const root = units.get(rootPath);
  const out = new Map<string, StructureProduct>();
  if (!root) return out;
  for (const designName of structureDesignNames(root)) {
    const variantUnits = new Map(units);
    variantUnits.set(rootPath, structureDesignVariantUnit(rootPath, root, designName));
    out.set(
      designName,
      compileStructureUnits(rootPath, variantUnits, customModels, relative, evaluateAudit),
    );
  }
  return out;
};
