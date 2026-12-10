import { lowerDesignValue } from '../../project/program/syntax/designBuiltins';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import type {
  StructureOp,
  StructurePaletteEntry,
  StructureParamValue,
  StructureSourceUnit,
} from '../../project/structure/contract';
import {
  formatBlockState,
  minecraftStateError,
  parseBlockState,
} from '../../project/structure/state';
import { ROOF_STYLES } from '../../project/structure/featureInterior';
import { failEval } from './weather/weathering';

type DesignMap = ReadonlyMap<
  string,
  Readonly<Record<string, Readonly<Record<string, StructureParamValue>>>>
>;

const lowerCrossStructureDesigns = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, spec: string) => string,
  usedImports: Map<string, Set<string>>,
): Map<string, Readonly<Record<string, Readonly<Record<string, StructureParamValue>>>>> => {
  const resolvedAst = resolveCrossModuleDesignGraph(
    units,
    relative,
    (owner, alias) => {
      const set = usedImports.get(owner) ?? new Set<string>();
      set.add(alias);
      usedImports.set(owner, set);
    },
    (filePath, designName, checkName) =>
      failEval(filePath, 'structure.syntax', `passing design check "${designName}.${checkName}"`),
  );
  const lowered = new Map<
    string,
    Readonly<Record<string, Readonly<Record<string, StructureParamValue>>>>
  >();
  for (const [unitPath, designs] of resolvedAst) {
    const outDesigns: Record<string, Readonly<Record<string, StructureParamValue>>> = {};
    for (const [designName, fields] of Object.entries(designs)) {
      const rec: Record<string, StructureParamValue> = {};
      for (const [field, expr] of Object.entries(fields)) {
        const val = lowerDesignValue(expr);
        if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'string') {
          rec[field] = val;
        }
      }
      outDesigns[designName] = rec;
    }
    lowered.set(unitPath, outDesigns);
  }
  return lowered;
};

const buildUnitDesigns = (
  ownerPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  loweredDesigns: ReadonlyMap<
    string,
    Readonly<Record<string, Readonly<Record<string, StructureParamValue>>>>
  >,
  relative: (owner: string, spec: string) => string,
): DesignMap => {
  const map = new Map<
    string,
    Readonly<Record<string, Readonly<Record<string, StructureParamValue>>>>
  >();
  const owner = units.get(ownerPath);
  if (!owner) return map;
  for (const imp of owner.imports) {
    const targetPath = relative(ownerPath, imp.path);
    const designs = loweredDesigns.get(targetPath) ?? units.get(targetPath)?.designs;
    if (designs) map.set(imp.alias, designs);
  }
  return map;
};

const lookupDesignStr = (
  raw: string,
  ownerPath: string,
  designs: DesignMap,
  usedImports: Map<string, Set<string>>,
): StructureParamValue | undefined => {
  const parts = raw.split('.');
  if (parts.length !== 3) return undefined;
  const [alias, designName, field] = parts as [string, string, string];
  const val = designs.get(alias)?.[designName]?.[field];
  if (val === undefined) return undefined;
  const set = usedImports.get(ownerPath) ?? new Set<string>();
  set.add(alias);
  usedImports.set(ownerPath, set);
  return val;
};

const resolveValue = (
  val: unknown,
  ownerPath: string,
  designs: DesignMap,
  usedImports: Map<string, Set<string>>,
): unknown => {
  if (typeof val === 'string') {
    return lookupDesignStr(val, ownerPath, designs, usedImports) ?? val;
  }
  if (Array.isArray(val))
    return val.map((item) => resolveValue(item, ownerPath, designs, usedImports));
  if (!val || typeof val !== 'object') return val;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = resolveValue(v, ownerPath, designs, usedImports);
  }
  return out;
};

/** Palette design references must land on a valid block state (canonicalised). */
const resolvePaletteDesigns = (
  unit: StructureSourceUnit,
  ownerPath: string,
  designs: DesignMap,
  usedImports: Map<string, Set<string>>,
): StructureSourceUnit['palette'] => {
  const out: Record<string, StructurePaletteEntry> = {};
  for (const [key, entry] of Object.entries(unit.palette)) {
    if (entry.kind !== 'block' || minecraftStateError(entry.state) === null) {
      out[key] = entry;
      continue;
    }
    const value = lookupDesignStr(entry.state, ownerPath, designs, usedImports);
    const error = typeof value === 'string' ? minecraftStateError(value) : null;
    if (typeof value !== 'string' || error !== null) {
      return failEval(
        ownerPath,
        'structure.syntax',
        `palette "${key}" design reference "${entry.state}" is not a minecraft block state${error === null ? '' : `: ${error}`}`,
      );
    }
    out[key] = { kind: 'block', state: formatBlockState(parseBlockState(value)) };
  }
  return out;
};

const validateResolvedOps = (ops: readonly StructureOp[], ownerPath: string): void => {
  for (const op of ops) {
    if (op.op === 'roof' && !ROOF_STYLES.has(op.style)) {
      failEval(ownerPath, 'structure.syntax', `Invalid resolved roof style "${op.style}"`);
    }
    if ((op.op === 'floor' || op.op === 'repeat' || op.op === 'mirror') && op.ops.length > 0) {
      validateResolvedOps(op.ops, ownerPath);
    }
  }
};

/**
 * Canonical typed `export design` records of one unit (imported `alias.Design.field` references
 * lowered to scalars), as the design graph resolver sees them during compilation.
 */
export const resolveOwnStructureDesigns = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  ownerPath: string,
  relative: (owner: string, spec: string) => string,
): Readonly<Record<string, Readonly<Record<string, StructureParamValue>>>> =>
  lowerCrossStructureDesigns(units, relative, new Map()).get(ownerPath) ??
  units.get(ownerPath)?.designs ??
  {};

/** Resolves `alias.Design.field` references inside structure units and records used imports. */
export const resolveStructureUnitDesigns = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, spec: string) => string,
  usedImports: Map<string, Set<string>>,
): ReadonlyMap<string, StructureSourceUnit> => {
  const loweredDesigns = lowerCrossStructureDesigns(units, relative, usedImports);
  const next = new Map<string, StructureSourceUnit>();
  for (const [filePath, unit] of units) {
    const designs = buildUnitDesigns(filePath, units, loweredDesigns, relative);
    const palette = resolvePaletteDesigns(unit, filePath, designs, usedImports);
    if (designs.size === 0) {
      validateResolvedOps(unit.ops, filePath);
      for (const prefab of unit.prefabs) validateResolvedOps(prefab.ops, filePath);
      next.set(filePath, unit);
      continue;
    }
    const params = resolveValue(unit.params, filePath, designs, usedImports) as Record<
      string,
      StructureParamValue
    >;
    const ops = resolveValue(unit.ops, filePath, designs, usedImports) as StructureOp[];
    validateResolvedOps(ops, filePath);
    const prefabs = unit.prefabs.map((prefab) => {
      const prefabOps = resolveValue(prefab.ops, filePath, designs, usedImports) as StructureOp[];
      validateResolvedOps(prefabOps, filePath);
      return { ...prefab, ops: prefabOps };
    });
    next.set(filePath, { ...unit, params, palette, ops, prefabs });
  }
  return next;
};
