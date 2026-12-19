import {
  choices,
  compareText,
  declFailure,
  type DiagnosticDetails,
} from '@ashfox/internal-contracts';
import {
  CURVE_KINDS,
  GAIT_DEFAULT_FOOT_ANCHORS,
  GAIT_FOOT_ROLES,
  GAIT_JOINT_ROLES,
  LAYER_MODES,
  type CombatOps,
  type CueEvent,
  type CurveKind,
  type CurveSpec,
  type GaitFootRole,
  type GaitJointRole,
  type GaitSpec,
  type HitstopOp,
  type JointLimits,
  type RecoilOp,
  type SecondarySpec,
  type SmearOp,
  type SquashOp,
  type WaveKind,
  type WaveSpec,
} from '../../../animation/contract';
import { deepFreeze, freeze } from '../../../immutable';
import { jointBinding } from '../../../model/joint';
import type {
  AssetAssemblyDecl,
  AssetAssemblyUse,
  AssetCombatOpDecl,
  AssetComponentDecl,
  AssetCueDecl,
  AssetCurveDecl,
  AssetDeclaration,
  AssetDesignDecl,
  AssetDesignField,
  AssetDiagnostic,
  AssetFrameDecl,
  AssetGeometryBlock,
  AssetGeometryProperty,
  AssetGeometrySurfaceBind,
  AssetMotionChannel,
  AssetMotionDecl,
  AssetMotionLayerDecl,
  AssetParamSetDecl,
  AssetPoseDecl,
  AssetPoseKeyDecl,
  AssetPropertyDecl,
  AssetQualifiedName,
  AssetRigContractDecl,
  AssetSecondaryDecl,
  AssetSkeletonDecl,
  AssetSocketContractDecl,
  AssetSurfaceContractDecl,
  AssetSurfaceDecl,
  AssetValueType,
  AssetWaveBindingDecl,
} from '../../../project/program/asset/contract';
import { modelSchemas } from '../../../project/program/syntax/modelSchema';
import {
  geometryKinds,
  isSlotField,
  isSlotVariant,
} from '../../../project/program/asset/geometryKinds';
import type {
  ChartBody,
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureStampDecl,
  SourceChart,
} from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { docsHint } from '../../../project/source/suggest';
import type {
  WorkspaceCompilationClosure,
  WorkspaceCompilationFile,
} from '../../../project/workspace/closure';
import {
  ASSET_BUDGET,
  AssetBudgetAbort,
  checkGraphAcyclic,
  compareDiagnostics,
  createExactFrame,
  directNames,
  exactLess,
  exactUnitVector,
  exactZeroUnitVector,
  fractionToFloat,
  identityTypedFrame,
  nullRecord,
  toFloat,
  withinFrameBudget,
  withStyleSources,
  type AssetExactUnitVector,
  type AssetHirResult,
  type AssetIntegerValue,
  type AssetSignedAxis,
  type AssetSignedCoordinate,
  type AssetSymbolId,
  type AssetSymbolKind,
  type AssetTexelValue,
  type AssetUnloweredTextureSource,
  type Fraction,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedAssetModule,
  type TypedAssetUse,
  type TypedAssemblyConnection,
  type TypedChartAbi,
  type TypedComponent,
  type TypedExpressionEntry,
  type TypedFrame,
  type TypedGeometryBlock,
  type TypedGeometryPayload,
  type TypedGeometryStatement,
  type TypedHitZone,
  type TypedJointBinding,
  type TypedMotion,
  type TypedMotionExpression,
  type TypedMotionIk,
  type TypedMotionKey,
  type TypedMotionLayer,
  type TypedMotionTrack,
  type TypedPort,
  type TypedPose,
  type TypedPoseEntry,
  type TypedPoseKey,
  type TypedRigContract,
  type TypedRigIkLimb,
  type TypedSkeleton,
  type TypedSocketBinding,
  type TypedSocketContract,
  type TypedSurface,
  type TypedSurfaceContract,
  type TypedWaveBinding,
} from './ir';
import { isFillToneProperty } from './textureRaster';
import {
  NUMBER_BOUNDARY,
  assetBooleanValue,
  assetExactNumber,
  assetNumberValue,
  checkAssetExpression,
  dottedExprName,
  evaluateAssetExpression,
  exprChildren,
  toAssetCanonicalNumber,
  type AssetExpressionTypeEnvironment,
  type AssetNumberValue,
  type AssetScalarValueType,
  type AssetValue,
} from './value';

// ── Shared HIR helpers & typed field definitions ─────────────────────────────────────────────

type HirIssue = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;

type ScalarCandidates = readonly [AssetScalarValueType, ...AssetScalarValueType[]];
type Vec3Type = Extract<AssetValueType, 'vec3<unit>' | 'vec3<ratio>' | 'vec3<degree>'>;

interface AssemblyEntry {
  readonly symbol: AssetSymbolId;
  readonly declaration: AssetDeclaration;
  readonly path: string;
}

interface AssemblyState {
  readonly path: string;
  readonly imports: ReadonlyMap<string, string>;
  readonly symbols: ReadonlyMap<string, AssemblyEntry>;
  readonly exports: ReadonlyMap<string, AssemblyEntry>;
}

interface HirTables {
  readonly socketContracts: Record<string, TypedSocketContract>;
  readonly rigs: Record<string, TypedRigContract>;
  readonly skeletons: Record<string, TypedSkeleton>;
  readonly surfaceContracts: Record<string, TypedSurfaceContract>;
  readonly surfaces: Record<string, TypedSurface>;
  readonly components: Record<string, TypedComponent>;
  readonly motions: Record<string, TypedMotion>;
  readonly assets: Record<string, TypedAssetAssembly>;
}

interface AssemblyContext {
  readonly issue: HirIssue;
  readonly errorCount: () => number;
  readonly resolve: (
    state: AssemblyState,
    name: AssetQualifiedName,
    expected?: AssetSymbolKind,
  ) => AssemblyEntry | null;
  readonly chargeTree: (path: string, span: SourceSpan, count: number) => void;
  readonly tables: HirTables;
}

const EMPTY_ENV: ReadonlyMap<string, never> = new Map<string, never>();
const nameValue = (expr: ProgramExpr | undefined): string | null =>
  expr?.kind === 'name' ? expr.value : null;

const reportValueDiags = (
  diagnostics: readonly {
    readonly span: SourceSpan;
    readonly code: string;
    readonly message: string;
  }[],
  path: string,
  issue: HirIssue,
  overrideSpan?: SourceSpan,
): void => {
  for (const item of diagnostics) issue(path, overrideSpan ?? item.span, item.code, item.message);
};

const evalConst = (
  expr: ProgramExpr,
  type: AssetValueType,
  path: string,
  issue: HirIssue,
): AssetValue | null => {
  const res = evaluateAssetExpression(expr, EMPTY_ENV, type);
  if (res.ok) return res.value;
  reportValueDiags(res.diagnostics, path, issue);
  return null;
};

interface LowerScope {
  readonly context: AssemblyContext;
  readonly state: AssemblyState;
  readonly path: string;
  readonly tables: HirTables;
  readonly issue: (
    span: SourceSpan,
    code: string,
    msg: string,
    hint?: string,
    details?: DiagnosticDetails,
  ) => void;
  readonly fail: (
    span: SourceSpan,
    code: string,
    msg: string,
    hint?: string,
    details?: DiagnosticDetails,
  ) => null;
  readonly unique: (
    seen: Set<string>,
    id: string,
    span: SourceSpan,
    code: string,
    msg: string,
  ) => boolean;
  readonly resolve: (name: AssetQualifiedName, expected?: AssetSymbolKind) => AssemblyEntry | null;
  readonly resolveIn: <T>(
    ref: AssetQualifiedName,
    kind: AssetSymbolKind,
    table: Readonly<Record<string, T>>,
    missingMsg: string,
  ) => Readonly<{ entry: AssemblyEntry; value: T }> | null;
  readonly eval: (expr: ProgramExpr, type: AssetValueType) => AssetValue | null;
  readonly num: (expr: ProgramExpr, type: AssetValueType) => AssetNumberValue | null;
  readonly scalar: (expr: ProgramExpr, type: AssetValueType) => number | null;
  readonly optScalar: (
    prop: AssetPropertyDecl | undefined,
    types: ScalarCandidates,
  ) => number | undefined;
  readonly vec3: (
    expr: ProgramExpr,
    type: Vec3Type,
  ) => readonly [number, number, number] | undefined;
  readonly frame: (
    decl: AssetFrameDecl | null,
    handedness: 'right' | 'left',
    span: SourceSpan,
    origin?: ProgramExpr | null,
  ) => TypedFrame | null;
}

const evalOptScalar = (
  context: AssemblyContext,
  path: string,
  prop: AssetPropertyDecl | undefined,
  types: ScalarCandidates,
): number | undefined => {
  if (!prop) return undefined;
  let first: Parameters<HirIssue> | undefined;
  const cap: HirIssue = (...args) => {
    first ??= args;
  };
  for (const type of types) {
    const val = evalConst(prop.value, type, path, cap);
    if (val?.kind === 'number') return toFloat(val);
  }
  if (first) context.issue(...first);
  return undefined;
};

const createLowerScope = (context: AssemblyContext, state: AssemblyState): LowerScope => {
  const { path } = state;
  const issue: LowerScope['issue'] = (span, code, msg, hint, details) =>
    context.issue(path, span, code, msg, hint, details);
  const evalVal = (expr: ProgramExpr, type: AssetValueType) =>
    evalConst(expr, type, path, context.issue);
  const num = (expr: ProgramExpr, type: AssetValueType) => {
    const val = evalVal(expr, type);
    return val?.kind === 'number' ? val : null;
  };
  const scope: LowerScope = {
    context,
    state,
    path,
    tables: context.tables,
    issue,
    fail: (span, code, msg, hint, details) => (issue(span, code, msg, hint, details), null),
    unique: (seen, id, span, code, msg) => {
      if (seen.has(id)) {
        issue(span, code, msg);
        return false;
      }
      seen.add(id);
      return true;
    },
    resolve: (name, expected) => context.resolve(state, name, expected),
    resolveIn: (ref, kind, table, missingMsg) => {
      const entry = context.resolve(state, ref, kind);
      if (!entry) return null;
      const value = table[entry.symbol.key];
      return value !== undefined
        ? { entry, value }
        : scope.fail(ref.span, 'asset.internal-reference', missingMsg);
    },
    eval: evalVal,
    num,
    scalar: (expr, type) => {
      const val = num(expr, type);
      return val ? toFloat(val) : null;
    },
    optScalar: (prop, types) => evalOptScalar(context, path, prop, types),
    vec3: (expr, type) => {
      const val = evalVal(expr, type);
      return val?.kind === 'vector' && val.values.length === 3
        ? ([toFloat(val.values[0]!), toFloat(val.values[1]!), toFloat(val.values[2]!)] as const)
        : undefined;
    },
    frame: (decl, handedness, span, origin = null) =>
      buildTypedFrame(scope, decl, origin, handedness === 'left', span, handedness),
  };
  return scope;
};

type PropFieldSpec =
  | readonly [
      propKey: string,
      outKey: string,
      kind: 'scalar',
      types: ScalarCandidates,
      fallback?: number,
    ]
  | readonly [
      propKey: string,
      outKey: string,
      kind: 'vec3',
      type: Vec3Type,
      fallback?: readonly [number, number, number],
    ]
  | readonly [propKey: string, outKey: string, kind: 'axis', fallback?: 'x' | 'y' | 'z'];

const readPropField = (
  s: LowerScope,
  map: ReadonlyMap<string, AssetPropertyDecl>,
  spec: PropFieldSpec,
): unknown => {
  const p = map.get(spec[0]);
  if (spec[2] === 'scalar') return s.optScalar(p, spec[3]) ?? spec[4];
  if (spec[2] === 'vec3') return (p ? s.vec3(p.value, spec[3]) : undefined) ?? spec[4];
  const v = nameValue(p?.value);
  return (v === 'x' || v === 'y' || v === 'z' ? v : undefined) ?? spec[3];
};

const propsOf = (s: LowerScope, props: readonly AssetPropertyDecl[]) => {
  const map = new Map(props.map((p) => [p.name, p]));
  return {
    get: (k: string) => map.get(k),
    has: (k: string) => map.has(k),
    name: (k: string) => nameValue(map.get(k)?.value),
    scalar: (k: string, types: ScalarCandidates) => s.optScalar(map.get(k), types),
    readFields: (specs: readonly PropFieldSpec[]): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const spec of specs) {
        const val = readPropField(s, map, spec);
        if (val !== undefined) out[spec[1]] = val;
      }
      return out;
    },
  };
};
type PropReader = ReturnType<typeof propsOf>;

const collectRecord = <Item extends { readonly id: string; readonly span: SourceSpan }, Out>(
  s: LowerScope,
  items: readonly Item[],
  dupCode: string,
  dupMsg: (id: string) => string,
  build: (item: Item) => Out | null,
): Record<string, Out> => {
  const out = nullRecord<Out>();
  for (const item of items) {
    if (out[item.id] !== undefined) s.issue(item.span, dupCode, dupMsg(item.id));
    const built = build(item);
    if (built !== null) out[item.id] = built;
  }
  return out;
};

// ── Design resolution & elaboration ──────────────────────────────────────────────────────────

interface DesignOwner {
  readonly file: WorkspaceCompilationFile;
  readonly declaration: AssetDesignDecl;
  readonly fields: ReadonlyMap<string, AssetDesignField>;
}
interface BuildState extends AssemblyState {
  readonly direct: ReadonlySet<string>;
  readonly file: WorkspaceCompilationFile;
  readonly designs: ReadonlyMap<string, DesignOwner>;
}
interface DesignEvalState {
  readonly states: ReadonlyMap<string, BuildState>;
  readonly cached: Map<AssetDesignField, AssetValue | null>;
  readonly active: Set<AssetDesignField>;
  readonly issue: HirIssue;
  nodes: number;
}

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

const indexDesignDecl = (
  file: WorkspaceCompilationFile,
  decl: AssetDesignDecl,
  budget: { fields: number },
  issue: HirIssue,
): DesignOwner => {
  const members = new Set<string>();
  for (const m of [...decl.fields, ...decl.checks]) {
    if (++budget.fields > ASSET_BUDGET.declarations) {
      issue(
        file.identity.path,
        m.span,
        'asset.design-limit',
        'Design fields and checks exceed the closure budget.',
      );
      throw new AssetBudgetAbort();
    }
    if (members.has(m.id))
      issue(
        file.identity.path,
        m.span,
        'asset.design-duplicate-field',
        `Design member "${m.id}" has multiple owners.`,
      );
    members.add(m.id);
  }
  return { file, declaration: decl, fields: new Map(decl.fields.map((f) => [f.id, f])) };
};

const resolveDesignOwner = (
  state: DesignEvalState,
  ownerState: BuildState,
  segments: readonly string[],
) => {
  const head = segments[0]!;
  const local = ownerState.designs.get(head);
  if (local !== undefined) return { owner: local, fieldIndex: 1, local: true, target: undefined };
  const targetKey = ownerState.imports.get(head);
  const target = targetKey === undefined ? undefined : state.states.get(targetKey);
  if (target && ownerState.direct.has(head))
    return { owner: target.designs.get(head), fieldIndex: 1, local: false, target };
  const owner =
    segments.length === 2 && target?.symbols.has(segments[1]!)
      ? undefined
      : target?.designs.get(segments[1]!);
  return { owner, fieldIndex: 2, local: false, target };
};

const lookupDesignField = (
  state: DesignEvalState,
  ownerState: BuildState,
  raw: string,
  span: SourceSpan,
): Readonly<{ owner: DesignOwner; field: AssetDesignField; axis: string | null }> | null => {
  const segments = raw.split('.');
  const { owner, fieldIndex, local, target } = resolveDesignOwner(state, ownerState, segments);
  if (owner === undefined || (!local && !owner.declaration.exported)) {
    const isSymbolOrAxis =
      segments.length === 2 &&
      (target?.symbols.has(segments[1]!) ||
        (target === undefined && ['x', 'y', 'z'].includes(segments[1]!)));
    if (!isSymbolOrAxis && segments.length > 1)
      state.issue(
        ownerState.path,
        span,
        'asset.design-reference',
        `Cannot resolve exported design reference "${raw}".`,
      );
    return null;
  }
  const field = owner.fields.get(segments[fieldIndex]!);
  const suffix = segments.slice(fieldIndex + 1);
  if (
    field === undefined ||
    suffix.length > 1 ||
    (suffix.length === 1 && !['x', 'y', 'z'].includes(suffix[0]!))
  ) {
    state.issue(
      ownerState.path,
      span,
      'asset.design-reference',
      `Design reference "${raw}" must select one declared field and optional vector axis.`,
    );
    return null;
  }
  return { owner, field, axis: suffix[0] ?? null };
};

const skipSlotSub = (entry: unknown): boolean =>
  entry !== null &&
  typeof entry === 'object' &&
  (entry as { kind?: unknown }).kind === 'geometry-property' &&
  !isSlotField(String((entry as { name?: unknown }).name));

const resolveDesignRefExpr = (
  state: DesignEvalState,
  ownerState: BuildState,
  expr: ProgramExpr,
): ProgramExpr | null => {
  const name = dottedExprName(expr);
  if (name === null || !name.includes('.')) return null;
  const target = lookupDesignField(state, ownerState, name, expr.span);
  const value = target ? evaluateDesignField(state, target.owner, target.field) : null;
  if (target === null || value === null) return null;
  if (target.axis === null) return designLiteral(value, expr.span);
  const idx = 'xyz'.indexOf(target.axis);
  if (value.kind !== 'vector' || value.values[idx] === undefined) {
    state.issue(
      ownerState.path,
      expr.span,
      'asset.design-axis',
      `Design reference "${name}" selects an unavailable vector axis.`,
    );
    return null;
  }
  return designLiteral(value.values[idx]!, expr.span);
};

const transformDesignArray = <T>(
  state: DesignEvalState,
  ownerState: BuildState,
  input: readonly unknown[],
  scope: unknown,
  depth: number,
  skipSlot = false,
): T => {
  let out: unknown[] | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const item = input[i];
    if (isFillToneProperty(scope, item) || (skipSlot && skipSlotSub(item))) continue;
    const next = transformDesignValue(state, ownerState, item, depth + 1);
    if (next !== item) {
      out ??= input.slice();
      out[i] = next;
    }
  }
  return (out ?? input) as T;
};

const transformDesignRecord = <T>(
  state: DesignEvalState,
  ownerState: BuildState,
  input: Record<string, unknown>,
  depth: number,
): T => {
  let out: Record<string, unknown> | null = null;
  const skipSlot = input.kind === 'geometry-block' && input.keyword === 'expression_slot';
  for (const key of Object.keys(input)) {
    if (key === 'span') continue;
    const value = input[key];
    const next =
      skipSlot && key === 'statements' && Array.isArray(value)
        ? transformDesignArray(state, ownerState, value, undefined, depth, true)
        : transformDesignValue(state, ownerState, value, depth + 1, input.kind);
    if (next === value) continue;
    out ??= { ...input };
    out[key] = next;
  }
  return (out ?? input) as T;
};

const isDesignRefExpr = (
  value: object,
): value is Extract<ProgramExpr, { kind: 'name' | 'member' }> => {
  const kind = (value as { kind?: unknown }).kind;
  return kind === 'name' || kind === 'member';
};

const transformDesignValue = <T>(
  state: DesignEvalState,
  ownerState: BuildState,
  input: T,
  depth = 0,
  scope?: unknown,
): T => {
  if (++state.nodes > ASSET_BUDGET.treeNodes * 16 || depth > 128) {
    state.issue(
      ownerState.path,
      ownerState.file.unit.span,
      'asset.design-limit',
      'Design elaboration exceeds the semantic traversal budget.',
    );
    throw new AssetBudgetAbort();
  }
  if (input === null || typeof input !== 'object') return input;
  if (Array.isArray(input)) return transformDesignArray<T>(state, ownerState, input, scope, depth);
  if (isDesignRefExpr(input)) {
    const replacement = resolveDesignRefExpr(state, ownerState, input);
    if (replacement !== null) return replacement as T;
  }
  return transformDesignRecord<T>(state, ownerState, input as Record<string, unknown>, depth);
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
  if (state.active.size >= 128) {
    state.issue(
      owner.file.identity.path,
      field.span,
      'asset.design-limit',
      'Design dependency depth exceeds 128 fields.',
    );
    throw new AssetBudgetAbort();
  }
  state.active.add(field);
  const ownerState = state.states.get(owner.file.identity.key)!;
  const value = evalConst(
    transformDesignValue(state, ownerState, field.value),
    field.type,
    ownerState.path,
    state.issue,
  );
  state.active.delete(field);
  state.cached.set(field, value);
  return value;
};

const validateDirectImports = (
  os: BuildState,
  states: ReadonlyMap<string, BuildState>,
  issue: HirIssue,
): void => {
  for (const item of os.file.unit.imports) {
    if (item.binding !== 'direct') continue;
    const targetKey = os.imports.get(item.alias);
    const target = targetKey === undefined ? undefined : states.get(targetKey);
    if (
      !target ||
      (!target.exports.has(item.alias) &&
        target.designs.get(item.alias)?.declaration.exported !== true)
    )
      issue(os.path, item.span, 'asset.unresolved-symbol', `Cannot import ${item.alias}.`);
    if (os.symbols.has(item.alias) || os.designs.has(item.alias))
      issue(os.path, item.span, 'asset.duplicate-symbol', `Import conflicts with ${item.alias}.`);
  }
};

const evaluateOwnerDesigns = (ds: DesignEvalState, os: BuildState, owner: DesignOwner): void => {
  for (const field of owner.fields.values()) evaluateDesignField(ds, owner, field);
  for (const check of owner.declaration.checks) {
    const val = evalConst(transformDesignValue(ds, os, check.value), 'bool', os.path, ds.issue);
    if (val?.kind === 'boolean' && !val.value)
      ds.issue(
        os.path,
        check.span,
        'asset.design-check',
        `Design check "${owner.declaration.id}.${check.id}" failed.`,
      );
  }
};

const resolveClosureDesigns = (states: ReadonlyMap<string, BuildState>, issue: HirIssue): void => {
  for (const os of states.values()) validateDirectImports(os, states, issue);
  const ds: DesignEvalState = { states, cached: new Map(), active: new Set(), issue, nodes: 0 };
  for (const os of states.values())
    for (const owner of os.designs.values()) evaluateOwnerDesigns(ds, os, owner);
  for (const os of states.values()) elaborateModuleDecls(ds, os);
};

const elaborateModuleDecls = (state: DesignEvalState, ownerState: BuildState): void => {
  for (const [id, entry] of ownerState.symbols) {
    const decl = entry.declaration;
    if (decl.kind === 'component') {
      for (const b of [...decl.parameters, ...decl.ports]) {
        if (ownerState.designs.has(b.id) || ownerState.imports.has(b.id))
          state.issue(
            ownerState.path,
            b.span,
            'asset.design-namespace',
            `Component binding "${b.id}" conflicts with a design or import namespace.`,
          );
      }
    }
    const nextDecl = transformDesignValue(state, ownerState, decl);
    if (nextDecl === decl) continue;
    const nextEntry = { ...entry, declaration: nextDecl };
    (ownerState.symbols as Map<string, AssemblyEntry>).set(id, nextEntry);
    if (nextDecl.exported) (ownerState.exports as Map<string, AssemblyEntry>).set(id, nextEntry);
  }
};

// ── Typed frames ─────────────────────────────────────────────────────────────────────────────

const FRAME_FIELDS = new Set(['at', 'x_axis', 'y_axis', 'z_axis']);

const toSignedCoord = (val: AssetValue | null): AssetSignedCoordinate | null => {
  if (val?.kind !== 'number' || val.type !== 'integer' || val.value.denominator !== 1n) return null;
  const n = val.value.numerator;
  return n === -1n ? -1 : n === 0n ? 0 : n === 1n ? 1 : null;
};

const readFrameAxis = (
  s: LowerScope,
  expr: ProgramExpr | undefined,
  ownerSpan: SourceSpan,
): AssetSignedAxis | null => {
  if (expr?.kind !== 'vector' || expr.values.length !== 3)
    return s.fail(
      expr?.span ?? ownerSpan,
      'asset.invalid-frame',
      'Frame axes require exact three-component signed integer vectors.',
    );
  const values: AssetSignedCoordinate[] = [];
  for (const comp of expr.values) {
    const coord = toSignedCoord(s.eval(comp, 'integer'));
    if (coord === null)
      s.issue(
        comp.span,
        'asset.invalid-frame',
        'Frame axes require exact coordinates from -1, 0, or 1.',
      );
    else values.push(coord);
  }
  return values.length === 3 ? ([values[0]!, values[1]!, values[2]!] as AssetSignedAxis) : null;
};

const readFrameOrigin = (
  s: LowerScope,
  expr: ProgramExpr | undefined,
): AssetExactUnitVector | null => {
  if (expr === undefined) return exactZeroUnitVector();
  const val = s.eval(expr, 'vec3<unit>');
  if (val === null) return null;
  return (
    exactUnitVector(val) ??
    s.fail(expr.span, 'asset.invalid-frame', 'Frame origin requires an exact vec3<unit>.')
  );
};

const readFrameProps = (s: LowerScope, decl: AssetFrameDecl) => {
  const props = new Map<string, AssetFrameDecl['properties'][number]>();
  for (const prop of decl.properties) {
    if (props.has(prop.name))
      s.issue(
        prop.span,
        'asset.duplicate-frame-field',
        `Frame field "${prop.name}" is declared more than once.`,
      );
    else props.set(prop.name, prop);
    if (!FRAME_FIELDS.has(prop.name))
      s.issue(
        prop.span,
        'asset.invalid-frame',
        'Frames only accept at, x_axis, y_axis, and z_axis fields.',
      );
  }
  return props;
};

const buildTypedFrame = (
  s: LowerScope,
  decl: AssetFrameDecl | null,
  explicitOrigin: ProgramExpr | null,
  required: boolean,
  ownerSpan: SourceSpan,
  handedness: 'right' | 'left',
): TypedFrame | null => {
  if (decl === null) {
    if (required)
      return s.fail(
        ownerSpan,
        'asset.missing-frame',
        'This declaration requires an explicit frame.',
      );
    if (explicitOrigin === null) return identityTypedFrame();
    const o = readFrameOrigin(s, explicitOrigin);
    return o ? { ...identityTypedFrame(), origin: o } : null;
  }
  const props = readFrameProps(s, decl);
  if (explicitOrigin !== null && props.has('at'))
    return s.fail(
      props.get('at')!.span,
      'asset.duplicate-frame-origin',
      'A frame cannot combine a separate origin with a frame origin.',
    );
  const x = readFrameAxis(s, props.get('x_axis')?.value, decl.span);
  const y = readFrameAxis(s, props.get('y_axis')?.value, decl.span);
  const z = readFrameAxis(s, props.get('z_axis')?.value, decl.span);
  const o = readFrameOrigin(s, explicitOrigin ?? props.get('at')?.value);
  if (!x || !y || !z || !o) return null;
  return (
    createExactFrame(o, x, y, z, handedness === 'right' ? 1 : -1) ??
    s.fail(
      decl.span,
      'asset.invalid-frame',
      'Frame axes must be signed orthonormal axes with the declared handedness.',
    )
  );
};

// ── Socket contracts, rig contracts & skeletons ──────────────────────────────────────────────

const buildSocketContract = (s: LowerScope, entry: AssemblyEntry): TypedSocketContract | null => {
  const decl = entry.declaration as AssetSocketContractDecl;
  const frame = s.frame(decl.frame, decl.handedness, decl.span);
  if (!frame) return null;
  if (frame.origin.some((v) => v.numerator !== 0n))
    return s.fail(
      decl.frame?.span ?? decl.span,
      'asset.socket-contract-origin',
      'Socket contract frames must have an exact zero origin.',
    );
  return { symbol: entry.symbol, handedness: decl.handedness, frame, span: decl.span };
};

const readJointLimits = (
  s: LowerScope,
  limits: AssetRigContractDecl['joints'][number]['limits'],
): JointLimits | null => {
  if (!limits) return null;
  const out: {
    pitch?: readonly [number, number];
    yaw?: readonly [number, number];
    roll?: readonly [number, number];
  } = {};
  for (const axis of ['pitch', 'yaw', 'roll'] as const) {
    const range = limits[axis];
    if (!range) continue;
    const [min, max] = [s.scalar(range[0], 'degree'), s.scalar(range[1], 'degree')];
    if (min === null || max === null) continue;
    if (min > max)
      s.issue(
        range[0].span,
        'asset.invalid-property',
        'Joint limit minimum must not exceed maximum.',
      );
    else out[axis] = [min, max];
  }
  return Object.keys(out).length > 0 ? out : null;
};

const readLocalJointRef = (
  s: LowerScope,
  ref: AssetRigContractDecl['joints'][number]['parent'],
  code: 'asset.invalid-joint-parent' | 'asset.invalid-joint-mirror',
  msg: string,
): string | null =>
  ref === null ? null : ref.segments.length === 1 ? ref.segments[0]! : s.fail(ref.span, code, msg);

const validateJointMirror = (
  s: LowerScope,
  j: TypedRigContract['joints'][string],
  joints: TypedRigContract['joints'],
): void => {
  if (j.mirror === null) return;
  const other = joints[j.mirror];
  if (j.mirror === j.id)
    s.issue(j.span, 'asset.invalid-joint-mirror', `Rig joint "${j.id}" cannot mirror itself.`);
  else if (!other || other.mirror !== j.id)
    s.issue(
      j.span,
      'asset.invalid-joint-mirror',
      `Rig joint "${j.id}" requires a reciprocal mirror pair.`,
    );
  else if (
    j.id < other.id &&
    (j.channels.length !== other.channels.length ||
      j.channels.some((c) => !other.channels.includes(c)))
  )
    s.issue(
      j.span,
      'asset.mirror-channel-mismatch',
      `Mirrored joints "${j.id}" and "${other.id}" must expose identical channels.`,
    );
};

const validateRigJoints = (
  s: LowerScope,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
): void => {
  for (const j of Object.values(joints)) {
    if (j.parent !== null && !joints[j.parent])
      s.issue(
        j.span,
        'asset.missing-joint-parent',
        `Rig joint "${j.id}" names a missing parent "${j.parent}".`,
      );
    validateJointMirror(s, j, joints);
  }
  if (Object.values(joints).filter((j) => j.parent === null).length !== 1)
    s.issue(
      decl.span,
      'asset.rig-root',
      'A rig contract requires exactly one semantic root joint.',
    );
  checkGraphAcyclic(
    Object.keys(joints),
    (id) => (joints[id]?.parent ? [joints[id]!.parent!] : []),
    (id) =>
      s.issue(
        joints[id]?.span ?? decl.span,
        'asset.rig-cycle',
        'Rig joint parents must form an acyclic tree.',
      ),
  );
};

const buildRigIkLimb = (
  s: LowerScope,
  ik: AssetRigContractDecl['ikLimbs'][number],
  joints: TypedRigContract['joints'],
  onlyChildren: ReadonlyMap<string, string | null>,
): TypedRigIkLimb | null => {
  const [upper, lower] = [ik.chain[0].segments[0] ?? '', ik.chain[1].segments[0] ?? ''];
  if (upper === lower || !joints[upper] || joints[lower]?.parent !== upper)
    return s.fail(
      ik.span,
      'asset.missing-ik-joint',
      `IK limb "${ik.id}" requires "${lower}" to be a direct child of "${upper}".`,
    );
  const endEffector =
    ik.endEffector === null ? onlyChildren.get(lower) : ik.endEffector.segments[0];
  if (
    !endEffector ||
    endEffector === upper ||
    endEffector === lower ||
    joints[endEffector]?.parent !== lower
  )
    return s.fail(
      ik.span,
      'asset.missing-ik-joint',
      `IK limb "${ik.id}" requires a distinct end_effector directly under "${lower}". Specify it unless that joint has exactly one child.`,
    );
  return {
    id: ik.id,
    chain: [upper, lower],
    endEffector,
    pole: ik.pole ? (s.vec3(ik.pole, 'vec3<ratio>') ?? [0, 0, -1]) : [0, 0, -1],
    ground: ik.ground ? s.scalar(ik.ground, 'unit') : null,
    mirror: ik.mirror?.segments[0] ?? null,
    span: ik.span,
  };
};

const dupRig = (noun: string) => (id: string) => `Rig ${noun} "${id}" is declared more than once.`;

const buildRigJoint = (
  s: LowerScope,
  handedness: AssetRigContractDecl['handedness'],
  j: AssetRigContractDecl['joints'][number],
): TypedRigContract['joints'][string] | null => {
  const jf = s.frame(j.frame, handedness, j.span);
  const parent = readLocalJointRef(
    s,
    j.parent,
    'asset.invalid-joint-parent',
    'Rig joint parents are local semantic joint names.',
  );
  const mirror = readLocalJointRef(
    s,
    j.mirror,
    'asset.invalid-joint-mirror',
    'Rig mirror pairs are local semantic joint names.',
  );
  if (new Set(j.channels).size !== j.channels.length)
    s.issue(
      j.span,
      'asset.duplicate-joint-channel',
      'A rig joint cannot declare the same transform channel twice.',
    );
  const limits = readJointLimits(s, j.limits);
  return jf
    ? {
        id: j.id,
        parent,
        ...jointBinding(j),
        frame: jf,
        channels: [...j.channels],
        mirror,
        limits,
        span: j.span,
      }
    : null;
};

const buildRigSocket = (
  s: LowerScope,
  sk: AssetRigContractDecl['sockets'][number],
  joints: TypedRigContract['joints'],
) => {
  const res = s.resolveIn(
    sk.contract,
    'socket-contract',
    s.tables.socketContracts,
    'Resolved socket contract is missing from the typed HIR index.',
  );
  const joint = sk.joint.segments.length === 1 ? sk.joint.segments[0]! : '';
  if (sk.joint.segments.length !== 1 || !joints[joint])
    s.issue(
      sk.joint.span,
      'asset.missing-socket-joint',
      'Rig sockets must bind one local semantic joint.',
    );
  if (!res) return null;
  const lf = s.frame(sk.frame, res.value.handedness, sk.span);
  return lf && joint
    ? { contract: res.entry.symbol, joint, capacity: sk.capacity, frame: lf, span: sk.span }
    : null;
};

const buildRigChain = (
  s: LowerScope,
  ch: AssetRigContractDecl['chains'][number],
  joints: TypedRigContract['joints'],
) => {
  const ids: string[] = [];
  for (const ref of ch.joints) {
    const id = ref.segments.length === 1 ? ref.segments[0]! : '';
    if (!id || !joints[id])
      s.issue(
        ref.span,
        'asset.missing-chain-joint',
        `Chain "${ch.id}" references missing joint "${id}".`,
      );
    else ids.push(id);
  }
  return { id: ch.id, joints: ids, span: ch.span };
};

const buildRigAnchor = (
  s: LowerScope,
  a: AssetRigContractDecl['anchors'][number],
  joints: TypedRigContract['joints'],
) => {
  const joint = a.joint.segments[0] ?? '';
  if (!joints[joint])
    return s.fail(
      a.joint.span,
      'asset.missing-anchor-joint',
      `Rig anchor "${a.id}" references missing joint "${joint}".`,
    );
  return {
    id: a.id,
    ...(a.role && { role: a.role }),
    joint,
    offset: a.offset
      ? (s.vec3(a.offset, 'vec3<unit>') ?? ([0, 0, 0] as const))
      : ([0, 0, 0] as const),
    span: a.span,
  };
};

const buildRigContract = (s: LowerScope, entry: AssemblyEntry): TypedRigContract | null => {
  const decl = entry.declaration as AssetRigContractDecl;
  const frame = s.frame(decl.frame, decl.handedness, decl.span);
  const joints = collectRecord(s, decl.joints, 'asset.duplicate-joint', dupRig('joint'), (j) =>
    buildRigJoint(s, decl.handedness, j),
  );
  validateRigJoints(s, decl, joints);
  const sockets = collectRecord(s, decl.sockets, 'asset.duplicate-socket', dupRig('socket'), (sk) =>
    buildRigSocket(s, sk, joints),
  );
  const chains = collectRecord(s, decl.chains, 'asset.duplicate-chain', dupRig('chain'), (ch) =>
    buildRigChain(s, ch, joints),
  );
  const onlyChildren = new Map<string, string | null>();
  if (decl.ikLimbs.length)
    for (const { id, parent } of Object.values(joints))
      if (parent !== null) onlyChildren.set(parent, onlyChildren.has(parent) ? null : id);
  const ikLimbs = collectRecord(
    s,
    decl.ikLimbs,
    'asset.duplicate-ik-limb',
    dupRig('ik_limb'),
    (ik) => buildRigIkLimb(s, ik, joints, onlyChildren),
  );
  const anchors = collectRecord(s, decl.anchors, 'asset.duplicate-anchor', dupRig('anchor'), (a) =>
    buildRigAnchor(s, a, joints),
  );
  return frame
    ? {
        symbol: entry.symbol,
        frame,
        handedness: decl.handedness,
        joints,
        sockets,
        chains,
        ikLimbs,
        anchors,
        span: decl.span,
      }
    : null;
};

const buildSkeleton = (s: LowerScope, entry: AssemblyEntry): TypedSkeleton | null => {
  const decl = entry.declaration as AssetSkeletonDecl;
  const resolved = s.resolveIn(
    decl.implements,
    'rig-contract',
    s.tables.rigs,
    'Resolved rig contract is missing from the typed HIR index.',
  );
  if (!resolved) return null;
  const rig = resolved.value;
  const binds = nullRecord<TypedFrame>();
  for (const b of decl.binds) {
    if (binds[b.joint] !== undefined)
      s.issue(
        b.span,
        'asset.duplicate-skeleton-bind',
        `Skeleton joint "${b.joint}" is bound more than once.`,
      );
    if (!rig.joints[b.joint]) {
      s.issue(
        b.span,
        'asset.unknown-skeleton-joint',
        `Skeleton binds a joint outside rig "${b.joint}".`,
      );
      continue;
    }
    const frame = s.frame(b.frame, rig.handedness, b.span, b.parentOrigin);
    if (frame) binds[b.joint] = frame;
  }
  for (const joint of Object.keys(rig.joints))
    if (!binds[joint])
      s.issue(
        decl.span,
        'asset.missing-skeleton-bind',
        `Skeleton must implement semantic joint "${joint}" exactly once.`,
      );
  return { symbol: entry.symbol, rig: rig.symbol, binds, span: decl.span };
};

// ── Styles, surface contracts & concrete surfaces ────────────────────────────────────────────

type ChartStatements = ChartBody['statements'];
type StyleAlgorithm = ChartBody['removals'][number];
interface StyleBody {
  readonly statements: ChartStatements;
  readonly patterns: ReadonlySet<StyleAlgorithm>;
  readonly weight: number;
}
interface ChartResolver {
  readonly resolve: (state: AssemblyState, chart: SourceChart) => ProgramTextureChart;
  readonly stylePath: AssetUnloweredTextureSource['stylePath'];
}

const stmtWeight = (s: ProgramChartStatement): number =>
  s.kind === 'face'
    ? s.statements.reduce((sum, c) => sum + stmtWeight(c), 1)
    : s.kind === 'pattern' || s.kind === 'stamp'
      ? 1 + s.properties.length
      : s.kind === 'mask' && s.source.kind === 'inline'
        ? 1 + s.source.shapes.length
        : 1;

const stmtKey = (s: ProgramChartStatement) =>
  s.kind === 'property'
    ? s.name
    : s.kind === 'pattern'
      ? s.algorithm
      : s.kind === 'face'
        ? s.direction
        : s.kind === 'mask'
          ? 'mask'
          : s;

const applyInheritedStmt = (
  inh: ProgramChartStatement,
  removals: ReadonlySet<StyleAlgorithm> | null,
  overrides: ReadonlyMap<ReturnType<typeof stmtKey>, ProgramChartStatement>,
  replaced: Set<ReturnType<typeof stmtKey>>,
  result: ProgramChartStatement[],
): void => {
  if (inh.kind === 'pattern' && removals?.has(inh.algorithm)) return;
  const id = stmtKey(inh);
  const next = overrides.get(id);
  if (next?.kind === 'mask') return;
  if (!next) result.push(inh);
  else if (!replaced.has(id)) {
    result.push(next);
    replaced.add(id);
  }
};

const mergeStyleBody = (
  base: StyleBody,
  body: ChartBody,
  charge: (count: number) => void,
): ChartStatements => {
  if (!base.statements.length) return body.statements;
  const removals = body.removals.length ? new Set(body.removals) : null;
  if (!body.statements.length && !(removals && [...removals].some((a) => base.patterns.has(a))))
    return base.statements;
  charge(base.weight + body.statements.length);
  const overrides = new Map(body.statements.map((s) => [stmtKey(s), s]));
  const result: ProgramChartStatement[] = [];
  const replaced = new Set<ReturnType<typeof stmtKey>>();
  for (const inh of base.statements) applyInheritedStmt(inh, removals, overrides, replaced, result);
  for (const own of body.statements) if (!replaced.has(stmtKey(own))) result.push(own);
  return result;
};

const indexExprSpans = (
  sources: WeakMap<SourceSpan, string>,
  path: string,
  expr: ProgramExpr,
): void => {
  sources.set(expr.span, path);
  for (const child of exprChildren(expr)) indexExprSpans(sources, path, child);
};

const indexStyleSources = (
  sources: WeakMap<SourceSpan, string>,
  path: string,
  stmts: readonly ProgramChartStatement[],
): void => {
  for (const item of stmts) {
    sources.set(item.span, path);
    if (item.kind === 'property') indexExprSpans(sources, path, item.value);
    else if (item.kind === 'face') indexStyleSources(sources, path, item.statements);
    else if (item.kind === 'pattern' || item.kind === 'stamp') {
      for (const p of item.properties) {
        sources.set(p.span, path);
        indexExprSpans(sources, path, p.value);
      }
    }
  }
};

const bindBodyMasks = (
  context: AssemblyContext,
  state: AssemblyState,
  body: ChartBody,
): ChartBody => {
  let statements: ProgramChartStatement[] | undefined;
  let maskCount = 0;
  body.statements.forEach((stmt, index) => {
    if (stmt.kind !== 'mask') return;
    if (++maskCount === 2)
      context.issue(
        state.path,
        stmt.span,
        'asset.chart-coverage-mismatch',
        'A chart or style may declare a mask only once.',
      );
    if (stmt.source.kind === 'inline') return;
    const decl = context.resolve(state, stmt.source, 'mask')?.declaration;
    if (decl?.kind !== 'mask') return;
    statements ??= body.statements.slice();
    statements[index] = { ...stmt, source: { kind: 'inline' as const, shapes: decl.shapes } };
  });
  return statements ? { ...body, statements } : body;
};

const buildStyleBody = (statements: ChartStatements): StyleBody => {
  let weight = 0;
  const patterns = new Set<StyleAlgorithm>();
  for (const s of statements) {
    weight += stmtWeight(s);
    if (s.kind === 'pattern') patterns.add(s.algorithm);
  }
  return { statements, patterns, weight };
};

type ResolvedStyle = StyleBody & { readonly depth: number };

const visitStyleEntry = (
  entry: AssemblyEntry,
  context: AssemblyContext,
  states: ReadonlyMap<string, AssemblyState>,
  sources: WeakMap<SourceSpan, string>,
  cache: Map<AssemblyEntry, ResolvedStyle>,
  active: Set<AssemblyEntry>,
): ResolvedStyle | null => {
  const style = entry.declaration;
  if (style.kind !== 'style') return null;
  if (active.has(entry)) {
    context.issue(
      entry.path,
      style.span,
      'asset.style-cycle',
      'Style inheritance contains a cycle.',
    );
    return null;
  }
  const cached = cache.get(entry);
  if (cached) return cached;
  if (active.size >= 3) {
    context.issue(
      entry.path,
      style.span,
      'asset.style-depth',
      'Style inheritance allows at most three levels.',
    );
    return null;
  }
  active.add(entry);
  const state = states.get(entry.symbol.modulePath)!;
  const target = style.parent && context.resolve(state, style.parent, 'style');
  const parent = target ? visitStyleEntry(target, context, states, sources, cache, active) : null;
  active.delete(entry);
  const depth = (parent?.depth ?? 0) + 1;
  if (depth > 3)
    context.issue(
      entry.path,
      style.span,
      'asset.style-depth',
      'Style inheritance allows at most three levels.',
    );
  const body = bindBodyMasks(context, state, style);
  indexStyleSources(sources, entry.path, body.statements);
  const statements = parent
    ? mergeStyleBody(parent, body, (c) => context.chargeTree(entry.path, style.span, c))
    : body.statements;
  const resolved =
    parent?.statements === statements
      ? { ...parent, depth }
      : { ...buildStyleBody(statements), depth };
  cache.set(entry, resolved);
  return resolved;
};

const resolveStyles = (
  context: AssemblyContext,
  states: ReadonlyMap<string, AssemblyState>,
  styles: readonly { entry: AssemblyEntry }[],
): ChartResolver => {
  const sources = new WeakMap<SourceSpan, string>();
  const cache = new Map<AssemblyEntry, ResolvedStyle>();
  const active = new Set<AssemblyEntry>();
  for (const { entry } of styles) visitStyleEntry(entry, context, states, sources, cache, active);
  return {
    stylePath: sources.get.bind(sources),
    resolve: (state, chart) => {
      const body = bindBodyMasks(context, state, chart);
      const entry = chart.parent && context.resolve(state, chart.parent, 'style');
      const base = entry ? cache.get(entry) : undefined;
      const charge = (count: number) => context.chargeTree(state.path, chart.span, count);
      const statements = base ? mergeStyleBody(base, body, charge) : body.statements;
      if (base && statements === base.statements) charge(base.weight);
      if (base && chart.layout === 'flat' && statements.some((s) => s.kind === 'face'))
        context.issue(
          state.path,
          chart.span,
          'asset.invalid-scope',
          'Flat charts cannot inherit face scopes.',
        );
      return { kind: 'chart', id: chart.id, span: chart.span, layout: chart.layout, statements };
    },
  };
};

const readPositiveTexel = (s: LowerScope, expr: ProgramExpr): AssetTexelValue | null => {
  const value = s.eval(expr, 'texel');
  return value?.kind === 'number' &&
    value.type === 'texel' &&
    value.value.denominator === 1n &&
    value.value.numerator > 0n
    ? (value as AssetTexelValue)
    : s.fail(
        expr.span,
        'asset.invalid-size',
        'Atlas and chart dimensions require positive integral texel values.',
      );
};

const buildSurfaceContract = (
  s: LowerScope,
  entry: AssemblyEntry,
  decl: AssetSurfaceContractDecl,
): TypedSurfaceContract | null => {
  if (decl.material === null)
    s.issue(decl.span, 'asset.missing-material', 'Surface contracts require an explicit material.');
  const charts = collectRecord(
    s,
    decl.charts,
    'asset.duplicate-chart',
    (id) => `Surface chart "${id}" is declared more than once.`,
    (chart) => {
      let width: AssetTexelValue | null = null;
      let height: AssetTexelValue | null = null;
      if (chart.size !== null) {
        if (chart.size.kind !== 'vector' || chart.size.values.length !== 2)
          return s.fail(
            chart.span,
            'asset.invalid-size',
            'Chart size requires (width, height) in pixels.',
          );
        [width, height] = [
          readPositiveTexel(s, chart.size.values[0]!),
          readPositiveTexel(s, chart.size.values[1]!),
        ];
        if (!width || !height) return null;
      }
      return {
        id: chart.id,
        layout: chart.layout,
        width,
        height,
        coverage: chart.coverage,
        span: chart.span,
      };
    },
  );
  return decl.material === null
    ? null
    : { symbol: entry.symbol, charts, material: decl.material, span: decl.span };
};

const readStaticTexelInt = (expr: ProgramExpr): bigint | null => {
  if (expr.kind === 'unary') {
    const val = readStaticTexelInt(expr.operand);
    return val === null ? null : expr.operator === '-' ? -val : val;
  }
  if (expr.kind !== 'number' || expr.unit !== 'texel' || expr.denominator === 0n) return null;
  const [n, d] =
    expr.denominator < 0n
      ? [-expr.numerator, -expr.denominator]
      : [expr.numerator, expr.denominator];
  return n % d === 0n ? n / d : null;
};

type SurfaceIssue = (span: SourceSpan, code: string, message: string) => void;
interface SurfaceChartInfo {
  layout: ProgramTextureChart['layout'];
  maskSpan: SourceSpan | null;
  origin: readonly [bigint, bigint] | null;
  originSpan: SourceSpan;
  span: SourceSpan;
}

const validateConcreteChart = (
  chart: TypedChartAbi,
  c: SurfaceChartInfo | undefined,
  fallbackSpan: SourceSpan,
  issue: SurfaceIssue,
): void => {
  if (!c)
    return issue(
      fallbackSpan,
      'asset.missing-chart',
      `Surface texture is missing ABI chart "${chart.id}".`,
    );
  if (c.layout !== chart.layout)
    issue(
      c.span,
      'asset.chart-layout-mismatch',
      `Surface chart "${chart.id}" has the wrong layout.`,
    );
  if (c.origin && (c.origin[0] < 0n || c.origin[1] < 0n))
    issue(
      c.originSpan,
      'asset.chart-out-of-bounds',
      `Surface chart "${chart.id}" lies outside its texture atlas.`,
    );
  if (chart.coverage === 'binary' && !c.maskSpan)
    issue(
      c.span,
      'asset.missing-coverage',
      `Binary chart "${chart.id}" requires an explicit mask.`,
    );
  if (c.maskSpan && c.layout !== 'flat')
    issue(c.maskSpan, 'asset.chart-coverage-mismatch', 'Only flat charts can use masks.');
  if (chart.coverage === 'opaque' && c.maskSpan)
    issue(
      c.maskSpan,
      'asset.chart-coverage-mismatch',
      `Opaque chart "${chart.id}" cannot declare transparent coverage.`,
    );
};

const readChartOrigin = (stmt: ProgramTextureChart, issue: SurfaceIssue) => {
  const atProp =
    stmt.statements.find((e): e is ProgramProperty => e.kind === 'property' && e.name === 'at') ??
    null;
  const originSpan = atProp?.span ?? stmt.span;
  if (!atProp) return { origin: null, originSpan };
  let origin: readonly [bigint, bigint] | null = null;
  if (atProp.value.kind === 'vector' && atProp.value.values.length === 2) {
    const [x, y] = [
      readStaticTexelInt(atProp.value.values[0]!),
      readStaticTexelInt(atProp.value.values[1]!),
    ];
    if (x !== null && y !== null) origin = [x, y];
  }
  if (!origin)
    issue(
      originSpan,
      'asset.invalid-chart-origin',
      'Surface chart origins require exactly two integral texel coordinates.',
    );
  return { origin, originSpan };
};

const collectConcreteCharts = (
  texture: AssetUnloweredTextureSource['payload'] | null,
  issue: SurfaceIssue,
): Map<string, SurfaceChartInfo> => {
  const charts = new Map<string, SurfaceChartInfo>();
  for (const stmt of texture?.statements ?? []) {
    if (stmt.kind !== 'chart') continue;
    if (charts.has(stmt.id))
      issue(
        stmt.span,
        'asset.duplicate-chart',
        `Surface texture chart "${stmt.id}" is declared more than once.`,
      );
    charts.set(stmt.id, {
      layout: stmt.layout,
      maskSpan: stmt.statements.find((c) => c.kind === 'mask')?.span ?? null,
      ...readChartOrigin(stmt, issue),
      span: stmt.span,
    });
  }
  return charts;
};

const validateConcreteSurfaceCharts = (
  source: AssetUnloweredTextureSource | null,
  def: TypedSurfaceContract,
  ownerSpan: SourceSpan,
  issue: SurfaceIssue,
): void => {
  const texture = source?.payload ?? null;
  if (!texture)
    issue(
      ownerSpan,
      'asset.missing-surface-texture',
      'A concrete surface must directly own an explicit texture payload.',
    );
  const charts = collectConcreteCharts(texture, issue);
  for (const chart of Object.values(def.charts))
    validateConcreteChart(chart, charts.get(chart.id), source?.span ?? ownerSpan, issue);
  for (const [id, c] of charts)
    if (!def.charts[id])
      issue(
        c.span,
        'asset.unknown-chart',
        `Surface texture declares chart "${id}" outside its ABI.`,
      );
  if (texture && texture.statements.length === 0)
    issue(texture.span, 'asset.missing-chart', 'Surface texture must contain its ABI charts.');
};

const resolveStampDecl = (
  s: LowerScope,
  stamp: ProgramTextureStampDecl,
): ProgramTextureStampDecl => {
  if (stamp.source.kind === 'inline') return stamp;
  const { target, args } = stamp.source;
  const tpl = s.resolve(target, 'stamp')?.declaration;
  if (tpl?.kind !== 'stamp') return stamp;
  if (args.length !== tpl.parameters.length) {
    s.issue(
      stamp.span,
      'asset.stamp-arity',
      `Expected ${tpl.parameters.length} stamp color arguments.`,
    );
    return stamp;
  }
  const roles = new Map(tpl.parameters.map((key, i) => [key, args[i]!]));
  const layers = tpl.body.layers.map((l) => ({
    ...l,
    fill: roles.get(l.fill.value) ?? { ...l.fill, span: target.span },
  }));
  return { ...stamp, source: { ...tpl.body, layers } };
};

const buildTextureSource = (
  s: LowerScope,
  decl: AssetSurfaceDecl,
  resolveChart: ChartResolver,
): AssetUnloweredTextureSource | null => {
  if (decl.texture === null) return null;
  const statements = decl.texture.statements.map((item) =>
    item.kind === 'stamp-decl'
      ? resolveStampDecl(s, item)
      : item.kind === 'chart'
        ? resolveChart.resolve(s.state, item)
        : item,
  );
  return {
    kind: 'unlowered-texture-source',
    stylePath: resolveChart.stylePath,
    payload: { ...decl.texture, statements },
    span: decl.texture.span,
  };
};

const inferSurfaceContract = (
  s: LowerScope,
  entry: AssemblyEntry,
  decl: AssetSurfaceDecl,
  textureSource: AssetUnloweredTextureSource | null,
): TypedSurfaceContract | null =>
  buildSurfaceContract(s, entry, {
    ...decl,
    kind: 'surface-contract',
    charts: (textureSource?.payload.statements ?? [])
      .filter((st) => st.kind === 'chart')
      .map((ch) => ({
        kind: 'chart-abi',
        id: ch.id,
        layout: ch.layout,
        size: null,
        coverage: ch.statements.some((st) => st.kind === 'mask') ? 'binary' : 'opaque',
        span: ch.span,
      })),
  });

const buildSurface = (
  s: LowerScope,
  entry: AssemblyEntry,
  resolveChart: ChartResolver,
): TypedSurface | null => {
  const decl = entry.declaration as AssetSurfaceDecl;
  const contractEntry =
    decl.contract === null ? entry : s.resolve(decl.contract, 'surface-contract');
  if (!contractEntry) return null;
  const textureSource = buildTextureSource(s, decl, resolveChart);
  const contract =
    decl.contract === null
      ? inferSurfaceContract(s, entry, decl, textureSource)
      : s.tables.surfaceContracts[contractEntry.symbol.key];
  if (!contract) return null;
  if (decl.contract === null) s.tables.surfaceContracts[entry.symbol.key] = contract;
  if (decl.material === null || decl.material !== contract.material)
    s.issue(
      decl.span,
      'asset.material-mismatch',
      'A concrete surface must explicitly use its contract material.',
    );
  const styleIssue = withStyleSources(textureSource, s.context.issue);
  validateConcreteSurfaceCharts(textureSource, contract, decl.span, (span, code, msg) =>
    styleIssue(s.path, span, code, msg),
  );
  return {
    symbol: entry.symbol,
    contract: contract.symbol,
    textureSource,
    material: decl.material ?? contract.material,
    ...(decl.materialProperties !== undefined
      ? { materialProperties: decl.materialProperties }
      : {}),
    span: decl.span,
  };
};

// ── Component geometry compilation & component builder ───────────────────────────────────────

interface GeometryCompileContext {
  readonly s: LowerScope;
  readonly environment: AssetExpressionTypeEnvironment;
  readonly surfaceChart: (port: string, chart: string) => boolean;
}

const FACE_DIRECTIONS = new Set(['north', 'south', 'east', 'west', 'up', 'down']);
const CHILD_RULES: Readonly<Record<string, readonly [ReadonlySet<string>, string]>> = {
  bone: [
    new Set(['bone', 'cube', 'plane', 'taper', 'wedge', 'cylinder', 'expression_slot', 'locator']),
    'Bones may contain only bone, cube, plane, taper, wedge, cylinder, expression_slot, or locator children.',
  ],
  cube: [new Set(['face']), 'Cubes may contain only direct face children.'],
};
const EMPTY_CHILD_RULE: readonly [ReadonlySet<string>, string] = [
  new Set<string>(),
  'Plane, locator, and face nodes cannot contain geometry children.',
];
const COMPETING_BONE_PROPS = new Set([
  'parent',
  'at',
  'offset',
  'rotate',
  'pivot',
  'visible',
  'scale',
]);

const parseSlotVariantParts = (val: ProgramExpr): readonly [string, string] | null => {
  if (val.kind === 'member' && val.object.kind === 'name') return [val.object.value, val.member];
  if (val.kind !== 'name' || !val.value.includes('.')) return null;
  const segs = val.value.split('.');
  return segs.length === 2 && segs[0] && segs[1] ? [segs[0], segs[1]] : null;
};

const compileSlotVariant = (
  prop: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): boolean => {
  const parts = parseSlotVariantParts(prop.value);
  if (!parts) {
    ctx.s.issue(
      prop.value.span,
      'asset.surface-chart-binding',
      `Expression variant "${prop.name}" requires <surface_port>.<chart>.`,
    );
    return false;
  }
  if (!ctx.surfaceChart(parts[0], parts[1])) {
    ctx.s.issue(
      prop.value.span,
      'asset.surface-chart-binding',
      `Expression variant "${prop.name}" references unknown surface chart "${parts[0]}.${parts[1]}".`,
    );
    return false;
  }
  typed.push({
    kind: 'typed-geometry-expr-variant',
    variant: prop.name,
    surfacePort: parts[0],
    chart: parts[1],
    span: prop.span,
  });
  return true;
};

const compileMirrorProp = (
  stmt: AssetGeometryBlock,
  prop: AssetGeometryProperty,
  role: string,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  if (role !== 'primitive')
    return ctx.s.issue(
      prop.span,
      'asset.invalid-geometry-property',
      'Property "mirror_x" is allowed only on geometric surface primitives.',
    );
  if (prop.value.kind !== 'name' || !prop.value.value || prop.value.value === stmt.id)
    return ctx.s.issue(
      prop.value.span,
      'asset.invalid-mirror-target',
      'mirror_x must name a distinct sibling geometry node identifier.',
    );
  typed.push({ kind: 'typed-geometry-mirror', targetId: prop.value.value, span: prop.span });
};

const compileGeomOption = (
  option: NonNullable<(typeof geometryKinds)[keyof typeof geometryKinds]['option']>,
  prop: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  if (prop.value.kind !== 'name' || !option.allowed.includes(prop.value.value))
    return ctx.s.issue(
      prop.value.span,
      'asset.invalid-geometry-property',
      `Property "${prop.name}" must be one of ${option.allowed.join(', ')}.`,
      docsHint('model'),
      prop.value.kind === 'name' ? choices(prop.value.value, option.allowed) : undefined,
    );
  typed.push({
    kind: 'typed-geometry-option',
    name: option.name,
    value: prop.value.value,
    span: prop.span,
  });
};

const compileGeomProperty = (
  stmt: AssetGeometryBlock,
  prop: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): boolean => {
  const { fields, role, option } = geometryKinds[stmt.keyword];
  if (prop.name === 'mirror_x') return (compileMirrorProp(stmt, prop, role, ctx, typed), false);
  if (option?.name === prop.name) return (compileGeomOption(option, prop, ctx, typed), false);
  if (role === 'slot' && isSlotVariant(prop.name)) return compileSlotVariant(prop, ctx, typed);
  const expected = Object.hasOwn(fields, prop.name) ? fields[prop.name] : undefined;
  if (expected === undefined) {
    const allowed = [
      ...Object.keys(fields),
      ...(role === 'primitive' ? ['mirror_x'] : []),
      ...(option ? [option.name] : []),
    ];
    ctx.s.issue(
      prop.span,
      'asset.invalid-geometry-property',
      `Property "${prop.name}" is not allowed on a ${stmt.keyword}.`,
      docsHint('model'),
      choices(prop.name, allowed),
    );
    return false;
  }
  const res = checkAssetExpression(prop.value, ctx.environment, expected);
  if (res.ok)
    typed.push({
      kind: 'typed-geometry-property',
      name: prop.name,
      type: expected,
      expression: prop.value,
      span: prop.span,
    });
  else reportValueDiags(res.diagnostics, ctx.s.path, ctx.s.context.issue);
  return false;
};

const compileGeomBlock = (
  statement: AssetGeometryBlock,
  ctx: GeometryCompileContext,
): TypedGeometryBlock => {
  const typed: TypedGeometryStatement[] = [];
  const surfaces: AssetGeometrySurfaceBind[] = [];
  const children: AssetGeometryBlock[] = [];
  const names = new Set<string>();
  let variantCount = 0;
  for (const child of statement.statements) {
    if (child.kind === 'geometry-surface-bind') surfaces.push(child);
    else if (child.kind === 'geometry-block') children.push(child);
    else {
      ctx.s.unique(
        names,
        child.name,
        child.span,
        'asset.duplicate-geometry-property',
        `Geometry property "${child.name}" is declared more than once.`,
      );
      if (compileGeomProperty(statement, child, ctx, typed)) variantCount += 1;
    }
  }
  const spec = geometryKinds[statement.keyword];
  if (spec.role === 'slot' && variantCount === 0)
    ctx.s.issue(
      statement.span,
      'asset.missing-geometry-property',
      'expression_slot requires at least one variant = surface.chart assignment.',
    );
  for (const req of spec.required)
    if (!names.has(req))
      ctx.s.issue(
        statement.span,
        'asset.missing-geometry-property',
        `A ${statement.keyword} requires an explicit "${req}" property.`,
      );
  compileGeomSurfacesAndChildren(
    statement,
    spec.role === 'primitive',
    surfaces,
    children,
    ctx,
    typed,
  );
  return {
    kind: 'typed-geometry-block',
    keyword: statement.keyword,
    id: statement.id,
    statements: typed,
    span: statement.span,
  };
};

const compileGeomSurfaces = (
  statement: AssetGeometryBlock,
  owner: boolean,
  surfaces: readonly AssetGeometrySurfaceBind[],
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  if (surfaces.length > 0 && !owner)
    ctx.s.issue(
      surfaces[0]!.span,
      'asset.surface-chart-binding',
      `${statement.keyword} cannot own a surface chart binding.`,
    );
  if (owner && surfaces.length !== 1)
    ctx.s.issue(
      statement.span,
      'asset.surface-chart-binding',
      `${statement.keyword} requires exactly one typed surface chart binding.`,
    );
  for (const sf of surfaces) {
    if (!ctx.surfaceChart(sf.surfacePort, sf.chart))
      ctx.s.issue(
        sf.span,
        'asset.surface-chart-binding',
        'Geometry chart binding must name a chart in a required surface contract.',
      );
    typed.push({
      kind: 'typed-geometry-surface-bind',
      surfacePort: sf.surfacePort,
      chart: sf.chart,
      span: sf.span,
    });
  }
};

const compileGeomSurfacesAndChildren = (
  statement: AssetGeometryBlock,
  owner: boolean,
  surfaces: readonly AssetGeometrySurfaceBind[],
  children: readonly AssetGeometryBlock[],
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  compileGeomSurfaces(statement, owner, surfaces, ctx, typed);
  const [allowed, msg] = CHILD_RULES[statement.keyword] ?? EMPTY_CHILD_RULE;
  const faceNames = new Set<string>();
  for (const child of children) {
    if (!allowed.has(child.keyword)) {
      ctx.s.issue(child.span, 'asset.invalid-geometry-scope', msg);
      continue;
    }
    if (statement.keyword === 'cube') {
      if (!FACE_DIRECTIONS.has(child.id))
        ctx.s.issue(
          child.span,
          'asset.invalid-geometry-face',
          'Cube faces must use a canonical face direction.',
        );
      ctx.s.unique(
        faceNames,
        child.id,
        child.span,
        'asset.duplicate-geometry-face',
        'Cube face directions must be unique.',
      );
    }
    typed.push(compileGeomBlock(child, ctx));
  }
};

const checkBoundBoneProps = (s: LowerScope, stmt: TypedGeometryBlock): void => {
  for (const child of stmt.statements)
    if (child.kind === 'typed-geometry-property' && COMPETING_BONE_PROPS.has(child.name))
      s.issue(
        child.span,
        'asset.bound-bone-transform',
        'A geometry bone bound to a semantic joint cannot author a competing transform property.',
      );
};

const walkGeometryHierarchy = (
  s: LowerScope,
  nodes: readonly TypedGeometryStatement[],
  isRoot: boolean,
  bones: Set<string>,
  boundBones: ReadonlySet<string>,
  anchorBone: string | null,
): void => {
  for (const stmt of nodes) {
    s.context.chargeTree(s.path, stmt.span, 1);
    if (stmt.kind !== 'typed-geometry-block') continue;
    const isBound = stmt.keyword === 'bone' && (boundBones.has(stmt.id) || anchorBone === stmt.id);
    if (isRoot && !isBound)
      s.issue(
        stmt.span,
        'asset.unanchored-geometry',
        'Every geometry root must descend from its placement authority.',
      );
    if (stmt.keyword === 'bone')
      s.unique(
        bones,
        stmt.id,
        stmt.span,
        'asset.duplicate-geometry-bone',
        `Geometry bone "${stmt.id}" is declared more than once.`,
      );
    if (isBound) checkBoundBoneProps(s, stmt);
    walkGeometryHierarchy(s, stmt.statements, false, bones, boundBones, anchorBone);
  }
};

const buildComponentPorts = (s: LowerScope, decl: AssetComponentDecl) => {
  const ports: TypedPort[] = [];
  const portsById = new Map<string, TypedPort>();
  for (const port of decl.ports) {
    if (portsById.has(port.id))
      s.issue(
        port.span,
        'asset.duplicate-port',
        `Component port "${port.id}" is declared more than once.`,
      );
    const expectedKind: AssetSymbolKind | undefined =
      port.domain === 'surface'
        ? undefined
        : port.domain === 'rig'
          ? 'rig-contract'
          : 'socket-contract';
    const target = s.resolve(port.type, expectedKind);
    if (
      port.domain === 'surface' &&
      target &&
      target.declaration.kind !== 'surface-contract' &&
      !(target.declaration.kind === 'surface' && target.declaration.contract === null)
    ) {
      s.issue(
        port.span,
        'asset.symbol-kind',
        'Expected a shared contract or a surface with an inferred contract.',
      );
      continue;
    }
    if (!target) continue;
    const typed: TypedPort = {
      direction: port.direction,
      domain: port.domain,
      id: port.id,
      type: target.symbol,
      capacity: port.capacity,
      span: port.span,
    };
    ports.push(typed);
    portsById.set(port.id, typed);
  }
  return { ports, portsById };
};

const buildJointBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  rigBound: boolean,
  requiredRig: readonly TypedPort[],
) => {
  const jointBindings: TypedJointBinding[] = [];
  const boundBones = new Set<string>();
  const boundJoints = new Set<string>();
  const rig = requiredRig.length === 1 ? s.tables.rigs[requiredRig[0]!.type.key] : undefined;
  for (const b of decl.jointBindings) {
    if (!rigBound || !rig) {
      s.issue(
        b.span,
        'asset.component-placement',
        'Only a rig-bound component may bind semantic joints.',
      );
      continue;
    }
    const [port, joint, extra] = b.rigJoint.segments;
    if (extra !== undefined || port !== requiredRig[0]?.id || !joint || !rig.joints[joint]) {
      s.issue(
        b.span,
        'asset.invalid-joint-binding',
        'A component joint binding must name its required rig port and a declared semantic joint.',
      );
      continue;
    }
    if (boundBones.has(b.geometryBone) || boundJoints.has(joint))
      s.issue(
        b.span,
        'asset.duplicate-joint-binding',
        'Geometry bones and semantic joints bind at most once per component.',
      );
    boundBones.add(b.geometryBone);
    boundJoints.add(joint);
    jointBindings.push({ geometryBone: b.geometryBone, rigJoint: joint, span: b.span });
  }
  if (rigBound && jointBindings.length === 0)
    s.issue(
      decl.span,
      'asset.component-placement',
      'A rig-bound component requires at least one semantic joint binding.',
    );
  return { jointBindings, boundBones };
};

const buildSocketBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
) => {
  const socketBindings: TypedSocketBinding[] = [];
  const endpoints = new Set<string>();
  for (const b of decl.socketBindings) {
    const port = portsById.get(b.port);
    const contract =
      port?.domain === 'socket' ? s.tables.socketContracts[port.type.key] : undefined;
    if (port?.domain !== 'socket' || !contract) {
      s.issue(
        b.span,
        'asset.invalid-socket-binding',
        'A component socket binding must name one declared socket port.',
      );
      continue;
    }
    s.unique(
      endpoints,
      b.port,
      b.span,
      'asset.duplicate-socket-binding',
      `Socket port "${b.port}" is bound more than once.`,
    );
    const frame = s.frame(b.frame, contract.handedness, b.span);
    if (frame)
      socketBindings.push({ port: b.port, geometryBone: b.geometryBone, frame, span: b.span });
  }
  for (const port of ports)
    if (port.domain === 'socket' && !endpoints.has(port.id))
      s.issue(
        decl.span,
        'asset.missing-socket-endpoint',
        `Socket port "${port.id}" requires exactly one geometry endpoint.`,
      );
  return socketBindings;
};

const buildComponentParams = (s: LowerScope, decl: AssetComponentDecl) => {
  const parameters = nullRecord<AssetValueType>();
  const parameterDefaults = nullRecord<AssetValue>();
  for (const p of decl.parameters) {
    if (parameters[p.id] !== undefined)
      s.issue(
        p.span,
        'asset.duplicate-parameter',
        `Component parameter "${p.id}" is declared more than once.`,
      );
    parameters[p.id] = p.type;
    const val = p.defaultValue ? s.eval(p.defaultValue, p.type) : null;
    if (val !== null) parameterDefaults[p.id] = val;
  }
  return { parameters, parameterDefaults };
};

const buildComponentBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
) => {
  const reqRig = ports.filter((p) => p.domain === 'rig' && p.direction === 'requires');
  const reqSocket = ports.filter((p) => p.domain === 'socket' && p.direction === 'requires');
  const rigBound = reqRig.length === 1 && reqSocket.length === 0;
  const socketAnchored = reqRig.length === 0 && reqSocket.length === 1;
  if (!rigBound && !socketAnchored)
    s.issue(
      decl.span,
      'asset.component-placement',
      'A component must be either one-rig-bound or one-required-socket-anchored.',
    );
  const { jointBindings, boundBones } = buildJointBindings(s, decl, rigBound, reqRig);
  const socketBindings = buildSocketBindings(s, decl, ports, portsById);
  const anchorBone = socketAnchored
    ? (socketBindings.find((b) => b.port === reqSocket[0]?.id)?.geometryBone ?? null)
    : null;
  const authMsg = rigBound
    ? 'Rig-bound socket endpoints must attach to semantic joint-bound geometry bones.'
    : 'Socket-anchored endpoints must share the required socket anchor geometry bone.';
  for (const b of socketBindings)
    if (!(rigBound ? boundBones.has(b.geometryBone) : b.geometryBone === anchorBone))
      s.issue(b.span, 'asset.socket-placement-authority', authMsg);
  return { jointBindings, socketBindings, boundBones, anchorBone };
};

const compileComponentGeometry = (
  s: LowerScope,
  decl: AssetComponentDecl,
  geomCtx: GeometryCompileContext,
): TypedGeometryPayload => {
  const statements: TypedGeometryStatement[] = [];
  for (const stmt of decl.geometry.statements) {
    if (stmt.kind === 'geometry-block') statements.push(compileGeomBlock(stmt, geomCtx));
    else
      s.issue(
        stmt.span,
        stmt.kind === 'geometry-surface-bind'
          ? 'asset.surface-chart-binding'
          : 'asset.invalid-geometry-property',
        stmt.kind === 'geometry-surface-bind'
          ? 'A geometry surface binding must belong to a surface primitive.'
          : 'Component geometry cannot contain root-level properties.',
      );
  }
  return { kind: 'typed-geometry', statements, span: decl.geometry.span };
};

const buildComponent = (s: LowerScope, entry: AssemblyEntry): TypedComponent => {
  const decl = entry.declaration as AssetComponentDecl;
  const { parameters, parameterDefaults } = buildComponentParams(s, decl);
  const { ports, portsById } = buildComponentPorts(s, decl);
  const { jointBindings, socketBindings, boundBones, anchorBone } = buildComponentBindings(
    s,
    decl,
    ports,
    portsById,
  );
  const geomCtx: GeometryCompileContext = {
    s,
    environment: new Map(Object.entries(parameters)),
    surfaceChart: (portId, chart) => {
      const port = portsById.get(portId);
      const c = port?.domain === 'surface' ? s.tables.surfaceContracts[port.type.key] : undefined;
      return port?.direction === 'requires' && c?.charts[chart] !== undefined;
    },
  };
  const geometry = compileComponentGeometry(s, decl, geomCtx);
  const geometryBones = new Set<string>();
  walkGeometryHierarchy(s, geometry.statements, true, geometryBones, boundBones, anchorBone);
  for (const [list, label] of [
    [jointBindings, 'Joint binding'],
    [socketBindings, 'Socket endpoint'],
  ] as const)
    for (const b of list)
      if (!geometryBones.has(b.geometryBone))
        s.issue(
          b.span,
          'asset.missing-geometry-bone',
          `${label} names missing geometry bone "${b.geometryBone}".`,
        );
  return {
    symbol: entry.symbol,
    parameters,
    parameterDefaults,
    ports,
    jointBindings,
    socketBindings,
    geometry,
    span: decl.span,
  };
};

// ── Motion declarations ──────────────────────────────────────────────────────────────────────

const ZERO_FRAC: Fraction = { numerator: 0n, denominator: 1n };
const DEFAULT_SMEAR_END: Fraction = { numerator: 1n, denominator: 20n };
const CHANNEL_TYPES = {
  position: 'vec3<unit>',
  rotation: 'vec3<degree>',
  scale: 'vec3<ratio>',
} as const satisfies Record<AssetMotionChannel, TypedPoseEntry['value']['type']>;

interface MotionScope {
  readonly s: LowerScope;
  readonly rig: TypedRigContract;
  readonly duration: AssetNumberValue;
}

const withinDuration = (start: Fraction, end: Fraction, duration: Fraction): boolean =>
  start.numerator >= 0n && (start === end || !exactLess(end, start)) && !exactLess(duration, end);

const checkJointChannel = (
  s: LowerScope,
  rig: TypedRigContract,
  target: string,
  prop: AssetMotionChannel,
  span: SourceSpan,
): boolean => {
  const joint = rig.joints[target];
  if (!Object.hasOwn(rig.joints, target) || !joint) {
    s.issue(span, 'asset.motion-target', `Unknown rig joint "${target}".`);
    return false;
  }
  if (!joint.channels.includes(prop))
    s.issue(span, 'asset.motion-channel', `Rig joint "${target}" does not expose ${prop}.`);
  return true;
};

const checkTimeWindow = (
  m: MotionScope,
  span: SourceSpan,
  label: string,
  start: Fraction,
  end: Fraction,
): boolean =>
  withinDuration(start, end, m.duration.value) ||
  (m.s.issue(
    span,
    'asset.invalid-motion-key',
    `${label} times must satisfy 0s <= start <= end <= duration.`,
  ),
  false);

const checkIkLimb = (
  s: LowerScope,
  rig: TypedRigContract,
  limbId: string,
  span: SourceSpan,
): void => {
  const limb = rig.ikLimbs[limbId];
  if (!limb)
    return s.issue(
      span,
      'asset.invalid-property',
      `Unknown ik_limb "${limbId}" on rig.`,
      undefined,
      choices(limbId, Object.keys(rig.ikLimbs).sort(compareText)),
    );
  for (const joint of limb.chain) checkJointChannel(s, rig, joint, 'rotation', span);
};

type CueScalar = NonNullable<CueEvent['payload']>[string];

const evalCueProp = (s: LowerScope, expr: ProgramExpr): CueScalar | null => {
  if (expr.kind === 'name') return expr.value;
  const res = evaluateAssetExpression(expr, EMPTY_ENV, undefined, 'ratio');
  if (!res.ok) return (reportValueDiags(res.diagnostics, s.path, s.context.issue, expr.span), null);
  if (res.value.kind === 'vector')
    return s.fail(expr.span, 'asset.invalid-property', 'Cue payloads require scalar values.');
  if (res.value.kind !== 'number') return res.value.value;
  const conv = toAssetCanonicalNumber(res.value.value, NUMBER_BOUNDARY, expr.span);
  if (conv.ok) return conv.value;
  reportValueDiags(conv.diagnostics, s.path, s.context.issue, expr.span);
  return null;
};

// ── Layer properties, gait, combat ops & cues ────────────────────────────────────────────────

const readLayerMask = (
  s: LowerScope,
  rig: TypedRigContract,
  prop: AssetPropertyDecl,
): readonly string[] => {
  const mask: string[] = [];
  for (const entry of prop.value.kind === 'vector' ? prop.value.values : [prop.value]) {
    const id = nameValue(entry);
    if (id === null || !rig.joints[id])
      s.issue(
        entry.span,
        'asset.motion-target',
        `Layer mask lists ${id === null ? 'a non-name entry' : `"${id}"`}; every mask entry must be a rig joint.`,
        undefined,
        id === null ? undefined : choices(id, Object.keys(rig.joints).sort()),
      );
    else mask.push(id);
  }
  return mask;
};

const matchesGaitJoint = (
  j: TypedRigContract['joints'][string],
  slot: GaitJointRole,
  side: 'left' | 'right',
): boolean => {
  if (slot === 'pelvis') return j.role === 'hips';
  if (slot === 'torso') return j.role === 'chest';
  const limb = slot === 'arm_l' || slot === 'arm_r' ? 'arm' : 'leg';
  const role = slot === 'shin_l' || slot === 'shin_r' ? 'lower_limb' : 'upper_limb';
  return j.role === role && j.limb === limb && j.side === side;
};

const gaitBinding = (rig: TypedRigContract, slot: GaitJointRole | GaitFootRole): string | null => {
  const side = slot.endsWith('_l') ? 'left' : 'right';
  if (slot === 'foot_l' || slot === 'foot_r') {
    const m = Object.values(rig.ikLimbs).filter((l) => {
      const end = rig.joints[l.endEffector];
      return end?.role === 'end_limb' && end.limb === 'leg' && end.side === side;
    });
    return m.length === 1 ? m[0]!.id : null;
  }
  const m = Object.values(rig.joints).filter((j) => matchesGaitJoint(j, slot, side));
  return m.length === 1 ? m[0]!.id : null;
};

const resolveGaitId = (
  s: LowerScope,
  p: PropReader,
  role: GaitJointRole | GaitFootRole,
  rig: TypedRigContract,
  kind: 'joint' | 'ik_limb',
  span: SourceSpan,
): string | null => {
  const prop = p.get(role);
  const known = kind === 'joint' ? rig.joints : rig.ikLimbs;
  const id = prop === undefined ? gaitBinding(rig, role) : nameValue(prop.value);
  if (id === null)
    return s.fail(
      prop?.span ?? span,
      !prop && kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} must name a rig ${kind} or none.`,
    );
  if (id === 'none') return null;
  if (!known[id])
    return s.fail(
      prop?.span ?? span,
      kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} maps to unknown rig ${kind} "${id}"; set ${role} = <${kind}>; or ${role} = none;.`,
      undefined,
      choices(id, Object.keys(known).sort()),
    );
  return id;
};

const GAIT_SCALARS: readonly PropFieldSpec[] = [
  ['stride', 'stride', 'scalar', ['unit', 'ratio']],
  ['lift', 'lift', 'scalar', ['unit', 'ratio']],
  ['bounce', 'bounce', 'scalar', ['unit', 'ratio']],
  ['hip_sway', 'hipSway', 'scalar', ['unit', 'ratio']],
  ['counter_twist', 'counterTwist', 'scalar', ['degree', 'ratio']],
  ['lean', 'lean', 'scalar', ['degree', 'ratio']],
  ['arm_swing', 'armSwing', 'scalar', ['degree', 'ratio']],
];
const GAIT_STRINGS = [
  ['footstep_sound', 'footstepSound', null],
  ['left_foot_anchor', 'leftFootAnchor', 'left'],
  ['right_foot_anchor', 'rightFootAnchor', 'right'],
] as const;

const readGaitText = (s: LowerScope, prop: AssetPropertyDecl): string | null =>
  prop.value.kind === 'string' || (prop.value.kind === 'name' && prop.value.value !== 'none')
    ? prop.value.value
    : s.fail(
        prop.span,
        'asset.invalid-property',
        `Gait ${prop.name} requires a name or string. Only joint and limb roles support none.`,
      );

const checkGaitAnchor = (
  s: LowerScope,
  rig: TypedRigContract,
  side: 'left' | 'right',
  text: string | undefined,
  span: SourceSpan,
): void => {
  const id = text ?? GAIT_DEFAULT_FOOT_ANCHORS[side];
  if (!rig.anchors[id] && !rig.joints[id])
    s.issue(
      span,
      'asset.invalid-property',
      `Gait ${side}_foot_anchor "${id}" is not a rig anchor or joint.`,
    );
};

const readGaitFields = (
  s: LowerScope,
  p: PropReader,
  rig: TypedRigContract,
  gait: NonNullable<AssetMotionLayerDecl['gait']>,
): Record<string, unknown> => {
  const fields = p.readFields(GAIT_SCALARS);
  for (const [propKey, outKey, side] of GAIT_STRINGS) {
    const prop = p.get(propKey);
    const text = prop === undefined ? undefined : readGaitText(s, prop);
    if (text === null) continue;
    if (text !== undefined) fields[outKey] = text;
    if (side !== null && (prop || gait.kind !== 'avian_glide'))
      checkGaitAnchor(s, rig, side, text, prop?.span ?? gait.span);
  }
  return fields;
};

const buildGaitSpec = (
  s: LowerScope,
  rig: TypedRigContract,
  gait: NonNullable<AssetMotionLayerDecl['gait']>,
): GaitSpec => {
  const p = propsOf(s, gait.properties);
  const joints = {} as Record<GaitJointRole, string | null>;
  for (const role of GAIT_JOINT_ROLES) {
    const id = resolveGaitId(s, p, role, rig, 'joint', gait.span);
    joints[role] = id;
    if (id !== null) {
      const span = p.get(role)?.span ?? gait.span;
      checkJointChannel(s, rig, id, 'rotation', span);
      if (role === 'pelvis') checkJointChannel(s, rig, id, 'position', span);
    }
  }
  const feet = {} as Record<GaitFootRole, string | null>;
  for (const role of GAIT_FOOT_ROLES) {
    const id = resolveGaitId(s, p, role, rig, 'ik_limb', gait.span);
    feet[role] = id;
    if (id !== null) checkIkLimb(s, rig, id, p.get(role)?.span ?? gait.span);
  }
  return { kind: gait.kind, ...readGaitFields(s, p, rig, gait), joints, feet } as GaitSpec;
};

const COMBAT_FIELDS: Readonly<Record<AssetCombatOpDecl['kind'], readonly PropFieldSpec[]>> = {
  hitstop: [
    ['hold', 'hold', 'scalar', ['second'], 0.06],
    ['shake', 'shake', 'scalar', ['unit'], 0.25],
  ],
  smear: [
    ['stretch', 'stretch', 'scalar', ['ratio'], 1.5],
    ['axis', 'axis', 'axis'],
  ],
  recoil: [
    ['impulse', 'impulseDeg', 'vec3', 'vec3<degree>', [-10, 0, 0]],
    ['decay', 'decay', 'scalar', ['second'], 0.18],
  ],
  squash: [
    ['duration', 'duration', 'scalar', ['second']],
    ['axis', 'axis', 'axis', 'y'],
    ['amount', 'amount', 'scalar', ['ratio'], -0.15],
    ['pivot', 'pivotHeight', 'scalar', ['unit']],
  ],
};

const combatWindow = (
  m: MotionScope,
  op: AssetCombatOpDecl,
  p: PropReader,
): readonly [number, number] | null => {
  const [at, range] = [p.get('at'), op.timeRange];
  if (p.has('range') || (op.kind === 'smear' ? at : range))
    return m.s.fail(
      op.span,
      'asset.invalid-motion-key',
      `${op.kind} requires ${op.kind === 'smear' ? 'a time range' : 'a scalar at time'} when timed.`,
    );
  const first = range?.[0] ?? at?.value;
  const startTime = first ? m.s.num(first, 'second')?.value : ZERO_FRAC;
  const endTime = range
    ? m.s.num(range[1], 'second')?.value
    : op.kind === 'smear'
      ? DEFAULT_SMEAR_END
      : startTime;
  if (!startTime || !endTime) return null;
  if (!withinDuration(startTime, endTime, m.duration.value))
    return m.s.fail(
      op.span,
      'asset.invalid-motion-key',
      `${op.kind} times must be ordered and within the motion duration.`,
    );
  const [start, end] = [fractionToFloat(startTime), fractionToFloat(endTime)];
  return Number.isFinite(start) && Number.isFinite(end)
    ? [start, end]
    : m.s.fail(op.span, 'asset.invalid-motion-key', 'Combat times must be finite.');
};

const buildHitstopOp = (
  s: LowerScope,
  rig: TypedRigContract,
  joint: string | null,
  op: AssetCombatOpDecl,
  at: number,
  p: PropReader,
): HitstopOp => {
  const hs = {
    kind: 'hitstop',
    at,
    ...p.readFields(COMBAT_FIELDS.hitstop),
    ...(joint ? { jointId: joint } : {}),
  } as HitstopOp;
  if (hs.shake !== 0) {
    if (joint !== null) checkJointChannel(s, rig, joint, 'position', op.span);
    else if (
      !Object.values(rig.joints).some(
        (j) => (j.role === 'root' || j.role === 'hips') && j.channels.includes('position'),
      )
    )
      s.issue(
        op.span,
        'asset.motion-channel',
        'Hitstop shake lands on root/pelvis-role joints, but none exposes position; name a joint with position or set shake = 0u.',
      );
  }
  return hs;
};

const buildSingleCombatOp = (
  m: MotionScope,
  before: number,
  op: AssetCombatOpDecl,
): HitstopOp | RecoilOp | SquashOp | SmearOp | null => {
  const p = propsOf(m.s, op.properties);
  const joint = op.target ?? p.name('joint');
  if (joint !== null && !Object.hasOwn(m.rig.joints, joint))
    return m.s.fail(op.span, 'asset.motion-target', `Unknown rig joint "${joint}".`);
  const window = combatWindow(m, op, p);
  if (!window || m.s.context.errorCount() > before) return null;
  const [start, end] = window;
  if (op.kind === 'hitstop' && (joint !== null || !p.has('joint')))
    return buildHitstopOp(m.s, m.rig, joint, op, start, p);
  if (joint === null)
    return m.s.fail(op.span, 'asset.motion-target', `${op.kind} requires a joint name.`);
  checkJointChannel(m.s, m.rig, joint, op.kind === 'recoil' ? 'rotation' : 'scale', op.span);
  if (m.s.context.errorCount() > before) return null;
  const fields = p.readFields(COMBAT_FIELDS[op.kind]);
  if (op.kind === 'squash' && fields.axis === 'y' && fields.pivotHeight)
    checkJointChannel(m.s, m.rig, joint, 'position', op.span);
  return {
    kind: op.kind,
    jointId: joint,
    ...(op.kind === 'smear' ? { start, end } : { at: start }),
    ...fields,
  } as RecoilOp | SquashOp | SmearOp;
};

const buildCombatOps = (m: MotionScope, ops: readonly AssetCombatOpDecl[]): CombatOps => {
  const buckets: Record<'squashes' | 'smears' | 'hitstops' | 'recoils', unknown[]> = {
    squashes: [],
    smears: [],
    hitstops: [],
    recoils: [],
  };
  const keyByKind = {
    squash: 'squashes',
    smear: 'smears',
    hitstop: 'hitstops',
    recoil: 'recoils',
  } as const;
  for (const op of ops) {
    const before = m.s.context.errorCount();
    const effect = buildSingleCombatOp(m, before, op);
    if (effect && m.s.context.errorCount() === before) buckets[keyByKind[effect.kind]].push(effect);
  }
  return {
    ...(buckets.squashes.length ? { squashes: buckets.squashes } : {}),
    ...(buckets.smears.length ? { smears: buckets.smears } : {}),
    ...(buckets.hitstops.length ? { hitstops: buckets.hitstops } : {}),
    ...(buckets.recoils.length ? { recoils: buckets.recoils } : {}),
  } as CombatOps;
};

const buildCuePayload = (
  s: LowerScope,
  props: readonly AssetPropertyDecl[],
): CueEvent['payload'] => {
  if (!props.length) return undefined;
  const entries: Record<string, CueScalar> = {};
  let ok = true;
  for (const prop of props) {
    const val = evalCueProp(s, prop.value);
    if (val === null) ok = false;
    else entries[prop.name] = val;
  }
  return ok ? entries : undefined;
};

const buildSingleCue = (m: MotionScope, cue: AssetCueDecl): CueEvent | null => {
  const start = m.s.num(cue.time, 'second');
  const end = cue.endTime ? m.s.num(cue.endTime, 'second') : start;
  const valid =
    start && end && checkTimeWindow(m, cue.span, `Cue "${cue.name}"`, start.value, end.value);
  if (cue.anchor !== null && !m.rig.anchors[cue.anchor] && !m.rig.joints[cue.anchor]) {
    const cands = [...Object.keys(m.rig.anchors), ...Object.keys(m.rig.joints)].sort(compareText);
    m.s.issue(
      cue.span,
      'asset.invalid-property',
      `Unknown cue anchor or joint "${cue.anchor}".`,
      undefined,
      choices(cue.anchor, cands, 'reference', 3),
    );
  }
  const payload = buildCuePayload(m.s, cue.payload);
  return valid
    ? {
        kind: cue.cueKind,
        time: toFloat(start),
        ...(cue.endTime ? { endTime: toFloat(end) } : {}),
        name: cue.name,
        ...(cue.anchor !== null ? { anchor: cue.anchor } : {}),
        ...(payload ? { payload } : {}),
      }
    : null;
};

// ── Curves, waves, tracks, poses, layers, IKs, secondaries & expressions ─────────────────────

const evaluateChannelValue = (
  s: LowerScope,
  prop: AssetMotionChannel,
  expr: ProgramExpr,
): TypedPoseEntry['value'] | null => {
  const expected = CHANNEL_TYPES[prop];
  const val = s.eval(expr, expected);
  if (val?.kind !== 'vector' || val.type !== expected) return null;
  if (prop === 'scale' && val.values.some((c) => c.value.numerator <= 0n))
    return s.fail(
      expr.span,
      'asset.invalid-motion-scale',
      'Motion scale values require strictly positive ratio components.',
    );
  return val as TypedPoseEntry['value'];
};

const lowerCurveSpec = (s: LowerScope, curve: AssetCurveDecl): CurveSpec => {
  if (curve.name === 'catmullrom') return { kind: 'smooth' as CurveKind };
  const kind = CURVE_KINDS.find((c) => c === curve.name) ?? 'linear';
  const params = curve.args.map((a) => s.scalar(a, 'ratio')).filter((v): v is number => v !== null);
  return params.length > 0 ? { kind, params } : { kind };
};

const WAVE_SPECS: Readonly<
  Record<WaveKind, readonly (readonly [string, string, AssetValueType | 'amp', number?])[]>
> = {
  breath: [
    ['period', 'period', 'second', 2.5],
    ['inhale', 'inhale', 'ratio', 0.42],
  ],
  flap: [
    ['period', 'period', 'second', 0.42],
    ['down_ratio', 'downRatio', 'ratio', 0.38],
    ['com_lift', 'comLiftAmp', 'unit'],
  ],
  simplex: [
    ['freq', 'freq', 'ratio', 1.5],
    ['amp', 'amp', 'amp', 1],
    ['seed', 'seed', 'integer', 1],
    ['period', 'period', 'second', 1],
  ],
};

const bindWaveArgs = (
  s: LowerScope,
  kind: WaveKind,
  args: AssetWaveBindingDecl['args'],
): ReadonlyMap<string, ProgramExpr> | null => {
  const names = WAVE_SPECS[kind].map((f) => f[0]);
  const bound = new Map<string, ProgramExpr>();
  let pos = 0;
  for (const arg of args) {
    const name = arg.name === null ? names[pos++] : names.find((p) => p === arg.name);
    if (name === undefined)
      s.issue(
        arg.span,
        'asset.invalid-property',
        arg.name === null
          ? `Too many positional arguments for ${kind}. Expected at most ${names.length}.`
          : `Unknown ${kind} argument "${arg.name}". Expected one of ${names.join(', ')}.`,
      );
    else if (bound.has(name))
      s.issue(arg.span, 'asset.duplicate-property', `Duplicate ${kind} argument "${name}".`);
    else bound.set(name, arg.value);
  }
  return bound.size === args.length ? bound : null;
};

const lowerWaveSpec = (
  s: LowerScope,
  kind: WaveKind,
  prop: AssetWaveBindingDecl['property'],
  args: ReadonlyMap<string, ProgramExpr>,
): WaveSpec => {
  const out: { kind: WaveKind; period: number; [k: string]: unknown } = { kind, period: 0 };
  for (const [param, outKey, rawType, fallback] of WAVE_SPECS[kind]) {
    const expr = args.get(param);
    const val =
      (expr
        ? s.scalar(expr, rawType === 'amp' ? (prop === 'position' ? 'unit' : 'degree') : rawType)
        : null) ?? fallback;
    if (val !== undefined) out[outKey] = val;
  }
  return out as WaveSpec;
};

const buildWaves = (
  s: LowerScope,
  rig: TypedRigContract,
  waves: readonly AssetWaveBindingDecl[],
): readonly TypedWaveBinding[] => {
  const result: TypedWaveBinding[] = [];
  for (const decl of waves) {
    if (!checkJointChannel(s, rig, decl.target, decl.property, decl.span)) continue;
    const scaleType: AssetValueType =
      decl.property === 'position' ? 'unit' : decl.property === 'rotation' ? 'degree' : 'ratio';
    const scale = decl.scale ? (s.scalar(decl.scale, scaleType) ?? 1) : 1;
    const args = bindWaveArgs(s, decl.waveKind, decl.args);
    if (args)
      result.push({
        target: decl.target,
        property: decl.property,
        axis: decl.axis,
        spec: lowerWaveSpec(s, decl.waveKind, decl.property, args),
        scale,
        span: decl.span,
      });
  }
  return result;
};

const claimChannel = (
  seen: Set<string>,
  target: string,
  prop: AssetMotionChannel,
  span: SourceSpan,
  s: LowerScope,
): boolean =>
  s.unique(
    seen,
    `${target}\u0000${prop}`,
    span,
    'asset.duplicate-motion-track',
    `Channel "${target}.${prop}" can be declared only once per motion, layer or pose.`,
  );

const buildTrack = (
  m: MotionScope,
  track: AssetMotionDecl['tracks'][number],
): TypedMotionTrack | null => {
  const joint = m.rig.joints[track.target];
  if (track.target.includes('/') || !joint)
    return m.s.fail(
      track.span,
      'asset.motion-target',
      'Reusable motions target one semantic joint in their nominal rig.',
    );
  if (!joint.channels.includes(track.property))
    m.s.issue(
      track.span,
      'asset.motion-channel',
      `Rig joint "${track.target}" does not expose ${track.property}.`,
    );
  const keys: TypedMotionKey[] = [];
  let prev: AssetNumberValue | null = null;
  for (const key of track.keyframes) {
    const [time, val] = [
      m.s.num(key.time, 'second'),
      evaluateChannelValue(m.s, track.property, key.value),
    ];
    if (!time || !val) continue;
    if (!withinDuration(time.value, time.value, m.duration.value))
      m.s.issue(
        key.time.span,
        'asset.invalid-motion-key',
        'Motion key time must lie within the declared duration.',
      );
    if (prev && !exactLess(prev.value, time.value))
      m.s.issue(
        key.time.span,
        'asset.invalid-motion-key',
        'Motion key times must be strictly increasing.',
      );
    prev = time;
    keys.push({
      time: time as TypedMotionKey['time'],
      value: val,
      interpolation: key.interpolation,
      curve: lowerCurveSpec(m.s, key.curve),
      span: key.span,
    });
  }
  if (keys.length === 0)
    m.s.issue(
      track.span,
      'asset.invalid-motion-key',
      'Every motion track requires at least one valid key.',
    );
  return { target: track.target, property: track.property, keyframes: keys, span: track.span };
};

const collectMotionTracks = (
  m: MotionScope,
  tracks: AssetMotionDecl['tracks'],
): readonly TypedMotionTrack[] => {
  const seen = new Set<string>();
  const result: TypedMotionTrack[] = [];
  for (const track of tracks) {
    if (!claimChannel(seen, track.target, track.property, track.span, m.s)) continue;
    const typed = buildTrack(m, track);
    if (typed) result.push(typed);
  }
  return result;
};

const readDurationTime = (
  m: MotionScope,
  expr: ProgramExpr,
  msg: string,
): TypedMotionKey['time'] | null => {
  const sec = m.s.num(expr, 'second');
  if (sec && !withinDuration(sec.value, sec.value, m.duration.value))
    m.s.issue(expr.span, 'asset.invalid-motion-key', msg);
  return sec as TypedMotionKey['time'] | null;
};

const buildPoses = (
  s: LowerScope,
  rig: TypedRigContract,
  poses: readonly AssetPoseDecl[],
): readonly TypedPose[] => {
  const result: TypedPose[] = [];
  const seenPoses = new Set<string>();
  for (const pose of poses) {
    s.unique(
      seenPoses,
      pose.id,
      pose.span,
      'asset.duplicate-property',
      `Duplicate pose "${pose.id}".`,
    );
    const entries: TypedPoseEntry[] = [];
    const seenCh = new Set<string>();
    for (const e of pose.entries) {
      if (
        !claimChannel(seenCh, e.target, e.property, e.span, s) ||
        !checkJointChannel(s, rig, e.target, e.property, e.span)
      )
        continue;
      const val = evaluateChannelValue(s, e.property, e.value);
      if (val) entries.push({ target: e.target, property: e.property, value: val, span: e.span });
    }
    result.push({ id: pose.id, entries, span: pose.span });
  }
  return result;
};

const buildPoseKeys = (
  m: MotionScope,
  poseIds: ReadonlySet<string>,
  keys: readonly AssetPoseKeyDecl[],
): readonly TypedPoseKey[] => {
  const result: TypedPoseKey[] = [];
  for (const pk of keys) {
    if (!poseIds.has(pk.poseId))
      m.s.issue(pk.span, 'asset.invalid-property', `Unknown pose "${pk.poseId}".`);
    const t = readDurationTime(m, pk.time, 'Pose key time must lie within duration.');
    if (t?.type === 'second')
      result.push({
        time: t,
        poseId: pk.poseId,
        curve: lowerCurveSpec(m.s, pk.curve),
        span: pk.span,
      });
  }
  return result;
};

const readLayerMode = (
  s: LowerScope,
  layer: AssetMotionLayerDecl,
  prop: AssetPropertyDecl,
): AssetMotionLayerDecl['mode'] => {
  const val = LAYER_MODES.find((m) => m === nameValue(prop.value));
  if (!val)
    return (
      s.issue(
        prop.span,
        'asset.invalid-property',
        'Layer mode must be base, override, or additive.',
      ),
      layer.mode
    );
  if (layer.mode !== 'base' && layer.mode !== val)
    return (
      s.issue(
        prop.span,
        'asset.invalid-property',
        `Layer "${layer.id}" header mode ${layer.mode} conflicts with mode = ${val}.`,
      ),
      layer.mode
    );
  return val;
};

const readLayerMirror = (
  s: LowerScope,
  prop: AssetPropertyDecl | undefined,
): 'antiphase' | 'sync' | null => {
  if (!prop) return null;
  const v = nameValue(prop.value);
  return v === 'antiphase' || v === 'sync'
    ? v
    : s.fail(prop.span, 'asset.invalid-property', 'Layer mirror must be antiphase or sync.');
};

const buildLayers = (
  m: MotionScope,
  poseIds: ReadonlySet<string>,
  layers: readonly AssetMotionLayerDecl[],
): readonly TypedMotionLayer[] =>
  layers.map((layer) => {
    const p = propsOf(m.s, layer.properties);
    const [modeProp, maskProp] = [p.get('mode'), p.get('mask')];
    const weight = p.scalar('weight', ['ratio']) ?? 1;
    if (weight < 0 || weight > 1)
      m.s.issue(
        p.get('weight')?.span ?? layer.span,
        'asset.invalid-property',
        'Layer weight must lie in 0..1.',
      );
    return {
      id: layer.id,
      mode: modeProp ? readLayerMode(m.s, layer, modeProp) : layer.mode,
      weight,
      mask: maskProp ? readLayerMask(m.s, m.rig, maskProp) : null,
      mirrorMode: readLayerMirror(m.s, p.get('mirror')),
      gait: layer.gait ? buildGaitSpec(m.s, m.rig, layer.gait) : null,
      tracks: collectMotionTracks(m, layer.tracks),
      waves: buildWaves(m.s, m.rig, layer.waves),
      poseKeys: buildPoseKeys(m, poseIds, layer.poseKeys),
      span: layer.span,
    };
  });

const SECONDARY_FIELDS: readonly PropFieldSpec[] = [
  ['stiffness', 'stiffness', 'scalar', ['ratio'], 16],
  ['damping', 'damping', 'scalar', ['ratio'], 0.35],
  ['gravity', 'gravity', 'scalar', ['ratio']],
  ['drag', 'drag', 'scalar', ['ratio']],
  ['lag', 'lagSeconds', 'scalar', ['second']],
];

const buildSecondaries = (
  s: LowerScope,
  rig: TypedRigContract,
  list: readonly AssetSecondaryDecl[],
): readonly SecondarySpec[] =>
  list.map((sec) => {
    if (sec.targetKind === 'joint') checkJointChannel(s, rig, sec.targetId, 'rotation', sec.span);
    else if (!Object.hasOwn(rig.chains, sec.targetId))
      s.issue(sec.span, 'asset.invalid-property', `Unknown rig chain "${sec.targetId}".`);
    else
      for (const j of rig.chains[sec.targetId]!.joints)
        checkJointChannel(s, rig, j, 'rotation', sec.span);
    return {
      id: `${sec.targetKind}:${sec.targetId}`,
      targetKind: sec.targetKind,
      targetId: sec.targetId,
      ...propsOf(s, sec.properties).readFields(SECONDARY_FIELDS),
    } as SecondarySpec;
  });

const compileExprEntry = (
  m: MotionScope,
  entry: NonNullable<AssetMotionDecl['expressions']>[number]['entries'][number],
): TypedExpressionEntry | null => {
  const msg = 'Expression key time must lie within the declared duration.';
  const startTime = readDurationTime(m, entry.startTime, msg);
  const endTime = entry.endTime ? readDurationTime(m, entry.endTime, msg) : null;
  if (!startTime || (entry.endTime && !endTime)) return null;
  if (endTime && !exactLess(startTime.value, endTime.value))
    return m.s.fail(
      entry.span,
      'asset.invalid-motion-key',
      'Expression time range start must precede end.',
    );
  let aperture = null;
  if (entry.aperture) {
    const [close, reopen, stagger] = [
      readDurationTime(m, entry.aperture.close, msg),
      readDurationTime(m, entry.aperture.reopen, msg),
      readDurationTime(m, entry.aperture.stagger, msg),
    ];
    if (!close || !reopen || !stagger) return null;
    aperture = { stages: entry.aperture.stages, close, reopen, stagger };
  }
  return { aperture, startTime, endTime, variant: entry.variant, span: entry.span };
};

const validateMotionScalars = (
  s: LowerScope,
  span: SourceSpan,
  duration: AssetNumberValue | null,
  fps: AssetNumberValue | null,
  restRelative: { readonly value: boolean } | null,
): void => {
  if (!duration || duration.value.numerator <= 0n)
    s.issue(span, 'asset.invalid-motion-duration', 'Motion duration must be positive.');
  if (
    !fps ||
    fps.value.numerator <= 0n ||
    fps.value.denominator !== 1n ||
    fps.value.numerator > BigInt(ASSET_BUDGET.motionFps)
  )
    s.issue(
      span,
      'asset.invalid-motion-fps',
      `Motion fps must be an integer from 1 through ${ASSET_BUDGET.motionFps}.`,
    );
  if (restRelative?.value !== true)
    s.issue(
      span,
      'asset.motion-space',
      'Reusable rig motion must explicitly be rest-space relative.',
    );
};

const readReqMotionProp = (
  s: LowerScope,
  prop: AssetPropertyDecl | undefined,
  type: AssetValueType,
  span: SourceSpan,
): AssetValue | null =>
  prop
    ? s.eval(prop.value, type)
    : s.fail(
        span,
        'asset.missing-motion-property',
        `Motion requires an explicit ${type} property.`,
      );

const validateMotionHeader = (s: LowerScope, decl: AssetMotionDecl) => {
  const p = propsOf(s, decl.properties);
  const durVal = readReqMotionProp(s, p.get('duration'), 'second', decl.span);
  const fpsVal = readReqMotionProp(s, p.get('fps'), 'integer', decl.span);
  const restField = p.get('rest_relative');
  const restVal = restField
    ? readReqMotionProp(s, restField, 'bool', decl.span)
    : assetBooleanValue(true);
  const duration = durVal?.kind === 'number' && durVal.type === 'second' ? durVal : null;
  const fps = fpsVal?.kind === 'number' && fpsVal.type === 'integer' ? fpsVal : null;
  const restRelative = restVal?.kind === 'boolean' ? restVal : null;
  validateMotionScalars(s, decl.span, duration, fps, restRelative);
  const purpose = modelSchemas.motion.fields.purpose.type.values.find(
    (v) => v === p.name('purpose'),
  );
  const [loopName, allowed] = [p.name('loop'), modelSchemas.motion.fields.loop.type.values];
  const loop = allowed.find((n) => n === loopName) ?? null;
  if (!loop)
    s.issue(
      p.get('loop')?.value.span ?? decl.span,
      'asset.invalid-motion-loop',
      `Motion loop must be one of ${allowed.join(', ')}.`,
      docsHint('animation'),
      loopName ? choices(loopName, allowed) : undefined,
    );
  if (!duration || !fps || !restRelative || !loop) return null;
  if (!withinFrameBudget(duration.value, fps.value))
    return s.fail(
      p.get('duration')?.span ?? decl.span,
      'asset.motion-frame-limit',
      `Motion duration at its fps must not exceed ${ASSET_BUDGET.motionFrames} frames.`,
    );
  return { duration, fps: fps as AssetIntegerValue, loop, purpose, restRelative };
};

const buildExpressions = (
  m: MotionScope,
  decl: AssetMotionDecl,
): readonly TypedMotionExpression[] => {
  const out: TypedMotionExpression[] = [];
  const slots = new Set<string>();
  for (const exp of decl.expressions ?? []) {
    if (
      !m.s.unique(
        slots,
        exp.slot,
        exp.span,
        'asset.duplicate-expression-schedule',
        `A motion may define only one expression schedule for slot "${exp.slot}".`,
      )
    )
      continue;
    out.push({
      slot: exp.slot,
      entries: exp.entries.flatMap((e) => compileExprEntry(m, e) ?? []),
      span: exp.span,
    });
  }
  return out;
};

const buildMotionIks = (m: MotionScope, iks: AssetMotionDecl['iks']): readonly TypedMotionIk[] =>
  iks.map((ik) => {
    checkIkLimb(m.s, m.rig, ik.limb, ik.span);
    const footLocks = ik.footLocks.flatMap(([sExpr, eExpr]) => {
      const [st, et] = [m.s.num(sExpr, 'second'), m.s.num(eExpr, 'second')];
      if (!st || !et) return [];
      return checkTimeWindow(
        m,
        { ...sExpr.span, end: eExpr.span.end },
        'foot_lock',
        st.value,
        et.value,
      )
        ? [{ start: toFloat(st), end: toFloat(et) }]
        : [];
    });
    return { limb: ik.limb, footLocks, span: ik.span };
  });

const buildMotion = (s: LowerScope, entry: AssemblyEntry): TypedMotion | null => {
  const decl = entry.declaration as AssetMotionDecl;
  const resolved = s.resolveIn(
    decl.rig,
    'rig-contract',
    s.tables.rigs,
    'Resolved rig contract is missing from the typed HIR index.',
  );
  if (!resolved) return null;
  const rig = resolved.value;
  const header = validateMotionHeader(s, decl);
  if (!header) return null;
  const m: MotionScope = { s, rig, duration: header.duration };
  const poses = buildPoses(s, rig, decl.poses);
  const poseIds = new Set(poses.map((p) => p.id));
  const expressions = buildExpressions(m, decl);
  return {
    symbol: entry.symbol,
    rig: rig.symbol,
    duration: header.duration as TypedMotion['duration'],
    fps: header.fps,
    loop: header.loop,
    ...(header.purpose && { purpose: header.purpose }),
    restRelative: header.restRelative,
    tracks: collectMotionTracks(m, decl.tracks),
    layers: buildLayers(m, poseIds, decl.layers),
    waves: buildWaves(s, rig, decl.waves),
    poses,
    poseKeys: buildPoseKeys(m, poseIds, decl.poseKeys),
    iks: buildMotionIks(m, decl.iks),
    secondaries: buildSecondaries(s, rig, decl.secondaries),
    combat: buildCombatOps(m, decl.combatOps),
    cues: decl.cues.flatMap((cue) => buildSingleCue(m, cue) ?? []),
    ...(expressions.length > 0 ? { expressions } : {}),
    span: decl.span,
  };
};

// ── Asset assembly builder ───────────────────────────────────────────────────────────────────

const CROWD_FPS_BOUNDARY = { minimum: 1, maximum: 120, integral: true } as const;
type AssemblyInstance = Readonly<{ use: AssetAssemblyUse; component: TypedComponent }>;

const evalCrowdFps = (s: LowerScope, expr: ProgramExpr | null | undefined): number => {
  const fpsEval = expr ? s.num(expr, 'integer') : null;
  if (!fpsEval || !expr) return 30;
  const conv = toAssetCanonicalNumber(fpsEval.value, CROWD_FPS_BOUNDARY, expr.span);
  if (conv.ok) return conv.value;
  s.issue(
    expr.span,
    'asset.invalid-settings',
    'Asset settings crowd_fps must be an integer between 1 and 120.',
  );
  return 30;
};

const buildAssemblySettings = (
  s: LowerScope,
  decl: AssetAssemblyDecl,
): TypedAssetAssembly['settings'] => {
  const st = decl.settings;
  const density = st?.density ? s.num(st.density, 'integer') : null;
  const validDensity =
    density?.type === 'integer' &&
    density.value.numerator === 16n &&
    density.value.denominator === 1n;
  if (!st || !validDensity || st.forward === null)
    s.issue(
      decl.span,
      'asset.invalid-settings',
      'Asset assemblies require density = 16 and a horizontal forward direction.',
    );
  const crowdEval = st?.crowd ? s.eval(st.crowd, 'bool') : null;
  return {
    density: validDensity
      ? (density as AssetIntegerValue)
      : (assetNumberValue(assetExactNumber(0n, 1n, 'plain')) as AssetIntegerValue),
    forward: st?.forward ?? null,
    profile: st?.profile ?? null,
    ...(crowdEval?.kind === 'boolean' && crowdEval.value
      ? { crowd: true, crowdFps: evalCrowdFps(s, st?.crowdFps) }
      : {}),
  };
};

const bindUsePort = (
  s: LowerScope,
  binding: { port: string; target: AssetQualifiedName; span: SourceSpan },
  component: TypedComponent,
  skeleton: TypedSkeleton,
  portBindings: Record<string, AssetSymbolId>,
): void => {
  const port = component.ports.find((p) => p.id === binding.port);
  if (!port)
    return s.issue(
      binding.span,
      'asset.unknown-port-binding',
      `Component binding names an undeclared port "${binding.port}".`,
      undefined,
      choices(
        binding.port,
        component.ports.map((p) => p.id),
      ),
    );
  if (port.domain === 'socket')
    return s.issue(
      binding.span,
      'asset.socket-port-binding',
      'Socket ports are bound only by connect provider -> required statements.',
    );
  if (port.direction !== 'requires')
    return s.issue(
      binding.span,
      'asset.provided-port-binding',
      'Provided component ports cannot be bound by an assembly use.',
    );
  const target = s.resolve(binding.target, port.domain === 'rig' ? 'rig-contract' : 'surface');
  if (!target) return;
  if (port.domain === 'rig') {
    if (target.symbol.key === skeleton.rig.key && target.symbol.key === port.type.key)
      portBindings[binding.port] = target.symbol;
    else
      s.issue(
        binding.span,
        'asset.port-binding-mismatch',
        'The bound rig must match both the component port type and the selected skeleton rig.',
      );
    return;
  }
  const surface = s.tables.surfaces[target.symbol.key];
  if (surface && surface.contract.key === port.type.key) portBindings[binding.port] = target.symbol;
  else
    s.issue(
      binding.span,
      'asset.port-binding-mismatch',
      'A component surface port must bind a concrete surface implementing its nominal contract.',
    );
};

const buildUseParameters = (
  s: LowerScope,
  use: AssetAssemblyUse,
  comp: TypedComponent,
  paramSets: readonly AssetParamSetDecl[],
) => {
  const parameters = nullRecord<AssetValue>();
  const seen = new Set<string>();
  for (const set of paramSets) {
    s.unique(
      seen,
      set.id,
      set.span,
      'asset.duplicate-parameter-set',
      `Component parameter "${set.id}" is set more than once.`,
    );
    const type = comp.parameters[set.id];
    if (type === undefined) {
      s.issue(
        set.span,
        'asset.unknown-parameter',
        `Component use sets an undeclared parameter "${set.id}".`,
        undefined,
        choices(set.id, Object.keys(comp.parameters)),
      );
      continue;
    }
    const val = s.eval(set.value, type);
    if (val !== null) parameters[set.id] = val;
  }
  for (const id of Object.keys(comp.parameters)) {
    if (seen.has(id)) continue;
    const fallback = comp.parameterDefaults?.[id];
    if (fallback !== undefined) parameters[id] = fallback;
    else
      s.issue(
        use.span,
        'asset.missing-parameter',
        `Component parameter "${id}" must be set exactly once.`,
      );
  }
  return parameters;
};

const qualifiedTarget = (expr: ProgramExpr): AssetQualifiedName | null => {
  const segs =
    expr.kind === 'name'
      ? expr.value.split('.')
      : expr.kind === 'member' && expr.object.kind === 'name'
        ? [...expr.object.value.split('.'), expr.member]
        : null;
  return segs ? { kind: 'qualified-name', segments: segs, span: expr.span } : null;
};

const buildAssemblyUse = (
  s: LowerScope,
  use: AssetAssemblyUse,
  comp: TypedComponent,
  skeleton: TypedSkeleton,
  instances: Map<string, AssemblyInstance>,
): TypedAssetUse => {
  if (instances.has(use.id))
    s.issue(
      use.span,
      'asset.duplicate-instance',
      `Component instance "${use.id}" is declared more than once.`,
    );
  const portNames = new Set(comp.ports.map((p) => p.id));
  const paramSets: AssetParamSetDecl[] = [];
  const portList: { port: string; target: AssetQualifiedName; span: SourceSpan }[] = [];
  for (const entry of use.parameterSets) {
    if (!portNames.has(entry.id)) paramSets.push(entry);
    else {
      const target = qualifiedTarget(entry.value);
      if (!target)
        s.issue(
          entry.value.span,
          'asset.invalid-port-binding',
          `Component port binding "${entry.id}" requires a qualified symbol.`,
        );
      else portList.push({ port: entry.id, target, span: entry.span });
    }
  }
  const parameters = buildUseParameters(s, use, comp, paramSets);
  const portBindings = nullRecord<AssetSymbolId>();
  const seenPorts = new Set<string>();
  for (const b of portList) {
    s.unique(
      seenPorts,
      b.port,
      b.span,
      'asset.duplicate-port-binding',
      `Component port "${b.port}" is bound more than once.`,
    );
    bindUsePort(s, b, comp, skeleton, portBindings);
  }
  for (const port of comp.ports)
    if (port.direction === 'requires' && port.domain !== 'socket' && !seenPorts.has(port.id))
      s.issue(
        use.span,
        'asset.missing-port-binding',
        `Required component port "${port.id}" must be bound by the assembly.`,
      );
  instances.set(use.id, { use, component: comp });
  return { component: comp.symbol, id: use.id, parameters, portBindings, span: use.span };
};

const resolveConnectionSource = (
  from: readonly string[],
  instances: ReadonlyMap<string, AssemblyInstance>,
  rig: TypedRigContract,
) => {
  if (from[0] === 'skeleton') {
    const sk = rig.sockets[from[1]!];
    return {
      sourceInstance: null,
      sourceType: sk?.contract,
      capacity: sk?.capacity,
      isSkeletonMissing: sk === undefined,
    };
  }
  const sourceInstance = instances.get(from[0]!) ?? null;
  const sp = sourceInstance?.component.ports.find((p) => p.id === from[1]);
  return {
    sourceInstance,
    sourceType: sp?.domain === 'socket' && sp.direction === 'provides' ? sp.type : undefined,
    capacity: sp?.capacity,
    isSkeletonMissing: false,
  };
};

const buildAssemblyConnection = (
  s: LowerScope,
  item: AssetAssemblyDecl['connections'][number],
  instances: ReadonlyMap<string, AssemblyInstance>,
  rig: TypedRigContract,
  requiredConnected: Set<string>,
  providerUseCount: Map<string, number>,
  edges: Map<string, Set<string>>,
): TypedAssemblyConnection | null => {
  const [from, to] = [item.from.segments, item.to.segments];
  if (from.length !== 2 || to.length !== 2)
    return s.fail(
      item.span,
      'asset.invalid-connection',
      'Connections require provider.port -> required.port endpoints.',
    );
  const targetPort = instances.get(to[0]!)?.component.ports.find((p) => p.id === to[1]);
  if (targetPort?.domain !== 'socket' || targetPort.direction !== 'requires')
    return s.fail(
      item.span,
      'asset.socket-direction',
      'Connection targets must be declared required socket ports.',
    );
  const src = resolveConnectionSource(from, instances, rig);
  if (src.isSkeletonMissing && targetPort.type.socketRole === 'armor')
    return s.fail(
      item.span,
      'armor.unsupported-slot',
      `Armor slot "${from[1]!}" is not declared on rig contract "${rig.symbol.name}".`,
    );
  if (!src.sourceType || src.sourceType.key !== targetPort.type.key)
    return s.fail(
      item.span,
      'asset.socket-mismatch',
      'Connected socket contracts must match nominally and have explicit endpoints.',
    );
  s.unique(
    requiredConnected,
    to.join('.'),
    item.span,
    'asset.socket-cardinality',
    'Every required socket endpoint must connect exactly once.',
  );
  const providerKey = from.join('.');
  const count = (providerUseCount.get(providerKey) ?? 0) + 1;
  providerUseCount.set(providerKey, count);
  if (src.capacity === 'one' && count > 1)
    s.issue(
      item.span,
      'asset.socket-cardinality',
      'A one-capacity provider cannot feed multiple required endpoints.',
    );
  if (src.sourceInstance) {
    let targets = edges.get(from[0]!);
    if (!targets) edges.set(from[0]!, (targets = new Set()));
    targets.add(to[0]!);
  }
  return {
    fromInstance: from[0]!,
    fromPort: from[1]!,
    toInstance: to[0]!,
    toPort: to[1]!,
    span: item.span,
  };
};

const buildAssemblyConnections = (
  s: LowerScope,
  decl: AssetAssemblyDecl,
  instances: ReadonlyMap<string, AssemblyInstance>,
  rig: TypedRigContract,
): readonly TypedAssemblyConnection[] => {
  const connections: TypedAssemblyConnection[] = [];
  const requiredConnected = new Set<string>();
  const providerUseCount = new Map<string, number>();
  const edges = new Map<string, Set<string>>();
  for (const item of decl.connections) {
    const conn = buildAssemblyConnection(
      s,
      item,
      instances,
      rig,
      requiredConnected,
      providerUseCount,
      edges,
    );
    if (conn) connections.push(conn);
  }
  for (const [id, item] of instances)
    for (const port of item.component.ports)
      if (
        port.domain === 'socket' &&
        port.direction === 'requires' &&
        !requiredConnected.has(`${id}.${port.id}`)
      )
        s.issue(
          item.use.span,
          'asset.missing-socket-connection',
          'Every required socket port needs exactly one provider connection.',
        );
  checkGraphAcyclic(
    instances.keys(),
    (id) => edges.get(id) ?? [],
    () =>
      s.issue(
        decl.span,
        'asset.socket-cycle',
        'Socket provider connections must not form a cycle.',
      ),
  );
  return connections;
};

const buildAssemblyMotions = (
  s: LowerScope,
  decl: AssetAssemblyDecl,
  skeleton: TypedSkeleton,
): readonly AssetSymbolId[] => {
  const motionIds: AssetSymbolId[] = [];
  const motionKeys = new Set<string>();
  for (const ref of decl.motions) {
    const me = s.resolve(ref, 'motion');
    const motion = me ? s.tables.motions[me.symbol.key] : undefined;
    if (!motion) continue;
    s.unique(
      motionKeys,
      motion.symbol.key,
      ref.span,
      'asset.duplicate-motion',
      'An asset cannot select the same motion more than once.',
    );
    if (motion.rig.key !== skeleton.rig.key)
      s.issue(
        ref.span,
        'asset.nominal-mismatch',
        'Motion rig contract is incompatible with the assembly skeleton.',
      );
    motionIds.push(motion.symbol);
  }
  return motionIds;
};

const buildAssemblyHitzones = (s: LowerScope, decl: AssetAssemblyDecl): readonly TypedHitZone[] =>
  (decl.hitzones ?? []).map((hz) => {
    const val = hz.multiplier !== null ? s.scalar(hz.multiplier, 'ratio') : null;
    if (val !== null && val <= 0)
      s.issue(
        hz.multiplier!.span,
        'asset.invalid-hitzone-multiplier',
        `Hitzone "${hz.id}" multiplier must be > 0.`,
      );
    return {
      id: hz.id,
      bone: hz.bone.segments.join('.'),
      shape: hz.shape,
      multiplier: val ?? 1,
      tag: hz.tag ?? hz.id,
      span: hz.span,
    };
  });

const buildAssetAssembly = (s: LowerScope, entry: AssemblyEntry): TypedAssetAssembly | null => {
  const decl = entry.declaration as AssetAssemblyDecl;
  const settings = buildAssemblySettings(s, decl);
  const skelEntry = decl.skeleton ? s.resolve(decl.skeleton, 'skeleton') : null;
  if (!skelEntry)
    return s.fail(
      decl.span,
      'asset.missing-skeleton',
      'Asset assemblies require a concrete skeleton.',
    );
  const skeleton = s.tables.skeletons[skelEntry.symbol.key];
  const rig = skeleton ? s.tables.rigs[skeleton.rig.key] : undefined;
  if (!skeleton || !rig) return null;
  const instances = new Map<string, AssemblyInstance>();
  const typedUses: TypedAssetUse[] = [];
  for (const use of decl.uses) {
    const ce = s.resolve(use.component, 'component');
    const comp = ce ? s.tables.components[ce.symbol.key] : undefined;
    if (comp) typedUses.push(buildAssemblyUse(s, use, comp, skeleton, instances));
  }
  const hitzones = buildAssemblyHitzones(s, decl);
  return {
    symbol: entry.symbol,
    settings,
    skeleton: skeleton.symbol,
    motions: buildAssemblyMotions(s, decl, skeleton),
    uses: typedUses,
    connections: buildAssemblyConnections(s, decl, instances, rig),
    ...(hitzones.length > 0 ? { hitzones } : {}),
    span: decl.span,
  };
};

// ── Top-level HIR assembly ───────────────────────────────────────────────────────────────────

interface BuildSession {
  readonly diagnostics: AssetDiagnostic[];
  states: ReadonlyMap<string, BuildState>;
  declarations: number;
  treeNodes: number;
  treeLimitReported: boolean;
}

const indexFileState = (
  file: WorkspaceCompilationFile,
  imports: Map<string, string>,
  session: BuildSession,
  designBudget: { fields: number },
  issue: HirIssue,
): BuildState => {
  const symbols = new Map<string, AssemblyEntry>();
  const exports = new Map<string, AssemblyEntry>();
  const designs = new Map<string, DesignOwner>();
  const names = new Set<string>();
  for (const decl of file.unit.declarations) {
    if (names.has(decl.id))
      issue(
        file.identity.path,
        decl.span,
        'asset.duplicate-symbol',
        `Symbol "${decl.id}" is declared more than once.`,
      );
    names.add(decl.id);
    if (decl.kind === 'design') {
      designs.set(decl.id, indexDesignDecl(file, decl, designBudget, issue));
      if (imports.has(decl.id))
        issue(
          file.identity.path,
          decl.span,
          'asset.design-namespace',
          `Design "${decl.id}" conflicts with an import alias.`,
        );
      continue;
    }
    if (++session.declarations > ASSET_BUDGET.declarations) {
      issue(
        file.identity.path,
        decl.span,
        'asset.declaration-limit',
        'Selected asset closure exceeds the declaration budget.',
      );
      throw new AssetBudgetAbort();
    }
    const symbol: AssetSymbolId = {
      modulePath: file.identity.key,
      name: decl.id,
      kind: decl.kind,
      ...(decl.kind === 'socket-contract' && decl.role && { socketRole: decl.role }),
      key: [file.identity.key, decl.kind, decl.id].join('\u0000'),
    };
    const entry: AssemblyEntry = { symbol, declaration: decl, path: file.identity.path };
    symbols.set(decl.id, entry);
    if (decl.exported) exports.set(decl.id, entry);
  }
  return {
    path: file.identity.path,
    file,
    imports,
    direct: directNames(file),
    symbols,
    exports,
    designs,
  };
};

const indexClosureStates = (
  closure: WorkspaceCompilationClosure,
  session: BuildSession,
  issue: HirIssue,
): ReadonlyMap<string, BuildState> => {
  const edgeMaps = new Map<string, Map<string, string>>();
  for (const edge of closure.imports) {
    let aliases = edgeMaps.get(edge.importer.key);
    if (!aliases) edgeMaps.set(edge.importer.key, (aliases = new Map()));
    if (aliases.has(edge.alias))
      issue(
        edge.importer.path,
        { start: edge.source.start, end: edge.source.end },
        'asset.duplicate-import-alias',
        `Import alias "${edge.alias}" is declared more than once.`,
      );
    aliases.set(edge.alias, edge.target.key);
  }
  const designBudget = { fields: 0 };
  const states = new Map<string, BuildState>();
  for (const file of closure.files)
    states.set(
      file.identity.key,
      indexFileState(
        file,
        edgeMaps.get(file.identity.key) ?? new Map(),
        session,
        designBudget,
        issue,
      ),
    );
  return states;
};

const entriesOfKind = (states: ReadonlyMap<string, BuildState>, kind: AssetSymbolKind) => {
  const entries: { state: BuildState; entry: AssemblyEntry }[] = [];
  for (const state of states.values())
    for (const entry of state.symbols.values())
      if (entry.symbol.kind === kind) entries.push({ state, entry });
  return entries.sort((a, b) => compareText(a.entry.symbol.key, b.entry.symbol.key));
};

const resolveAssemblySymbol = (
  session: BuildSession,
  issue: HirIssue,
  state: AssemblyState,
  name: AssetQualifiedName,
  expected?: AssetSymbolKind,
): AssemblyEntry | null => {
  let entry: AssemblyEntry | undefined;
  const head = name.segments[0]!;
  const direct = (state as BuildState).direct.has(head);
  if (name.segments.length === 1 && !direct) entry = state.symbols.get(head);
  else if (name.segments.length === (direct ? 1 : 2)) {
    const targetKey = state.imports.get(head);
    entry =
      targetKey === undefined
        ? undefined
        : session.states.get(targetKey)?.exports.get(name.segments.at(-1)!);
  }
  if (!entry) {
    issue(
      state.path,
      name.span,
      'asset.unresolved-symbol',
      `Cannot resolve nominal symbol "${name.segments.join('.')}".`,
    );
    return null;
  }
  if (expected !== undefined && entry.symbol.kind !== expected) {
    issue(
      state.path,
      name.span,
      'asset.symbol-kind',
      `Symbol "${name.segments.join('.')}" is ${entry.symbol.kind}, expected ${expected}.`,
    );
    return null;
  }
  return entry;
};

const buildAllDeclarations = (
  context: AssemblyContext,
  states: ReadonlyMap<string, BuildState>,
): HirTables => {
  const scopes = new Map<BuildState, LowerScope>();
  const scopeOf = (st: BuildState) => {
    let sc = scopes.get(st);
    if (!sc) scopes.set(st, (sc = createLowerScope(context, st)));
    return sc;
  };
  const fill = <T extends { readonly symbol: AssetSymbolId }>(
    kind: AssetSymbolKind,
    target: Record<string, T>,
    build: (s: LowerScope, e: AssemblyEntry) => T | null,
  ) => {
    for (const item of entriesOfKind(states, kind)) {
      const val = build(scopeOf(item.state), item.entry);
      if (val) target[val.symbol.key] = val;
    }
  };
  const t = context.tables;
  fill('socket-contract', t.socketContracts, buildSocketContract);
  fill('rig-contract', t.rigs, buildRigContract);
  fill('skeleton', t.skeletons, buildSkeleton);
  fill('surface-contract', t.surfaceContracts, (s, e) =>
    e.declaration.kind === 'surface-contract' ? buildSurfaceContract(s, e, e.declaration) : null,
  );
  const resolveChart = resolveStyles(context, states, entriesOfKind(states, 'style'));
  fill('surface', t.surfaces, (s, e) => buildSurface(s, e, resolveChart));
  fill('component', t.components, buildComponent);
  fill('motion', t.motions, buildMotion);
  fill('asset', t.assets, buildAssetAssembly);
  return t;
};

const toSortedRecord = <T>(
  entries: Iterable<readonly [string, T]>,
): Readonly<Record<string, T>> => {
  const out = nullRecord<T>();
  for (const [k, v] of [...entries].sort(([a], [b]) => compareText(a, b))) out[k] = v;
  return out;
};

const assembleTypedHir = (
  closure: WorkspaceCompilationClosure,
  states: ReadonlyMap<string, BuildState>,
  t: HirTables,
): TypedAssetHir => {
  const modules = nullRecord<TypedAssetModule>();
  const symbols = nullRecord<AssetSymbolId>();
  for (const state of [...states.values()].sort((a, b) =>
    compareText(a.file.identity.key, b.file.identity.key),
  )) {
    const decls = [...state.symbols.values()]
      .sort((a, b) => compareText(a.symbol.key, b.symbol.key))
      .map((e) => e.symbol);
    modules[state.file.identity.key] = {
      path: state.path,
      id: state.file.identity.unitName,
      imports: toSortedRecord(state.imports),
      exports: toSortedRecord([...state.exports].map(([k, v]) => [k, v.symbol] as const)),
      declarations: decls,
    };
    for (const sym of decls) symbols[sym.key] = sym;
  }
  return deepFreeze({ rootPath: closure.root.identity.path, modules, symbols, ...t });
};

const validateRootAsset = (
  closure: WorkspaceCompilationClosure,
  rootState: BuildState,
  issue: HirIssue,
): void => {
  if (rootState.file.unit.kind !== 'asset')
    issue(
      rootState.path,
      rootState.file.unit.span,
      'asset.root-unit',
      'A selected workspace entry must be an asset source unit.',
    );
  const root = rootState.exports.get(closure.build.entryName);
  const rootAsset = root?.symbol.kind === 'asset' ? root : undefined;
  if (!rootAsset)
    issue(
      rootState.path,
      rootState.file.unit.span,
      'asset.root-export',
      `Selected entry must export asset "${closure.build.entryName}".`,
    );
  const rootAssets = [...rootState.symbols.values()].filter((e) => e.symbol.kind === 'asset');
  if (rootAsset && (rootAssets.length !== 1 || rootAssets[0]!.symbol.key !== rootAsset.symbol.key))
    issue(
      rootState.path,
      rootState.file.unit.span,
      'asset.root-export',
      'A selected source unit contains exactly the selected exported asset entry.',
    );
};

export const buildAssetHir = (closure: WorkspaceCompilationClosure): AssetHirResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const session: BuildSession = {
    diagnostics,
    states: new Map(),
    declarations: 0,
    treeNodes: 0,
    treeLimitReported: false,
  };
  const issue: HirIssue = (path, span, code, message, hint, details) => {
    if (diagnostics.length >= ASSET_BUDGET.diagnostics) throw new AssetBudgetAbort();
    diagnostics.push(
      freeze({
        ...declFailure(code, message, span, details),
        path,
        ...(hint !== undefined ? { hint } : {}),
      }),
    );
  };
  try {
    if (closure.files.length > ASSET_BUDGET.files) {
      issue(
        closure.root.identity.path,
        closure.root.unit.span,
        'asset.file-limit',
        'Selected asset closure exceeds the file budget.',
      );
      throw new AssetBudgetAbort();
    }
    const states = indexClosureStates(closure, session, issue);
    session.states = states;
    const rootState = states.get(closure.root.identity.key);
    if (!rootState) throw new TypeError('Sealed closure omitted its root state.');
    resolveClosureDesigns(states, issue);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    validateRootAsset(closure, rootState, issue);
    const tables: HirTables = {
      socketContracts: nullRecord(),
      rigs: nullRecord(),
      skeletons: nullRecord(),
      surfaceContracts: nullRecord(),
      surfaces: nullRecord(),
      components: nullRecord(),
      motions: nullRecord(),
      assets: nullRecord(),
    };
    const context: AssemblyContext = {
      issue,
      errorCount: () => session.diagnostics.length,
      tables,
      chargeTree: (path, span, count) => {
        session.treeNodes += count;
        if (session.treeNodes <= ASSET_BUDGET.treeNodes) return;
        if (!session.treeLimitReported) {
          session.treeLimitReported = true;
          issue(
            path,
            span,
            'asset.tree-limit',
            'Selected asset closure exceeds the semantic tree budget.',
          );
        }
        throw new AssetBudgetAbort();
      },
      resolve: (state, name, expected) =>
        resolveAssemblySymbol(session, issue, state, name, expected),
    };
    const declarations = buildAllDeclarations(context, states);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    return freeze({ ok: true as const, hir: assembleTypedHir(closure, states, declarations) });
  } catch (error) {
    if (!(error instanceof AssetBudgetAbort)) throw error;
    return freeze({ ok: false, diagnostics: freeze([...diagnostics].sort(compareDiagnostics)) });
  }
};
