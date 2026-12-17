import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { lowerDesignValue } from '../../project/program/syntax/designBuiltins';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import { assertClosedChoice } from '../../project/program/syntax/blockLowering';
import type {
  MaterialFields,
  ResolvedStructureUnit,
  StructureDesignRef,
  StructureOp,
  StructurePaletteEntry,
  StructureParamValue,
  StructureSourceOp,
  StructureSourceUnit,
} from '../../project/structure/contract';
import {
  StructureInputError,
  ROOM_MATERIALS,
  OPENING_MATERIALS,
  OPTIONAL_ROOF_MATERIALS,
} from '../../project/structure/contract';
import { failAst } from '../../project/structure/grammar';
import type { BlockState } from '../../project/structure/block';
import { ROOF_STYLES } from '../../project/structure/featureInterior';

type Fields = Readonly<Record<string, StructureParamValue>>;
type Designs = Readonly<Record<string, Fields>>;
type DesignMap = ReadonlyMap<string, Designs>;
type Relative = (owner: string, spec: string) => string;
type MarkImport = (owner: string, alias: string) => void;

// Unresolved expressions survive graph evaluation. Report the path token before
// lowerDesignValue can erase its provenance by converting it to a string.
const checkReferences = (
  file: string,
  expr: AshfoxExpr,
  fields: Readonly<Record<string, AshfoxExpr>>,
): void => {
  const visit = (child: AshfoxExpr) => checkReferences(file, child, fields);
  switch (expr.kind) {
    case 'path':
      if (expr.segments.length > 1 || Object.hasOwn(fields, expr.value)) {
        failAst(file, expr.span, 'resolvable acyclic design reference', expr.value);
      }
      break;
    case 'binary':
      visit(expr.left);
      visit(expr.right);
      break;
    case 'unary':
      visit(expr.operand);
      break;
    case 'member':
      visit(expr.object);
      break;
    case 'call':
      expr.args.forEach(visit);
      break;
    case 'tuple':
      expr.elements.forEach(visit);
      break;
  }
};

const lowerFields = (file: string, fields: Readonly<Record<string, AshfoxExpr>>): Fields => {
  const rec: Record<string, StructureParamValue> = Object.create(null);
  for (const [field, expr] of Object.entries(fields)) {
    checkReferences(file, expr, fields);
    const val = lowerDesignValue(expr);
    if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'string') {
      rec[field] = val;
    }
  }
  return rec;
};

const lowerCrossStructureDesigns = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
  mark: MarkImport,
): DesignMap => {
  const resolvedAst = resolveCrossModuleDesignGraph(
    units,
    relative,
    mark,
    (file, design, check, span) =>
      failAst(file, span, `passing design check "${design}.${check}"`, 'failed'),
  );
  const lowered = new Map<string, Designs>();
  for (const [file, designs] of resolvedAst) {
    const out: Record<string, Fields> = Object.create(null);
    for (const [name, fields] of Object.entries(designs)) {
      out[name] = lowerFields(file, fields);
    }
    lowered.set(file, out);
  }
  return lowered;
};

interface Scope {
  readonly block: (state: BlockState) => BlockState;
  readonly file: string;
  readonly lookup: (ref: StructureDesignRef, expected?: string) => StructureParamValue;
}

const lookupRecordScalar = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  target: string,
  design: string,
  field: string,
): StructureParamValue | undefined => {
  const recVal = (
    units.get(target)?.records?.[design]?.value as Record<string, unknown> | undefined
  )?.[field];
  if (typeof recVal === 'string' || typeof recVal === 'number' || typeof recVal === 'boolean') {
    return recVal;
  }
  return undefined;
};

const createScope = (
  file: string,
  unit: StructureSourceUnit,
  designs: DesignMap,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
  mark: MarkImport,
): Scope => {
  const imports = new Map(unit.imports.map(({ alias, path }) => [alias, path]));
  return {
    file,
    block(state) {
      const [alias, id, extra] = state.block.split('.');
      if (!id) return state;
      const spec = imports.get(alias!);
      const record = spec && units.get(relative(file, spec))?.records?.[id];
      if (extra || !record || record.schema !== 'block')
        throw new StructureInputError({
          code: 'structure.syntax',
          file,
          span: unit.imports.find((i) => i.alias === alias)?.pathSpan,
          expected: 'imported block',
          actual: state.block,
        });
      mark(file, alias!);
      return { ...state, block: record.value.palette_key ?? id };
    },
    lookup(ref, expected = 'known design field') {
      const { alias, design, field, span } = ref;
      const spec = imports.get(alias);
      const target = spec === undefined ? undefined : relative(file, spec);
      const value =
        target === undefined
          ? undefined
          : (designs.get(target)?.[design]?.[field] ??
            lookupRecordScalar(units, target, design, field));
      if (value === undefined) return failAst(file, span, expected, `${alias}.${design}.${field}`);
      mark(file, alias);
      return value;
    },
  };
};

const resolveMaterial = (scope: Scope, key: string, entry: string | StructureDesignRef): string => {
  if (typeof entry === 'string') return entry;
  const value = scope.lookup(entry);
  if (typeof value !== 'string')
    return failAst(scope.file, entry.span, `material for ${key}`, String(value));
  return value;
};

const resolveMaterials = <K extends string, T extends MaterialFields<K, StructureDesignRef>>(
  scope: Scope,
  fields: T,
  keys: readonly K[],
): Omit<T, K> & MaterialFields<K> => {
  const other: Omit<T, K> = fields;
  const materials: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const entry = fields[key];
    if (entry !== undefined) materials[key] = resolveMaterial(scope, key, entry);
  }
  return { ...other, ...materials };
};

const resolvePalette = (
  unit: StructureSourceUnit,
  scope: Scope,
): ResolvedStructureUnit['palette'] => {
  const out: Record<string, StructurePaletteEntry> = {};
  for (const [key, entry] of Object.entries(unit.palette)) {
    if (entry.kind === 'design-ref') {
      const block = resolveMaterial(scope, key, entry);
      if (!/^[a-z][a-z0-9_]*$/u.test(block))
        return failAst(scope.file, entry.span, 'block reference', block);
      out[key] = { kind: 'block', state: { block } };
    } else if (entry.kind === 'mix')
      out[key] = {
        kind: 'mix',
        entries: entry.entries.map(({ state, weight }) => ({ state: scope.block(state), weight })),
      };
    else if (entry.kind === 'asset') out[key] = { ...entry, fallback: scope.block(entry.fallback) };
    else out[key] = { kind: 'block', state: scope.block(entry.state) };
  }
  return out;
};

const resolveRoofStyle = (
  scope: Scope,
  ref: Extract<StructureSourceOp, { op: 'roof' }>['style'],
) => {
  if (typeof ref === 'string') return ref;
  const expected = 'Invalid resolved roof style';
  const raw = scope.lookup(ref, expected);
  return assertClosedChoice(String(raw), ROOF_STYLES, scope.file, ref.span, expected, failAst);
};

const resolveRoof = (scope: Scope, op: Extract<StructureSourceOp, { op: 'roof' }>): StructureOp => {
  const { dormers, chimneys, ...roof } = op;
  return {
    ...resolveMaterials(scope, roof, OPTIONAL_ROOF_MATERIALS),
    style: resolveRoofStyle(scope, op.style),
    stair: resolveMaterial(scope, 'stair', op.stair),
    ridge: resolveMaterial(scope, 'ridge', op.ridge),
    ...(dormers && { dormers: dormers.map((d) => resolveMaterials(scope, d, ['windowBlock'])) }),
    ...(chimneys && {
      chimneys: chimneys.map((c) => ({ ...c, block: resolveMaterial(scope, 'block', c.block) })),
    }),
  };
};

const resolveOps = (ops: readonly StructureSourceOp[], scope: Scope): readonly StructureOp[] =>
  ops.map((op): StructureOp => {
    if (op.op === 'floor' || op.op === 'repeat' || op.op === 'mirror') {
      return { ...op, ops: resolveOps(op.ops, scope) };
    }
    if (op.op === 'room') return resolveMaterials(scope, op, ROOM_MATERIALS);
    if (op.op === 'facade') {
      const openings = op.openings.map((opening) =>
        resolveMaterials(scope, opening, OPENING_MATERIALS),
      );
      return { ...op, openings };
    }
    if ('block' in op) return { ...op, block: resolveMaterial(scope, 'block', op.block) };
    return op.op === 'roof' ? resolveRoof(scope, op) : op;
  });

const resolveUnit = (unit: StructureSourceUnit, scope: Scope): ResolvedStructureUnit => {
  const params: Record<string, StructureParamValue> = {};
  for (const [name, value] of Object.entries(unit.params)) {
    params[name] = typeof value === 'object' ? scope.lookup(value) : value;
  }
  const palette = resolvePalette(unit, scope);
  const ops = resolveOps(unit.ops, scope);
  const prefabs = unit.prefabs.map((prefab) => ({
    ...prefab,
    ops: resolveOps(prefab.ops, scope),
  }));
  return { ...unit, params, palette, ops, prefabs };
};

export interface ResolvedStructureDesigns {
  readonly units: ReadonlyMap<string, ResolvedStructureUnit>;
  readonly designs: DesignMap;
  readonly usedImports: ReadonlyMap<string, ReadonlySet<string>>;
}

export const resolveStructureUnitDesigns = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
): ResolvedStructureDesigns => {
  const usedImports = new Map<string, Set<string>>();
  const mark: MarkImport = (owner, alias) => {
    const set = usedImports.get(owner) ?? new Set<string>();
    set.add(alias);
    usedImports.set(owner, set);
  };
  const designs = lowerCrossStructureDesigns(units, relative, mark);
  const next = new Map<string, ResolvedStructureUnit>();
  for (const [file, unit] of units) {
    next.set(file, resolveUnit(unit, createScope(file, unit, designs, units, relative, mark)));
  }
  return { units: next, designs, usedImports };
};
