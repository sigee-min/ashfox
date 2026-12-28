import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { assertClosedChoice } from '../../project/program/syntax/blockLowering';
import { lowerDesignValue } from '../../project/program/syntax/designBuiltins';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import type { StructureCatalog } from './tiles';
import type { SourceSpan } from '../../project/source/contract';
import type { BlockState } from '../../project/structure/block';
import {
  OPENING_MATERIALS,
  OPTIONAL_ROOF_MATERIALS,
  ROOM_MATERIALS,
  StructureInputError,
  type MaterialFields,
  type ResolvedStructureUnit,
  type StructureDesignRef,
  type StructureOp,
  type StructurePaletteEntry,
  type StructureParamValue,
  type StructureSourceOp,
  type StructureSourceUnit,
} from '../../project/structure/contract';
import { ROOF_STYLES } from '../../project/structure/featureInterior';
import { failAst } from '../../project/structure/grammar';
import type {
  InteriorRoomOp,
  InteriorSubItemAst,
  InteriorVolumeAst,
} from '../../project/structure/interiorDef';

// --- Cross-module design resolution & design variants ---

type Fields = Readonly<Record<string, StructureParamValue>>;
export type Designs = Readonly<Record<string, Fields>>;
type DesignMap = ReadonlyMap<string, Designs>;
export type Relative = (owner: string, spec: string) => string;
type MarkImport = (owner: string, alias: string) => void;

export interface ResolvedStructureDesigns {
  readonly units: ReadonlyMap<string, ResolvedStructureUnit>;
  readonly designs: DesignMap;
  readonly usedImports: ReadonlyMap<string, ReadonlySet<string>>;
}

interface DesignScope {
  readonly block: (state: BlockState) => BlockState;
  readonly file: string;
  readonly profile: (name: string, span?: SourceSpan) => void;
  readonly lookup: (ref: StructureDesignRef, expected?: string) => StructureParamValue;
}

const checkDesignReferences = (
  file: string,
  expr: AshfoxExpr,
  fields: Readonly<Record<string, AshfoxExpr>>,
): void => {
  const visit = (child: AshfoxExpr) => checkDesignReferences(file, child, fields);
  if (expr.kind === 'path') {
    if (expr.segments.length > 1 || Object.hasOwn(fields, expr.value))
      failAst(file, expr.span, 'resolvable acyclic design reference', expr.value);
  } else if (expr.kind === 'binary') {
    visit(expr.left);
    visit(expr.right);
  } else if (expr.kind === 'unary') visit(expr.operand);
  else if (expr.kind === 'member') visit(expr.object);
  else if (expr.kind === 'call') expr.args.forEach(visit);
  else if (expr.kind === 'tuple') expr.elements.forEach(visit);
};

const lowerFields = (file: string, fields: Readonly<Record<string, AshfoxExpr>>): Fields => {
  const rec: Record<string, StructureParamValue> = Object.create(null);
  for (const [field, expr] of Object.entries(fields)) {
    checkDesignReferences(file, expr, fields);
    const val = lowerDesignValue(expr);
    if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'string')
      rec[field] = val;
  }
  return rec;
};

const lookupRecordScalar = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  target: string,
  design: string,
  field: string,
): StructureParamValue | undefined => {
  const recVal = (
    units.get(target)?.records?.[design]?.value as Record<string, unknown> | undefined
  )?.[field];
  return typeof recVal === 'string' || typeof recVal === 'number' || typeof recVal === 'boolean'
    ? recVal
    : undefined;
};

const createDesignScope = (
  file: string,
  unit: StructureSourceUnit,
  designs: DesignMap,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
  mark: MarkImport,
  catalog: StructureCatalog,
): DesignScope => {
  const { records } = catalog;
  const imports = new Map(unit.imports.map(({ alias, path }) => [alias, path]));
  return {
    file,
    block(state) {
      const [alias, id] = state.block.split('.');
      const record = records.find('block', { file, id: state.block });
      if (!id && !record) {
        const palette = catalog.blocks.get(state.block);
        if (!palette || palette.value.palette_key) return state;
      }
      if (!record)
        throw new StructureInputError({
          code: 'structure.syntax',
          file,
          span: unit.imports.find((i) => i.alias === alias)?.pathSpan,
          expected: 'imported block',
          actual: state.block,
        });
      if (id) mark(file, alias!);
      return { ...state, block: record.value.palette_key ?? records.binding(record) };
    },
    profile(name, span) {
      const [alias, id] = name.split('.');
      if (!id) return;
      if (!records.find('interior_profile', { file, id: name }))
        throw new StructureInputError({
          code: 'structure.invalid-profile',
          file,
          span,
          expected: 'profile of an imported module',
          actual: name,
        });
      mark(file, alias!);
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

const resolveMat = (
  scope: DesignScope,
  key: string,
  entry: string | StructureDesignRef,
): string => {
  if (typeof entry === 'string') return entry;
  const value = scope.lookup(entry);
  if (typeof value !== 'string')
    return failAst(scope.file, entry.span, `material for ${key}`, String(value));
  return value;
};

const resolveMats = <K extends string, T extends MaterialFields<K, StructureDesignRef>>(
  scope: DesignScope,
  fields: T,
  keys: readonly K[],
): Omit<T, K> & MaterialFields<K> => {
  const materials: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const entry = fields[key];
    if (entry !== undefined) materials[key] = resolveMat(scope, key, entry);
  }
  return { ...fields, ...materials };
};

const resolvePalette = (
  unit: StructureSourceUnit,
  scope: DesignScope,
): ResolvedStructureUnit['palette'] => {
  const out: Record<string, StructurePaletteEntry> = {};
  for (const [key, entry] of Object.entries(unit.palette)) {
    const collision = unit.collisions?.[key];
    const resolve = (state: BlockState) =>
      collision ? { ...scope.block(state), collision } : scope.block(state);
    if (entry.kind === 'design-ref') {
      const block = resolveMat(scope, key, entry);
      if (!/^[a-z][a-z0-9_]*$/u.test(block))
        return failAst(scope.file, entry.span, 'block reference', block);
      out[key] = { kind: 'block', state: { block, collision } };
    } else if (entry.kind === 'mix') {
      out[key] = {
        kind: 'mix',
        entries: entry.entries.map(({ state, weight }) => ({
          state: resolve(state),
          weight,
        })),
      };
    } else if (entry.kind === 'asset') {
      out[key] = {
        ...entry,
        fallback: { ...scope.block(entry.fallback), mountCollision: collision },
      };
    } else {
      out[key] = { kind: 'block', state: resolve(entry.state) };
    }
  }
  return out;
};

const resolveRoofOp = (
  scope: DesignScope,
  op: Extract<StructureSourceOp, { op: 'roof' }>,
): StructureOp => {
  const { dormers, chimneys, ...roof } = op;
  const style =
    typeof op.style === 'string'
      ? op.style
      : assertClosedChoice(
          String(scope.lookup(op.style, 'Invalid resolved roof style')),
          ROOF_STYLES,
          scope.file,
          op.style.span,
          'Invalid resolved roof style',
          failAst,
        );
  return {
    ...resolveMats(scope, roof, OPTIONAL_ROOF_MATERIALS),
    style,
    stair: resolveMat(scope, 'stair', op.stair),
    ridge: resolveMat(scope, 'ridge', op.ridge),
    ...(dormers && { dormers: dormers.map((d) => resolveMats(scope, d, ['windowBlock'])) }),
    ...(chimneys && {
      chimneys: chimneys.map((c) => ({ ...c, block: resolveMat(scope, 'block', c.block) })),
    }),
  };
};

/** Interior fields that name a profile; a drapery names its profile as `kind`. */
const PROFILE_FIELDS = new Set([
  'floor_pattern',
  'baseboard',
  'wainscot',
  'molding',
  'ceiling',
  'railStyle',
  'style',
  'alcove_kind',
]);

const markProfiles = (scope: DesignScope, interior: InteriorRoomOp) => {
  const visit = (node: object, span?: SourceSpan) => {
    for (const [key, value] of Object.entries(node))
      if (PROFILE_FIELDS.has(key) && typeof value === 'string') scope.profile(value, span);
  };
  const items = (entries: readonly InteriorSubItemAst[], owner?: InteriorVolumeAst) => {
    for (const item of entries)
      if (item.item === 'alcove') visit(item.spec, (owner ?? item.spec).source?.span);
  };
  if (interior.architecture) visit(interior.architecture, interior.architecture.source?.span);
  for (const volume of interior.volumes) {
    visit(volume, volume.source?.span);
    if ('nested' in volume) items(volume.nested, volume);
  }
  for (const group of interior.groups) items(group.items);
  for (const drape of interior.draperies) scope.profile(drape.kind, drape.source?.span);
};

const resolveOps = (
  ops: readonly StructureSourceOp[],
  scope: DesignScope,
): readonly StructureOp[] =>
  ops.map((op): StructureOp => {
    if (op.op === 'floor' || op.op === 'repeat' || op.op === 'mirror')
      return { ...op, ops: resolveOps(op.ops, scope) };
    if (op.op === 'room') {
      const room = resolveMats(scope, op, ROOM_MATERIALS);
      if (room.interior) markProfiles(scope, room.interior);
      return room;
    }
    if (op.op === 'facade')
      return { ...op, openings: op.openings.map((o) => resolveMats(scope, o, OPENING_MATERIALS)) };
    if ('block' in op) return { ...op, block: resolveMat(scope, 'block', op.block) };
    return op.op === 'roof' ? resolveRoofOp(scope, op) : op;
  });

export const resolveStructureUnitDesigns = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
  catalog: StructureCatalog,
): ResolvedStructureDesigns => {
  const usedImports = new Map<string, Set<string>>();
  const mark: MarkImport = (owner, alias) => {
    const set = usedImports.get(owner) ?? new Set<string>();
    set.add(alias);
    usedImports.set(owner, set);
  };
  const resolvedAst = resolveCrossModuleDesignGraph(units, relative, mark, (f, d, c, span) =>
    failAst(f, span, `passing design check "${d}.${c}"`, 'failed'),
  );
  const designs = new Map<string, Designs>();
  for (const [file, rawDesigns] of resolvedAst) {
    const out: Record<string, Fields> = Object.create(null);
    for (const [name, fields] of Object.entries(rawDesigns)) out[name] = lowerFields(file, fields);
    designs.set(file, out);
  }
  const next = new Map<string, ResolvedStructureUnit>();
  for (const [file, unit] of units) {
    const scope = createDesignScope(file, unit, designs, units, relative, mark, catalog);
    const params: Record<string, StructureParamValue> = {};
    for (const [name, value] of Object.entries(unit.params))
      params[name] = typeof value === 'object' ? scope.lookup(value) : value;
    next.set(file, {
      ...unit,
      params,
      palette: resolvePalette(unit, scope),
      ops: resolveOps(unit.ops, scope),
      prefabs: unit.prefabs.map((p) => ({ ...p, ops: resolveOps(p.ops, scope) })),
    });
  }
  return { units: next, designs, usedImports };
};
