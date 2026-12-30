import type { DiagnosticDetails } from '@ashfox/internal-contracts';
import type {
  AssetDeclaration,
  AssetDesignDecl,
  AssetDesignField,
  AssetFrameDecl,
  AssetPropertyDecl,
  AssetQualifiedName,
  AssetValueType,
} from '../../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import type { WorkspaceCompilationFile } from '../../../../project/workspace/closure';
import {
  declarationKey,
  type HirReferences,
  ASSET_BUDGET,
  AssetBudgetAbort,
  IDENTITY_FRAME,
  createExactFrame,
  exactUnitVector,
  nullRecord,
  toFloat,
  type AssetExactFrame,
  type AssetExactUnitVector,
  type AssetIssue,
  type AssetSignedAxis,
  type AssetSignedCoordinate,
  type AssetSymbolId,
  type AssetSymbolKind,
  type TypedAssetAssembly,
  type TypedComponent,
  type TypedMotion,
  type TypedRigContract,
  type TypedSkeleton,
  type TypedSurface,
  type TypedSurfaceContract,
} from '../ir';
import { isFillToneProperty, type ResolvedDesignExpr } from '../textureBinding';
import {
  dottedExprName,
  evaluateAssetExpression,
  type AssetScalarValueType,
  type AssetValue,
} from '../value';

type ScalarCandidates = readonly [AssetScalarValueType, ...AssetScalarValueType[]];
type Vec3Type = Extract<AssetValueType, 'vec3<unit>' | 'vec3<ratio>' | 'vec3<degree>'>;
type ScopeIssue = (
  span: SourceSpan,
  code: string,
  msg: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;
type FrameScope = {
  readonly issue: ScopeIssue;
  readonly fail: (...args: Parameters<ScopeIssue>) => null;
  readonly eval: (expr: ProgramExpr, type: AssetValueType) => AssetValue | null;
};

export interface AssemblyEntry {
  readonly symbol: AssetSymbolId;
  readonly declaration: AssetDeclaration;
  readonly path: string;
}

export interface DesignOwner {
  readonly key: string;
  readonly file: WorkspaceCompilationFile;
  readonly declaration: AssetDesignDecl;
  readonly fields: ReadonlyMap<string, AssetDesignField>;
}

export interface BuildState {
  readonly path: string;
  readonly file: WorkspaceCompilationFile;
  readonly imports: ReadonlyMap<string, string>;
  readonly direct: ReadonlySet<string>;
  readonly symbols: Map<string, AssemblyEntry>;
  readonly exports: Map<string, AssemblyEntry>;
  readonly designs: ReadonlyMap<string, DesignOwner>;
}

export interface HirTables {
  readonly socketContracts: Record<string, import('../ir').TypedSocketContract>;
  readonly rigs: Record<string, TypedRigContract>;
  readonly skeletons: Record<string, TypedSkeleton>;
  readonly surfaceContracts: Record<string, TypedSurfaceContract>;
  readonly surfaces: Record<string, TypedSurface>;
  readonly components: Record<string, TypedComponent>;
  readonly motions: Record<string, TypedMotion>;
  readonly assets: Record<string, TypedAssetAssembly>;
}

export interface AssemblyContext {
  readonly issue: AssetIssue;
  readonly errorCount: () => number;
  readonly reference: (owner: AssemblyEntry, target: AssetSymbolId) => void;
  readonly resolve: (
    owner: AssemblyEntry,
    name: AssetQualifiedName,
    expected?: AssetSymbolKind,
  ) => AssemblyEntry | null;
  readonly chargeTree: (path: string, span: SourceSpan, count: number) => void;
  readonly tables: HirTables;
}

export type PropFieldSpec =
  | readonly [string, string, ScalarCandidates | AssetScalarValueType, number?]
  | readonly [string, string, 'vec3', Vec3Type, (readonly [number, number, number])?]
  | readonly [string, string, 'axis', ('x' | 'y' | 'z')?];

export const EMPTY_ENV: ReadonlyMap<string, never> = new Map<string, never>();
export const dupMsg =
  (label: string, verb = 'declared') =>
  (id: string) =>
    `${label} "${id}" is ${verb} more than once.`;
export const nameValue = (expr: ProgramExpr | undefined): string | null =>
  expr?.kind === 'name' ? expr.value : null;
export const matchName = <T extends string>(
  expr: ProgramExpr | undefined,
  allowed: readonly T[],
): T | null => {
  const name = nameValue(expr);
  return name === null ? null : (allowed.find((v) => v === name) ?? null);
};
export const exactInt = (val: AssetValue | null, type?: AssetValueType): bigint | null =>
  val?.kind === 'number' &&
  (type === undefined || val.type === type) &&
  val.value.denominator === 1n
    ? val.value.numerator
    : null;
export const localSeg = (ref: AssetQualifiedName | null): string | null =>
  ref && ref.segments.length === 1 ? ref.segments[0]! : null;

const importedState = (
  states: ReadonlyMap<string, BuildState>,
  state: BuildState,
  head: string,
): BuildState | undefined => {
  const targetKey = state.imports.get(head);
  return targetKey === undefined ? undefined : states.get(targetKey);
};

export const addReference = (
  { dependencies }: HirReferences,
  owner: string,
  target: string,
): void => {
  const targets = dependencies.get(owner);
  if (targets) targets.add(target);
  else dependencies.set(owner, new Set([target]));
};

export const resolveAssemblySymbol = (
  states: ReadonlyMap<string, BuildState>,
  references: HirReferences,
  issue: AssetIssue,
  owner: AssemblyEntry,
  name: AssetQualifiedName,
  expected?: AssetSymbolKind,
): AssemblyEntry | null => {
  const state = states.get(owner.symbol.modulePath)!;
  const head = name.segments[0]!;
  const direct = state.direct.has(head);
  const local = name.segments.length === 1 && !direct;
  const entry = local
    ? state.symbols.get(head)
    : name.segments.length === (direct ? 1 : 2)
      ? importedState(states, state, head)?.exports.get(name.segments.at(-1)!)
      : undefined;
  if (!entry)
    return (
      issue(
        state.path,
        name.span,
        'asset.unresolved-symbol',
        `Cannot resolve nominal symbol "${name.segments.join('.')}".`,
      ),
      null
    );
  if (expected !== undefined && entry.symbol.kind !== expected)
    return (
      issue(
        state.path,
        name.span,
        'asset.symbol-kind',
        `Symbol "${name.segments.join('.')}" is ${entry.symbol.kind}, expected ${expected}.`,
      ),
      null
    );
  if (!local) references.aliases.get(state.file.identity.key)!.add(head);
  addReference(references, owner.symbol.key, entry.symbol.key);
  return entry;
};

export const reportValueDiags = (
  diagnostics: readonly {
    readonly span: SourceSpan;
    readonly code: string;
    readonly message: string;
  }[],
  path: string,
  issue: AssetIssue,
  overrideSpan?: SourceSpan,
): void => {
  for (const item of diagnostics) issue(path, overrideSpan ?? item.span, item.code, item.message);
};

const evalConst = (
  expr: ProgramExpr,
  type: AssetValueType,
  path: string,
  issue: AssetIssue,
): AssetValue | null => {
  const res = evaluateAssetExpression(expr, EMPTY_ENV, type);
  if (res.ok) return res.value;
  reportValueDiags(res.diagnostics, path, issue);
  return null;
};

export const uniqueSet = (seen: Set<string>, id: string, onDup: () => void): boolean => {
  if (seen.has(id)) return (onDup(), false);
  seen.add(id);
  return true;
};

const FRAME_FIELDS = new Set(['at', 'x_axis', 'y_axis', 'z_axis']);
const AXES = ['x', 'y', 'z'] as const;
const isAxis = (seg: string | undefined): seg is (typeof AXES)[number] =>
  seg === 'x' || seg === 'y' || seg === 'z';

const badFrame = (s: FrameScope, span: SourceSpan, msg: string) =>
  s.fail(span, 'asset.invalid-frame', msg);

const readFrameAxis = (
  s: FrameScope,
  expr: ProgramExpr | undefined,
  ownerSpan: SourceSpan,
): AssetSignedAxis | null => {
  if (expr?.kind !== 'vector' || expr.values.length !== 3)
    return badFrame(
      s,
      expr?.span ?? ownerSpan,
      'Frame axes require exact three-component signed integer vectors.',
    );
  const values: AssetSignedCoordinate[] = [];
  for (const comp of expr.values) {
    const n = exactInt(s.eval(comp, 'integer'), 'integer');
    const coord: AssetSignedCoordinate | null = n === -1n ? -1 : n === 0n ? 0 : n === 1n ? 1 : null;
    if (coord === null)
      badFrame(s, comp.span, 'Frame axes require exact coordinates from -1, 0, or 1.');
    else values.push(coord);
  }
  return values.length === 3 ? ([values[0]!, values[1]!, values[2]!] as AssetSignedAxis) : null;
};

const readFrameOrigin = (
  s: FrameScope,
  expr: ProgramExpr | undefined,
): AssetExactUnitVector | null => {
  if (expr === undefined) return IDENTITY_FRAME.origin;
  const val = s.eval(expr, 'vec3<unit>');
  return val === null
    ? null
    : (exactUnitVector(val) ??
        badFrame(s, expr.span, 'Frame origin requires an exact vec3<unit>.'));
};

const buildTypedFrame = (
  s: FrameScope,
  decl: AssetFrameDecl | null,
  explicitOrigin: ProgramExpr | null,
  required: boolean,
  ownerSpan: SourceSpan,
  handedness: 'right' | 'left',
): AssetExactFrame | null => {
  if (decl === null) {
    if (required)
      return s.fail(
        ownerSpan,
        'asset.missing-frame',
        'This declaration requires an explicit frame.',
      );
    if (explicitOrigin === null) return IDENTITY_FRAME;
    const o = readFrameOrigin(s, explicitOrigin);
    return o ? { ...IDENTITY_FRAME, origin: o } : null;
  }
  const props = new Map<string, AssetFrameDecl['properties'][number]>();
  for (const prop of decl.properties) {
    if (props.has(prop.name))
      s.issue(prop.span, 'asset.duplicate-frame-field', dupMsg('Frame field')(prop.name));
    else props.set(prop.name, prop);
    if (!FRAME_FIELDS.has(prop.name))
      badFrame(s, prop.span, 'Frames only accept at, x_axis, y_axis, and z_axis fields.');
  }
  if (explicitOrigin !== null && props.has('at'))
    return s.fail(
      props.get('at')!.span,
      'asset.duplicate-frame-origin',
      'A frame cannot combine a separate origin with a frame origin.',
    );
  const [x, y, z] = AXES.map((k) => readFrameAxis(s, props.get(`${k}_axis`)?.value, decl.span));
  const o = readFrameOrigin(s, explicitOrigin ?? props.get('at')?.value);
  if (!x || !y || !z || !o) return null;
  return (
    createExactFrame(o, x, y, z, handedness === 'right' ? 1 : -1) ??
    badFrame(
      s,
      decl.span,
      'Frame axes must be signed orthonormal axes with the declared handedness.',
    )
  );
};

export const createLowerScope = (
  context: AssemblyContext,
  state: BuildState,
  owner: AssemblyEntry,
) => {
  const { path } = state;
  const issue: ScopeIssue = (span, code, msg, hint, details) =>
    context.issue(path, span, code, msg, hint, details);
  const fail = (...args: Parameters<ScopeIssue>): null => (issue(...args), null);
  const evalVal = (expr: ProgramExpr, type: AssetValueType) =>
    evalConst(expr, type, path, context.issue);
  const num = (expr: ProgramExpr, type: AssetValueType) => {
    const val = evalVal(expr, type);
    return val?.kind === 'number' ? val : null;
  };
  const dup = (span: SourceSpan, code: string, label: string, id: string, verb?: string) =>
    issue(span, code, dupMsg(label, verb)(id));
  const frameScope: FrameScope = { issue, fail, eval: evalVal };
  return {
    context,
    state,
    path,
    tables: context.tables,
    issue,
    fail,
    badProp: (span: SourceSpan, msg: string, details?: DiagnosticDetails) =>
      fail(span, 'asset.invalid-property', msg, undefined, details),
    dup,
    unique: (seen: Set<string>, id: string, span: SourceSpan, code: string, msg: string) =>
      uniqueSet(seen, id, () => issue(span, code, msg)),
    uniqueDup: (
      seen: Set<string>,
      id: string,
      span: SourceSpan,
      code: string,
      label: string,
      verb?: string,
    ) => uniqueSet(seen, id, () => dup(span, code, label, id, verb)),
    resolve: (name: AssetQualifiedName, expected?: AssetSymbolKind) =>
      context.resolve(owner, name, expected),
    reference: (target: AssetSymbolId) => context.reference(owner, target),
    resolveIn: <T>(
      ref: AssetQualifiedName,
      kind: AssetSymbolKind,
      table: Readonly<Record<string, T>>,
      missingMsg: string,
    ): Readonly<{ entry: AssemblyEntry; value: T }> | null => {
      const entry = context.resolve(owner, ref, kind);
      if (!entry) return null;
      const value = table[entry.symbol.key];
      return value !== undefined
        ? { entry, value }
        : fail(ref.span, 'asset.internal-reference', missingMsg);
    },
    eval: evalVal,
    num,
    scalar: (expr: ProgramExpr | null | undefined, types: AssetValueType | ScalarCandidates) => {
      if (!expr) return null;
      if (typeof types === 'string') {
        const val = num(expr, types);
        return val ? toFloat(val) : null;
      }
      let first: Parameters<AssetIssue> | undefined;
      for (const type of types) {
        const val = evalConst(expr, type, path, (...args) => {
          first ??= args;
        });
        if (val?.kind === 'number') return toFloat(val);
      }
      if (first) context.issue(...first);
      return null;
    },
    vec3: (expr: ProgramExpr, type: Vec3Type) => {
      const val = evalVal(expr, type);
      return val?.kind === 'vector' && val.values.length === 3
        ? ([toFloat(val.values[0]!), toFloat(val.values[1]!), toFloat(val.values[2]!)] as const)
        : undefined;
    },
    frame: (
      decl: AssetFrameDecl | null,
      handedness: 'right' | 'left',
      span: SourceSpan,
      origin: ProgramExpr | null = null,
    ) => buildTypedFrame(frameScope, decl, origin, handedness === 'left', span, handedness),
  };
};

export type LowerScope = ReturnType<typeof createLowerScope>;

export const readRigContract = (s: LowerScope, ref: AssetQualifiedName) =>
  s.resolveIn(
    ref,
    'rig-contract',
    s.tables.rigs,
    'Resolved rig contract is missing from the typed HIR index.',
  );

export const propMap = (props: readonly AssetPropertyDecl[]) =>
  new Map(props.map((p) => [p.name, p]));

export const readProps = (
  s: LowerScope,
  map: ReadonlyMap<string, Pick<AssetPropertyDecl, 'value'>>,
  specs: readonly PropFieldSpec[],
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const field of specs) {
    const [name, key] = field;
    const expr = map.get(name)?.value;
    let val: unknown;
    if (field[2] === 'axis') {
      const v = matchName(expr, AXES);
      if (expr && v === null) s.badProp(expr.span, `Property "${name}" must be one of x, y, or z.`);
      else val = v ?? field[3];
    } else if (field[2] === 'vec3') val = (expr && s.vec3(expr, field[3])) ?? field[4];
    else val = s.scalar(expr, field[2]) ?? field[3];
    if (val !== undefined) out[key] = val;
  }
  return out;
};

export const collectRecord = <Item extends { readonly id: string; readonly span: SourceSpan }, Out>(
  s: LowerScope,
  items: readonly Item[],
  dupCode: string,
  dupLabel: string,
  build: (item: Item) => Out | null,
): Record<string, Out> => {
  const out = nullRecord<Out>();
  for (const item of items) {
    if (out[item.id] !== undefined) s.dup(item.span, dupCode, dupLabel, item.id);
    const built = build(item);
    if (built !== null) out[item.id] = built;
  }
  return out;
};

// ── Design indexing, dependency evaluation & elaboration ─────────────────────────────────────

interface DesignEvalState {
  readonly states: ReadonlyMap<string, BuildState>;
  readonly references: HirReferences;
  readonly cached: Map<AssetDesignField, AssetValue | null>;
  readonly active: Set<AssetDesignField>;
  readonly sets: Map<DesignOwner, ReadonlyMap<string, AssetValue | null>>;
  readonly issue: AssetIssue;
  nodes: number;
}

const isRefExpr = (v: object): v is Extract<ProgramExpr, { kind: 'name' | 'member' }> => {
  const kind = (v as { kind?: unknown }).kind;
  return kind === 'name' || kind === 'member';
};

const designLiteral = (value: AssetValue, span: SourceSpan): ProgramExpr => {
  if (value.kind === 'number')
    return {
      kind: 'number',
      numerator: value.value.numerator,
      denominator: value.value.denominator,
      unit: value.value.unit,
      rawUnit: value.value.unit,
      text: '',
      span,
    };
  if (value.kind === 'vector')
    return { kind: 'vector', values: value.values.map((c) => designLiteral(c, span)), span };
  return { kind: value.kind, value: value.value, span } as ProgramExpr;
};

const designLimit = (issue: AssetIssue, path: string, span: SourceSpan, msg: string): never => {
  issue(path, span, 'asset.design-limit', msg);
  throw new AssetBudgetAbort();
};

export const indexDesignDecl = (
  file: WorkspaceCompilationFile,
  decl: AssetDesignDecl,
  budget: { fields: number },
  issue: AssetIssue,
): DesignOwner => {
  const members = new Set<string>();
  for (const m of [...decl.fields, ...decl.checks]) {
    if (++budget.fields > ASSET_BUDGET.declarations)
      designLimit(
        issue,
        file.identity.path,
        m.span,
        'Design fields and checks exceed the closure budget.',
      );
    uniqueSet(members, m.id, () =>
      issue(
        file.identity.path,
        m.span,
        'asset.design-duplicate-field',
        `Design member "${m.id}" has multiple owners.`,
      ),
    );
  }
  return {
    key: declarationKey(file.identity.key, decl.kind, decl.id),
    file,
    declaration: decl,
    fields: new Map(decl.fields.map((f) => [f.id, f])),
  };
};

const designTarget = (state: DesignEvalState, source: BuildState, segments: string[]) => {
  const head = segments[0]!;
  const local = source.designs.get(head);
  if (local) return { owner: local, fieldIndex: 1 };
  const target = importedState(state.states, source, head);
  const fieldIndex = source.direct.has(head) ? 1 : 2;
  const id = segments[fieldIndex - 1];
  const design = id && target?.designs.get(id);
  return { owner: design && design.declaration.exported ? design : undefined, fieldIndex, target };
};

/** The calls whose second argument names a whole design. */
const designArgument = (parent?: Record<string, unknown>, index?: number) =>
  index === 1 && parent?.kind === 'call' && (parent.name === 'bind' || parent.name === 'ramp')
    ? parent.name
    : null;

const resolveDesignRefExpr = (
  state: DesignEvalState,
  ownerState: BuildState,
  user: string,
  expr: ProgramExpr,
  call: 'bind' | 'ramp' | null,
): ResolvedDesignExpr | null => {
  const raw = dottedExprName(expr);
  if (raw === null) return null;
  const segments = raw.split('.');
  if (segments.length === 1 && !call) return null;
  const { owner, fieldIndex, target } = designTarget(state, ownerState, segments);
  if (target) state.references.aliases.get(ownerState.file.identity.key)!.add(segments[0]!);
  const refError = (msg: string) => (
    state.issue(ownerState.path, expr.span, 'asset.design-reference', msg),
    null
  );
  if (owner === undefined) {
    const isSymbolOrAxis =
      segments.length === 2 &&
      (target?.symbols.has(segments[1]!) || (target === undefined && isAxis(segments[1])));
    return !isSymbolOrAxis && segments.length > 1
      ? refError(`Cannot resolve exported design reference "${raw}".`)
      : null;
  }
  addReference(state.references, user, owner.key);
  if (segments.length === fieldIndex && owner.declaration.typedDesign)
    return { kind: 'name', value: raw, span: expr.span, design: owner.declaration.typedDesign };
  if (call === 'bind' && segments.length === fieldIndex) {
    let fields = state.sets.get(owner);
    if (!fields) {
      fields = new Map(
        [...owner.fields].map(([id, field]) => [id, evaluateDesignField(state, owner, field)]),
      );
      state.sets.set(owner, fields);
    }
    return { kind: 'name', value: raw, span: expr.span, fields };
  }
  if (segments.length === 1) return null;
  const field = owner.fields.get(segments[fieldIndex]!);
  const suffix = segments.slice(fieldIndex + 1);
  if (field === undefined || suffix.length > 1 || (suffix.length === 1 && !isAxis(suffix[0])))
    return refError(
      `Design reference "${raw}" must select one declared field and optional vector axis.`,
    );
  const value = evaluateDesignField(state, owner, field);
  if (value === null) return null;
  const axis = suffix[0];
  if (!isAxis(axis)) return designLiteral(value, expr.span);
  const idx = AXES.indexOf(axis);
  if (value.kind !== 'vector' || value.values[idx] === undefined) {
    state.issue(
      ownerState.path,
      expr.span,
      'asset.design-axis',
      `Design reference "${raw}" selects an unavailable vector axis.`,
    );
    return null;
  }
  return designLiteral(value.values[idx]!, expr.span);
};

const transformDesignValue = <T>(
  state: DesignEvalState,
  ownerState: BuildState,
  user: string,
  input: T,
  depth = 0,
  parent?: Record<string, unknown>,
  index?: number,
): T => {
  if (++state.nodes > ASSET_BUDGET.treeNodes * 16 || depth > 128)
    designLimit(
      state.issue,
      ownerState.path,
      ownerState.file.unit.span,
      'Design elaboration exceeds the semantic traversal budget.',
    );
  if (input === null || typeof input !== 'object') return input;
  if (Array.isArray(input)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < input.length; i += 1) {
      const item = input[i];
      if (isFillToneProperty(parent?.kind, item)) continue;
      const next = transformDesignValue(state, ownerState, user, item, depth + 1, parent, i);
      if (next !== item) {
        out ??= input.slice();
        out[i] = next;
      }
    }
    return (out ?? input) as T;
  }
  if (isRefExpr(input)) {
    const replacement = resolveDesignRefExpr(
      state,
      ownerState,
      user,
      input,
      designArgument(parent, index),
    );
    if (replacement !== null) return replacement as T;
  }
  const rec = input as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  for (const key of Object.keys(rec)) {
    if (key === 'span') continue;
    const value = rec[key];
    const next = transformDesignValue(state, ownerState, user, value, depth + 1, rec);
    if (next === value) continue;
    out ??= { ...rec };
    out[key] = next;
  }
  return (out ?? input) as T;
};

const evaluateDesignField = (
  state: DesignEvalState,
  owner: DesignOwner,
  field: AssetDesignField,
): AssetValue | null => {
  if (state.cached.has(field)) return state.cached.get(field)!;
  if (state.active.has(field)) {
    state.issue(
      owner.file.identity.path,
      field.span,
      'asset.design-cycle',
      `Design field "${owner.declaration.id}.${field.id}" has a cyclic dependency.`,
    );
    return null;
  }
  if (state.active.size >= 128)
    designLimit(
      state.issue,
      owner.file.identity.path,
      field.span,
      'Design dependency depth exceeds 128 fields.',
    );
  state.active.add(field);
  const ownerState = state.states.get(owner.file.identity.key)!;
  const value = evalConst(
    transformDesignValue(state, ownerState, owner.key, field.value),
    field.type,
    ownerState.path,
    state.issue,
  );
  state.active.delete(field);
  state.cached.set(field, value);
  return value;
};

const elaborateModuleDecls = (ds: DesignEvalState, os: BuildState): void => {
  for (const [id, entry] of os.symbols) {
    const decl = entry.declaration;
    if (decl.kind === 'component')
      for (const b of [...decl.parameters, ...decl.ports])
        if (os.designs.has(b.id) || os.imports.has(b.id))
          ds.issue(
            os.path,
            b.span,
            'asset.design-namespace',
            `Component binding "${b.id}" conflicts with a design or import namespace.`,
          );
    const nextDecl = transformDesignValue(ds, os, entry.symbol.key, decl);
    if (nextDecl === decl) continue;
    const nextEntry = { ...entry, declaration: nextDecl };
    os.symbols.set(id, nextEntry);
    if (nextDecl.exported) os.exports.set(id, nextEntry);
  }
};

export const resolveClosureDesigns = (
  states: ReadonlyMap<string, BuildState>,
  references: HirReferences,
  issue: AssetIssue,
): void => {
  for (const os of states.values()) {
    for (const item of os.file.unit.imports) {
      if (item.binding !== 'direct') continue;
      const target = importedState(states, os, item.alias);
      if (
        !target ||
        (!target.exports.has(item.alias) &&
          target.designs.get(item.alias)?.declaration.exported !== true)
      )
        issue(os.path, item.span, 'asset.unresolved-symbol', `Cannot import ${item.alias}.`);
      if (os.symbols.has(item.alias) || os.designs.has(item.alias))
        issue(os.path, item.span, 'asset.duplicate-symbol', `Import conflicts with ${item.alias}.`);
    }
  }
  const ds: DesignEvalState = {
    states,
    references,
    cached: new Map(),
    sets: new Map(),
    active: new Set(),
    issue,
    nodes: 0,
  };
  for (const os of states.values()) {
    for (const owner of os.designs.values()) {
      for (const field of owner.fields.values()) evaluateDesignField(ds, owner, field);
      for (const check of owner.declaration.checks) {
        const val = evalConst(
          transformDesignValue(ds, os, owner.key, check.value),
          'bool',
          os.path,
          ds.issue,
        );
        if (val?.kind === 'boolean' && !val.value)
          ds.issue(
            os.path,
            check.span,
            'asset.design-check',
            `Design check "${owner.declaration.id}.${check.id}" failed.`,
          );
      }
    }
  }
  for (const os of states.values()) elaborateModuleDecls(ds, os);
};
