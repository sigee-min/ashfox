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
  AssetMotionIkDecl,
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
  type GeometryOption,
} from '../../../project/program/asset/geometryKinds';
import type {
  ChartBody,
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureDecl,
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
  compareDiagnostics,
  directNames,
  exactUnitVector,
  exactZeroUnitVector,
  fractionToFloat,
  identityTypedFrame,
  createExactFrame,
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
  type TypedRigAnchor,
  type TypedRigChain,
  type TypedRigContract,
  type TypedRigIkLimb,
  type TypedRigSocket,
  type TypedSkeleton,
  type TypedSocketBinding,
  type TypedSocketContract,
  type TypedSurface,
  type TypedSurfaceContract,
  type TypedWaveBinding,
} from './ir';
import { isFillToneProperty } from './textureRaster';
import {
  assetBooleanValue,
  assetExactNumber,
  assetNumberValue,
  checkAssetExpression,
  dottedExprName,
  evaluateAssetExpression,
  exprChildren,
  toAssetCanonicalNumber,
  type AssetBooleanValue,
  type AssetExpectedType,
  type AssetExpressionTypeEnvironment,
  type AssetNumberValue,
  type AssetScalarValueType,
  type AssetValue,
} from './value';

// ── Shared HIR helpers & single-pass module/design resolution ────────────────────────────────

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

interface AssemblyContext {
  readonly issue: HirIssue;
  readonly errorCount: () => number;
  readonly resolve: (
    state: AssemblyState,
    name: AssetQualifiedName,
    expected?: AssetSymbolKind,
  ) => AssemblyEntry | null;
  readonly chargeTree: (path: string, span: SourceSpan, count: number) => void;
}

const EMPTY_ENV: ReadonlyMap<string, never> = new Map<string, never>();

const reportValueDiagnostics = (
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

const checkHirExpr = (
  expr: ProgramExpr,
  expected: AssetExpectedType,
  env: AssetExpressionTypeEnvironment,
  path: string,
  issue: HirIssue,
): boolean => {
  const res = checkAssetExpression(expr, env, expected);
  if (!res.ok) reportValueDiagnostics(res.diagnostics, path, issue);
  return res.ok;
};

const evalConst = (
  expr: ProgramExpr,
  type: AssetValueType,
  path: string,
  issue: HirIssue,
): AssetValue | null => {
  const res = evaluateAssetExpression(expr, EMPTY_ENV, type);
  if (res.ok) return res.value;
  reportValueDiagnostics(res.diagnostics, path, issue);
  return null;
};

const nameValue = (expr: ProgramExpr | undefined): string | null =>
  expr?.kind === 'name' ? expr.value : null;

interface LowerScope {
  readonly context: AssemblyContext;
  readonly state: AssemblyState;
  readonly path: string;
  readonly issue: (
    span: SourceSpan,
    code: string,
    message: string,
    hint?: string,
    details?: DiagnosticDetails,
  ) => void;
  readonly unique: (
    seen: Set<string>,
    id: string,
    span: SourceSpan,
    code: string,
    message: string,
  ) => boolean;
  readonly resolve: (name: AssetQualifiedName, expected?: AssetSymbolKind) => AssemblyEntry | null;
  readonly resolveIn: <T>(
    ref: AssetQualifiedName,
    kind: AssetSymbolKind,
    table: Readonly<Record<string, T>>,
    missingMsg: string,
  ) => Readonly<{ readonly entry: AssemblyEntry; readonly value: T }> | null;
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
    issue,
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
      if (entry === null) return null;
      const value = table[entry.symbol.key];
      if (value !== undefined) return { entry, value };
      issue(ref.span, 'asset.internal-reference', missingMsg);
      return null;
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
        ? freeze([
            toFloat(val.values[0]!),
            toFloat(val.values[1]!),
            toFloat(val.values[2]!),
          ] as const)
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

const readSinglePropField = (
  s: LowerScope,
  map: ReadonlyMap<string, AssetPropertyDecl>,
  spec: PropFieldSpec,
): unknown => {
  if (spec[2] === 'scalar') return s.optScalar(map.get(spec[0]), spec[3]) ?? spec[4];
  if (spec[2] === 'vec3') {
    const p = map.get(spec[0]);
    return (p ? s.vec3(p.value, spec[3]) : undefined) ?? spec[4];
  }
  const v = nameValue(map.get(spec[0])?.value);
  return (v === 'x' || v === 'y' || v === 'z' ? v : undefined) ?? spec[3];
};

const propsOf = (s: LowerScope, props: readonly AssetPropertyDecl[]) => {
  const map = new Map(props.map((p) => [p.name, p]));
  return {
    map,
    get: (k: string) => map.get(k),
    has: (k: string) => map.has(k),
    name: (k: string) => nameValue(map.get(k)?.value),
    scalar: (k: string, types: ScalarCandidates) => s.optScalar(map.get(k), types),
    readFields: (specs: readonly PropFieldSpec[]): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const spec of specs) {
        const val = readSinglePropField(s, map, spec);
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

const checkGraphAcyclic = (
  ids: Iterable<string>,
  neighbors: (id: string) => Iterable<string>,
  onCycle: (id: string) => void,
): void => {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) return onCycle(id);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const next of neighbors(id)) visit(next);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
};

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
    return freeze({
      kind: 'number',
      numerator: value.value.numerator,
      denominator: value.value.denominator,
      unit: value.value.unit,
      rawUnit: value.value.unit,
      text: '',
      span,
    });
  if (value.kind === 'vector')
    return freeze({
      kind: 'vector',
      values: freeze(value.values.map((c) => designLiteral(c, span))),
      span,
    });
  return freeze({ kind: value.kind, value: value.value, span }) as ProgramExpr;
};

const indexDesignDeclaration = (
  file: WorkspaceCompilationFile,
  declaration: AssetDesignDecl,
  budget: { fields: number },
  issue: HirIssue,
): DesignOwner => {
  const members = new Set<string>();
  for (const member of [...declaration.fields, ...declaration.checks]) {
    if (++budget.fields > ASSET_BUDGET.declarations) {
      issue(
        file.identity.path,
        member.span,
        'asset.design-limit',
        'Design fields and checks exceed the closure budget.',
      );
      throw new AssetBudgetAbort();
    }
    if (members.has(member.id))
      issue(
        file.identity.path,
        member.span,
        'asset.design-duplicate-field',
        `Design member "${member.id}" has multiple owners.`,
      );
    members.add(member.id);
  }
  return freeze({
    file,
    declaration,
    fields: new Map(declaration.fields.map((f) => [f.id, f])),
  });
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

const skipSlotSubstitution = (entry: unknown): boolean =>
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
  const index = 'xyz'.indexOf(target.axis);
  if (value.kind !== 'vector' || value.values[index] === undefined) {
    state.issue(
      ownerState.path,
      expr.span,
      'asset.design-axis',
      `Design reference "${name}" selects an unavailable vector axis.`,
    );
    return null;
  }
  return designLiteral(value.values[index]!, expr.span);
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
    if (isFillToneProperty(scope, item) || (skipSlot && skipSlotSubstitution(item))) continue;
    const next = transformDesignValue(state, ownerState, item, depth + 1);
    if (next !== item) {
      out ??= input.slice();
      out[i] = next;
    }
  }
  return (out !== null ? freeze(out) : Object.isFrozen(input) ? input : freeze(input.slice())) as T;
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
  return (out !== null ? freeze(out) : Object.isFrozen(input) ? input : freeze({ ...input })) as T;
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

const evaluateOwnerDesigns = (
  state: DesignEvalState,
  ownerState: BuildState,
  owner: DesignOwner,
): void => {
  for (const field of owner.fields.values()) evaluateDesignField(state, owner, field);
  for (const check of owner.declaration.checks) {
    const value = evalConst(
      transformDesignValue(state, ownerState, check.value),
      'bool',
      ownerState.path,
      state.issue,
    );
    if (value?.kind === 'boolean' && !value.value)
      state.issue(
        ownerState.path,
        check.span,
        'asset.design-check',
        `Design check "${owner.declaration.id}.${check.id}" failed.`,
      );
  }
};

const validateModuleDirectBindings = (
  ownerState: BuildState,
  states: ReadonlyMap<string, BuildState>,
  issue: HirIssue,
): void => {
  for (const item of ownerState.file.unit.imports) {
    if (item.binding !== 'direct') continue;
    const targetKey = ownerState.imports.get(item.alias);
    const target = targetKey === undefined ? undefined : states.get(targetKey);
    const exported =
      target !== undefined &&
      (target.exports.has(item.alias) ||
        target.designs.get(item.alias)?.declaration.exported === true);
    if (!exported)
      issue(ownerState.path, item.span, 'asset.unresolved-symbol', `Cannot import ${item.alias}.`);
    if (ownerState.symbols.has(item.alias) || ownerState.designs.has(item.alias))
      issue(
        ownerState.path,
        item.span,
        'asset.duplicate-symbol',
        `Import conflicts with ${item.alias}.`,
      );
  }
};

const elaborateModuleDeclarations = (state: DesignEvalState, ownerState: BuildState): void => {
  for (const [id, entry] of ownerState.symbols) {
    const decl = entry.declaration;
    if (decl.kind === 'component') {
      for (const binding of [...decl.parameters, ...decl.ports]) {
        if (ownerState.designs.has(binding.id) || ownerState.imports.has(binding.id))
          state.issue(
            ownerState.path,
            binding.span,
            'asset.design-namespace',
            `Component binding "${binding.id}" conflicts with a design or import namespace.`,
          );
      }
    }
    const nextDecl = transformDesignValue(state, ownerState, decl);
    if (nextDecl === decl) continue;
    const nextEntry = freeze({ ...entry, declaration: nextDecl });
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
  if (expr === undefined || expr.kind !== 'vector' || expr.values.length !== 3) {
    s.issue(
      expr?.span ?? ownerSpan,
      'asset.invalid-frame',
      'Frame axes require exact three-component signed integer vectors.',
    );
    return null;
  }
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
  return values.length === 3
    ? (freeze([values[0]!, values[1]!, values[2]!]) as AssetSignedAxis)
    : null;
};

const readFrameOrigin = (
  s: LowerScope,
  expr: ProgramExpr | undefined,
): AssetExactUnitVector | null => {
  if (expr === undefined) return exactZeroUnitVector();
  const val = s.eval(expr, 'vec3<unit>');
  if (val === null) return null;
  const vec = exactUnitVector(val);
  if (vec === null)
    s.issue(expr.span, 'asset.invalid-frame', 'Frame origin requires an exact vec3<unit>.');
  return vec;
};

const readFramePropertyMap = (s: LowerScope, declaration: AssetFrameDecl) => {
  const properties = new Map<string, AssetFrameDecl['properties'][number]>();
  for (const prop of declaration.properties) {
    if (properties.has(prop.name))
      s.issue(
        prop.span,
        'asset.duplicate-frame-field',
        `Frame field "${prop.name}" is declared more than once.`,
      );
    else properties.set(prop.name, prop);
    if (!FRAME_FIELDS.has(prop.name))
      s.issue(
        prop.span,
        'asset.invalid-frame',
        'Frames only accept at, x_axis, y_axis, and z_axis fields.',
      );
  }
  return properties;
};

const buildTypedFrame = (
  s: LowerScope,
  declaration: AssetFrameDecl | null,
  explicitOrigin: ProgramExpr | null,
  required: boolean,
  ownerSpan: SourceSpan,
  handedness: 'right' | 'left',
): TypedFrame | null => {
  if (declaration === null) {
    if (required) {
      s.issue(ownerSpan, 'asset.missing-frame', 'This declaration requires an explicit frame.');
      return null;
    }
    if (explicitOrigin === null) return identityTypedFrame();
    const o = readFrameOrigin(s, explicitOrigin);
    return o === null ? null : freeze({ ...identityTypedFrame(), origin: o });
  }
  const properties = readFramePropertyMap(s, declaration);
  if (explicitOrigin !== null && properties.has('at')) {
    s.issue(
      properties.get('at')!.span,
      'asset.duplicate-frame-origin',
      'A frame cannot combine a separate origin with a frame origin.',
    );
    return null;
  }
  const x = readFrameAxis(s, properties.get('x_axis')?.value, declaration.span);
  const y = readFrameAxis(s, properties.get('y_axis')?.value, declaration.span);
  const z = readFrameAxis(s, properties.get('z_axis')?.value, declaration.span);
  const o = readFrameOrigin(s, explicitOrigin ?? properties.get('at')?.value);
  if (x === null || y === null || z === null || o === null) return null;
  const frame = createExactFrame(o, x, y, z, handedness === 'right' ? 1 : -1);
  if (frame === null)
    s.issue(
      declaration.span,
      'asset.invalid-frame',
      'Frame axes must be signed orthonormal axes with the declared handedness.',
    );
  return frame;
};

// ── Socket contracts, rig contracts & skeletons ──────────────────────────────────────────────

const buildSocketContract = (s: LowerScope, entry: AssemblyEntry): TypedSocketContract | null => {
  const decl = entry.declaration as AssetSocketContractDecl;
  const frame = s.frame(decl.frame, decl.handedness, decl.span);
  if (frame === null) return null;
  if (frame.origin.some((v) => v.numerator !== 0n)) {
    s.issue(
      decl.frame?.span ?? decl.span,
      'asset.socket-contract-origin',
      'Socket contract frames must have an exact zero origin.',
    );
    return null;
  }
  return freeze({ symbol: entry.symbol, handedness: decl.handedness, frame, span: decl.span });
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
    if (range === null) continue;
    const min = s.scalar(range[0], 'degree');
    const max = s.scalar(range[1], 'degree');
    if (min === null || max === null) continue;
    if (min > max)
      s.issue(
        range[0].span,
        'asset.invalid-property',
        'Joint limit minimum must not exceed maximum.',
      );
    else out[axis] = freeze([min, max] as const);
  }
  return Object.keys(out).length > 0 ? freeze(out) : null;
};

const readLocalJointRef = (
  s: LowerScope,
  ref: AssetRigContractDecl['joints'][number]['parent'],
  code: 'asset.invalid-joint-parent' | 'asset.invalid-joint-mirror',
  message: string,
): string | null => {
  if (ref === null) return null;
  if (ref.segments.length === 1) return ref.segments[0]!;
  s.issue(ref.span, code, message);
  return null;
};

const validateJointMirror = (
  s: LowerScope,
  joint: TypedRigContract['joints'][string],
  joints: TypedRigContract['joints'],
): void => {
  if (joint.mirror === null) return;
  const other = joints[joint.mirror];
  if (joint.mirror === joint.id)
    s.issue(
      joint.span,
      'asset.invalid-joint-mirror',
      `Rig joint "${joint.id}" cannot mirror itself.`,
    );
  else if (other === undefined || other.mirror !== joint.id)
    s.issue(
      joint.span,
      'asset.invalid-joint-mirror',
      `Rig joint "${joint.id}" requires a reciprocal mirror pair.`,
    );
  else if (
    joint.id < other.id &&
    (joint.channels.length !== other.channels.length ||
      joint.channels.some((c) => !other.channels.includes(c)))
  )
    s.issue(
      joint.span,
      'asset.mirror-channel-mismatch',
      `Mirrored joints "${joint.id}" and "${other.id}" must expose identical channels.`,
    );
};

const validateRigJoints = (
  s: LowerScope,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
): void => {
  for (const joint of Object.values(joints)) {
    if (joint.parent !== null && joints[joint.parent] === undefined)
      s.issue(
        joint.span,
        'asset.missing-joint-parent',
        `Rig joint "${joint.id}" names a missing parent "${joint.parent}".`,
      );
    validateJointMirror(s, joint, joints);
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
  const upper = ik.chain[0].segments[0] ?? '';
  const lower = ik.chain[1].segments[0] ?? '';
  if (upper === lower || !joints[upper] || joints[lower]?.parent !== upper) {
    s.issue(
      ik.span,
      'asset.missing-ik-joint',
      `IK limb "${ik.id}" requires "${lower}" to be a direct child of "${upper}".`,
    );
    return null;
  }
  const endEffector =
    ik.endEffector === null ? onlyChildren.get(lower) : ik.endEffector.segments[0];
  if (
    !endEffector ||
    endEffector === upper ||
    endEffector === lower ||
    joints[endEffector]?.parent !== lower
  ) {
    s.issue(
      ik.span,
      'asset.missing-ik-joint',
      `IK limb "${ik.id}" requires a distinct end_effector directly under "${lower}". Specify it unless that joint has exactly one child.`,
    );
    return null;
  }
  return freeze({
    id: ik.id,
    chain: freeze([upper, lower] as const),
    endEffector,
    pole: ik.pole ? (s.vec3(ik.pole, 'vec3<ratio>') ?? [0, 0, -1]) : ([0, 0, -1] as const),
    ground: ik.ground ? s.scalar(ik.ground, 'unit') : null,
    mirror: ik.mirror?.segments[0] ?? null,
    span: ik.span,
  });
};

const buildRigJoint = (
  s: LowerScope,
  handedness: AssetRigContractDecl['handedness'],
  joint: AssetRigContractDecl['joints'][number],
): TypedRigContract['joints'][string] | null => {
  const jf = s.frame(joint.frame, handedness, joint.span);
  const parent = readLocalJointRef(
    s,
    joint.parent,
    'asset.invalid-joint-parent',
    'Rig joint parents are local semantic joint names.',
  );
  const mirror = readLocalJointRef(
    s,
    joint.mirror,
    'asset.invalid-joint-mirror',
    'Rig mirror pairs are local semantic joint names.',
  );
  if (new Set(joint.channels).size !== joint.channels.length)
    s.issue(
      joint.span,
      'asset.duplicate-joint-channel',
      'A rig joint cannot declare the same transform channel twice.',
    );
  const limits = readJointLimits(s, joint.limits);
  return jf === null
    ? null
    : freeze({
        id: joint.id,
        parent,
        ...jointBinding(joint),
        frame: jf,
        channels: freeze([...joint.channels]),
        mirror,
        limits,
        span: joint.span,
      });
};

const buildRigSocket = (
  s: LowerScope,
  socket: AssetRigContractDecl['sockets'][number],
  joints: TypedRigContract['joints'],
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
): TypedRigSocket | null => {
  const resolved = s.resolveIn(
    socket.contract,
    'socket-contract',
    socketContracts,
    'Resolved socket contract is missing from the typed HIR index.',
  );
  const joint = socket.joint.segments.length === 1 ? socket.joint.segments[0]! : '';
  if (socket.joint.segments.length !== 1 || joints[joint] === undefined)
    s.issue(
      socket.joint.span,
      'asset.missing-socket-joint',
      'Rig sockets must bind one local semantic joint.',
    );
  if (!resolved) return null;
  const lf = s.frame(socket.frame, resolved.value.handedness, socket.span);
  return lf !== null && joint !== ''
    ? freeze({
        contract: resolved.entry.symbol,
        joint,
        capacity: socket.capacity,
        frame: lf,
        span: socket.span,
      })
    : null;
};

const buildRigChain = (
  s: LowerScope,
  chain: AssetRigContractDecl['chains'][number],
  joints: TypedRigContract['joints'],
): TypedRigChain => {
  const ids: string[] = [];
  for (const ref of chain.joints) {
    const id = ref.segments.length === 1 ? ref.segments[0]! : '';
    if (id === '' || joints[id] === undefined)
      s.issue(
        ref.span,
        'asset.missing-chain-joint',
        `Chain "${chain.id}" references missing joint "${id}".`,
      );
    else ids.push(id);
  }
  return freeze({ id: chain.id, joints: freeze(ids), span: chain.span });
};

const buildRigAnchor = (
  s: LowerScope,
  anchor: AssetRigContractDecl['anchors'][number],
  joints: TypedRigContract['joints'],
): TypedRigAnchor | null => {
  const joint = anchor.joint.segments[0] ?? '';
  if (joints[joint] === undefined) {
    s.issue(
      anchor.joint.span,
      'asset.missing-anchor-joint',
      `Rig anchor "${anchor.id}" references missing joint "${joint}".`,
    );
    return null;
  }
  return freeze({
    id: anchor.id,
    ...(anchor.role && { role: anchor.role }),
    joint,
    offset: anchor.offset
      ? (s.vec3(anchor.offset, 'vec3<unit>') ?? [0, 0, 0])
      : ([0, 0, 0] as const),
    span: anchor.span,
  });
};

const dupRig = (noun: string) => (id: string) => `Rig ${noun} "${id}" is declared more than once.`;

const buildRigContract = (
  s: LowerScope,
  entry: AssemblyEntry,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
): TypedRigContract | null => {
  const decl = entry.declaration as AssetRigContractDecl;
  const frame = s.frame(decl.frame, decl.handedness, decl.span);
  const joints = collectRecord(s, decl.joints, 'asset.duplicate-joint', dupRig('joint'), (j) =>
    buildRigJoint(s, decl.handedness, j),
  );
  validateRigJoints(s, decl, joints);
  const sockets = collectRecord(s, decl.sockets, 'asset.duplicate-socket', dupRig('socket'), (sk) =>
    buildRigSocket(s, sk, joints, socketContracts),
  );
  const chains = collectRecord(s, decl.chains, 'asset.duplicate-chain', dupRig('chain'), (ch) =>
    buildRigChain(s, ch, joints),
  );
  const onlyChildren = new Map<string, string | null>();
  if (decl.ikLimbs.length) {
    for (const { id, parent } of Object.values(joints))
      if (parent !== null) onlyChildren.set(parent, onlyChildren.has(parent) ? null : id);
  }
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
  return frame === null
    ? null
    : freeze({
        symbol: entry.symbol,
        frame,
        handedness: decl.handedness,
        joints: freeze(joints),
        sockets: freeze(sockets),
        chains: freeze(chains),
        ikLimbs: freeze(ikLimbs),
        anchors: freeze(anchors),
        span: decl.span,
      });
};

const buildSkeleton = (
  s: LowerScope,
  entry: AssemblyEntry,
  rigs: Readonly<Record<string, TypedRigContract>>,
): TypedSkeleton | null => {
  const decl = entry.declaration as AssetSkeletonDecl;
  const resolved = s.resolveIn(
    decl.implements,
    'rig-contract',
    rigs,
    'Resolved rig contract is missing from the typed HIR index.',
  );
  if (!resolved) return null;
  const rig = resolved.value;
  const binds = nullRecord<TypedSkeleton['binds'][string]>();
  for (const binding of decl.binds) {
    if (binds[binding.joint] !== undefined)
      s.issue(
        binding.span,
        'asset.duplicate-skeleton-bind',
        `Skeleton joint "${binding.joint}" is bound more than once.`,
      );
    if (rig.joints[binding.joint] === undefined) {
      s.issue(
        binding.span,
        'asset.unknown-skeleton-joint',
        `Skeleton binds a joint outside rig "${binding.joint}".`,
      );
      continue;
    }
    const frame = s.frame(binding.frame, rig.handedness, binding.span, binding.parentOrigin);
    if (frame !== null) binds[binding.joint] = frame;
  }
  for (const joint of Object.keys(rig.joints)) {
    if (binds[joint] === undefined)
      s.issue(
        decl.span,
        'asset.missing-skeleton-bind',
        `Skeleton must implement semantic joint "${joint}" exactly once.`,
      );
  }
  return freeze({ symbol: entry.symbol, rig: rig.symbol, binds: freeze(binds), span: decl.span });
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

const stmtWeight = (s: ProgramChartStatement): number => {
  if (s.kind === 'face') return s.statements.reduce((sum, c) => sum + stmtWeight(c), 1);
  if (s.kind === 'pattern' || s.kind === 'stamp') return 1 + s.properties.length;
  if (s.kind === 'mask') return s.source.kind === 'inline' ? 1 + s.source.shapes.length : 1;
  return 1;
};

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

const applyInheritedStyleStmt = (
  inherited: ProgramChartStatement,
  removals: ReadonlySet<StyleAlgorithm> | null,
  overrides: ReadonlyMap<ReturnType<typeof stmtKey>, ProgramChartStatement>,
  replaced: Set<ReturnType<typeof stmtKey>>,
  result: ProgramChartStatement[],
): void => {
  if (inherited.kind === 'pattern' && removals?.has(inherited.algorithm)) return;
  const id = stmtKey(inherited);
  const next = overrides.get(id);
  if (next?.kind === 'mask') return;
  if (!next) result.push(inherited);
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
  const removesAny = removals !== null && [...removals].some((a) => base.patterns.has(a));
  if (!body.statements.length && !removesAny) return base.statements;
  charge(base.weight + body.statements.length);
  const overrides = new Map(body.statements.map((s) => [stmtKey(s), s]));
  const result: ProgramChartStatement[] = [];
  const replaced = new Set<ReturnType<typeof stmtKey>>();
  for (const inherited of base.statements)
    applyInheritedStyleStmt(inherited, removals, overrides, replaced, result);
  for (const own of body.statements) if (!replaced.has(stmtKey(own))) result.push(own);
  return freeze(result);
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
  statements: readonly ProgramChartStatement[],
): void => {
  for (const item of statements) {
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
    maskCount += 1;
    if (maskCount === 2)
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
    statements[index] = freeze({
      ...stmt,
      source: freeze({ kind: 'inline' as const, shapes: decl.shapes }),
    });
  });
  return statements ? { ...body, statements: freeze(statements) } : body;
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

const resolveSingleChart = (
  context: AssemblyContext,
  cache: ReadonlyMap<AssemblyEntry, StyleBody>,
  state: AssemblyState,
  chart: SourceChart,
): ProgramTextureChart => {
  const body = bindBodyMasks(context, state, chart);
  const entry = chart.parent && context.resolve(state, chart.parent, 'style');
  const base = entry ? cache.get(entry) : undefined;
  const charge = (count: number) => context.chargeTree(state.path, chart.span, count);
  const statements = base ? mergeStyleBody(base, body, charge) : body.statements;
  if (base && statements === base.statements) charge(base.weight);
  if (base && chart.layout === 'flat' && statements.some((s) => s.kind === 'face')) {
    context.issue(
      state.path,
      chart.span,
      'asset.invalid-scope',
      'Flat charts cannot inherit face scopes.',
    );
  }
  return freeze({
    kind: 'chart',
    id: chart.id,
    span: chart.span,
    layout: chart.layout,
    statements,
  });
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
    resolve: (state, chart) => resolveSingleChart(context, cache, state, chart),
  };
};

const readPositiveTexel = (s: LowerScope, expr: ProgramExpr): AssetTexelValue | null => {
  const value = s.eval(expr, 'texel');
  if (
    value?.kind !== 'number' ||
    value.type !== 'texel' ||
    value.value.denominator !== 1n ||
    value.value.numerator <= 0n
  ) {
    s.issue(
      expr.span,
      'asset.invalid-size',
      'Atlas and chart dimensions require positive integral texel values.',
    );
    return null;
  }
  return value as AssetTexelValue;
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
        if (chart.size.kind !== 'vector' || chart.size.values.length !== 2) {
          s.issue(
            chart.span,
            'asset.invalid-size',
            'Chart size requires (width, height) in pixels.',
          );
          return null;
        }
        width = readPositiveTexel(s, chart.size.values[0]!);
        height = readPositiveTexel(s, chart.size.values[1]!);
        if (width === null || height === null) return null;
      }
      return freeze({
        id: chart.id,
        layout: chart.layout,
        width,
        height,
        coverage: chart.coverage,
        span: chart.span,
      });
    },
  );
  return decl.material === null
    ? null
    : freeze({
        symbol: entry.symbol,
        charts: freeze(charts),
        material: decl.material,
        span: decl.span,
      });
};

const readStaticTexelInt = (expr: ProgramExpr): bigint | null => {
  if (expr.kind === 'unary') {
    const val = readStaticTexelInt(expr.operand);
    return val === null ? null : expr.operator === '-' ? -val : val;
  }
  if (expr.kind !== 'number' || expr.unit !== 'texel' || expr.denominator === 0n) return null;
  const d = expr.denominator < 0n ? -expr.denominator : expr.denominator;
  const n = expr.denominator < 0n ? -expr.numerator : expr.numerator;
  return n % d === 0n ? n / d : null;
};

type SurfaceChartInfo = {
  layout: ProgramTextureChart['layout'];
  maskSpan: SourceSpan | null;
  origin: readonly [bigint, bigint] | null;
  originSpan: SourceSpan;
  span: SourceSpan;
};

type SurfaceIssue = (span: SourceSpan, code: string, message: string) => void;

const readChartOrigin = (stmt: ProgramTextureChart, issue: SurfaceIssue) => {
  const atProp =
    stmt.statements.find((e): e is ProgramProperty => e.kind === 'property' && e.name === 'at') ??
    null;
  const originSpan = atProp?.span ?? stmt.span;
  if (atProp === null) return { origin: null, originSpan };
  let origin: readonly [bigint, bigint] | null = null;
  if (atProp.value.kind === 'vector' && atProp.value.values.length === 2) {
    const x = readStaticTexelInt(atProp.value.values[0]!);
    const y = readStaticTexelInt(atProp.value.values[1]!);
    if (x !== null && y !== null) origin = [x, y];
  }
  if (origin === null)
    issue(
      originSpan,
      'asset.invalid-chart-origin',
      'Surface chart origins require exactly two integral texel coordinates.',
    );
  return { origin, originSpan };
};

const validateConcreteChart = (
  chart: TypedChartAbi,
  concrete: SurfaceChartInfo | undefined,
  fallbackSpan: SourceSpan,
  issue: SurfaceIssue,
): void => {
  if (concrete === undefined)
    return issue(
      fallbackSpan,
      'asset.missing-chart',
      `Surface texture is missing ABI chart "${chart.id}".`,
    );
  if (concrete.layout !== chart.layout)
    issue(
      concrete.span,
      'asset.chart-layout-mismatch',
      `Surface chart "${chart.id}" has the wrong layout.`,
    );
  if (concrete.origin !== null && (concrete.origin[0] < 0n || concrete.origin[1] < 0n))
    issue(
      concrete.originSpan,
      'asset.chart-out-of-bounds',
      `Surface chart "${chart.id}" lies outside its texture atlas.`,
    );
  if (chart.coverage === 'binary' && concrete.maskSpan === null)
    issue(
      concrete.span,
      'asset.missing-coverage',
      `Binary chart "${chart.id}" requires an explicit mask.`,
    );
  if (concrete.maskSpan !== null && concrete.layout !== 'flat')
    issue(concrete.maskSpan, 'asset.chart-coverage-mismatch', 'Only flat charts can use masks.');
  if (chart.coverage === 'opaque' && concrete.maskSpan !== null)
    issue(
      concrete.maskSpan,
      'asset.chart-coverage-mismatch',
      `Opaque chart "${chart.id}" cannot declare transparent coverage.`,
    );
};

const collectConcreteCharts = (
  texture: ProgramTextureDecl | null,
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
  definition: TypedSurfaceContract,
  ownerSpan: SourceSpan,
  issue: SurfaceIssue,
): void => {
  const texture = source?.payload ?? null;
  if (texture === null)
    issue(
      ownerSpan,
      'asset.missing-surface-texture',
      'A concrete surface must directly own an explicit texture payload.',
    );
  const charts = collectConcreteCharts(texture, issue);
  for (const chart of Object.values(definition.charts))
    validateConcreteChart(chart, charts.get(chart.id), source?.span ?? ownerSpan, issue);
  for (const [id, concrete] of charts) {
    if (definition.charts[id] === undefined)
      issue(
        concrete.span,
        'asset.unknown-chart',
        `Surface texture declares chart "${id}" outside its ABI.`,
      );
  }
  if (texture !== null && texture.statements.length === 0)
    issue(texture.span, 'asset.missing-chart', 'Surface texture must contain its ABI charts.');
};

const resolveStampDecl = (
  s: LowerScope,
  stamp: ProgramTextureStampDecl,
): ProgramTextureStampDecl => {
  if (stamp.source.kind === 'inline') return stamp;
  const { target, args } = stamp.source;
  const template = s.resolve(target, 'stamp')?.declaration;
  if (template?.kind !== 'stamp') return stamp;
  if (args.length !== template.parameters.length) {
    s.issue(
      stamp.span,
      'asset.stamp-arity',
      `Expected ${template.parameters.length} stamp color arguments.`,
    );
    return stamp;
  }
  const roles = new Map(template.parameters.map((key, i) => [key, args[i]!]));
  const layers = template.body.layers.map((layer) =>
    freeze({
      ...layer,
      fill: roles.get(layer.fill.value) ?? freeze({ ...layer.fill, span: target.span }),
    }),
  );
  return freeze({ ...stamp, source: freeze({ ...template.body, layers: freeze(layers) }) });
};

const buildUnloweredTextureSource = (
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
  return freeze({
    kind: 'unlowered-texture-source',
    stylePath: resolveChart.stylePath,
    payload: freeze({ ...decl.texture, statements: freeze(statements) }),
    span: decl.texture.span,
  });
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
      .map((chart) => ({
        kind: 'chart-abi',
        id: chart.id,
        layout: chart.layout,
        size: null,
        coverage: chart.statements.some((st) => st.kind === 'mask') ? 'binary' : 'opaque',
        span: chart.span,
      })),
  });

const buildSurface = (
  s: LowerScope,
  entry: AssemblyEntry,
  contracts: Record<string, TypedSurfaceContract>,
  resolveChart: ChartResolver,
): TypedSurface | null => {
  const decl = entry.declaration as AssetSurfaceDecl;
  const contractEntry =
    decl.contract === null ? entry : s.resolve(decl.contract, 'surface-contract');
  if (!contractEntry) return null;
  const textureSource = buildUnloweredTextureSource(s, decl, resolveChart);
  const contract =
    decl.contract === null
      ? inferSurfaceContract(s, entry, decl, textureSource)
      : contracts[contractEntry.symbol.key];
  if (!contract) return null;
  if (decl.contract === null) contracts[entry.symbol.key] = contract;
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
  return freeze({
    symbol: entry.symbol,
    contract: contract.symbol,
    textureSource,
    material: decl.material ?? contract.material,
    ...(decl.materialProperties !== undefined
      ? { materialProperties: decl.materialProperties }
      : {}),
    span: decl.span,
  });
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

const compileGeomOption = (
  spec: GeometryOption,
  property: AssetGeometryProperty,
  ctx: GeometryCompileContext,
): TypedGeometryStatement | null => {
  const val = property.value;
  if (val.kind !== 'name' || !spec.allowed.includes(val.value)) {
    ctx.s.issue(
      val.span,
      'asset.invalid-geometry-property',
      `Property "${property.name}" must be one of ${spec.allowed.join(', ')}.`,
      docsHint('model'),
      val.kind === 'name' ? choices(val.value, spec.allowed) : undefined,
    );
    return null;
  }
  return freeze({
    kind: 'typed-geometry-option',
    name: spec.name,
    value: val.value,
    span: property.span,
  });
};

const parseSlotVariantParts = (val: ProgramExpr): readonly [string, string] | null => {
  if (val.kind === 'member' && val.object.kind === 'name') return [val.object.value, val.member];
  if (val.kind !== 'name' || !val.value.includes('.')) return null;
  const segs = val.value.split('.');
  return segs.length === 2 && segs[0] && segs[1] ? [segs[0], segs[1]] : null;
};

const compileMirrorProperty = (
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
  typed.push(
    freeze({ kind: 'typed-geometry-mirror', targetId: prop.value.value, span: prop.span }),
  );
};

const compileSlotVariant = (
  prop: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): boolean => {
  const parts = parseSlotVariantParts(prop.value);
  if (parts === null) {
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
  typed.push(
    freeze({
      kind: 'typed-geometry-expr-variant',
      variant: prop.name,
      surfacePort: parts[0],
      chart: parts[1],
      span: prop.span,
    }),
  );
  return true;
};

const compileGeomProperty = (
  stmt: AssetGeometryBlock,
  prop: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): boolean => {
  const { fields, role, option } = geometryKinds[stmt.keyword];
  if (prop.name === 'mirror_x') {
    compileMirrorProperty(stmt, prop, role, ctx, typed);
    return false;
  }
  if (option?.name === prop.name) {
    const opt = compileGeomOption(option, prop, ctx);
    if (opt !== null) typed.push(opt);
    return false;
  }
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
  if (checkHirExpr(prop.value, expected, ctx.environment, ctx.s.path, ctx.s.context.issue))
    typed.push(
      freeze({
        kind: 'typed-geometry-property',
        name: prop.name,
        type: expected,
        expression: prop.value,
        span: prop.span,
      }),
    );
  return false;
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
  for (const surface of surfaces) {
    if (!ctx.surfaceChart(surface.surfacePort, surface.chart))
      ctx.s.issue(
        surface.span,
        'asset.surface-chart-binding',
        'Geometry chart binding must name a chart in a required surface contract.',
      );
    typed.push(
      freeze({
        kind: 'typed-geometry-surface-bind',
        surfacePort: surface.surfacePort,
        chart: surface.chart,
        span: surface.span,
      }),
    );
  }
};

const compileGeomChildren = (
  statement: AssetGeometryBlock,
  children: readonly AssetGeometryBlock[],
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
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
  for (const required of spec.required) {
    if (!names.has(required))
      ctx.s.issue(
        statement.span,
        'asset.missing-geometry-property',
        `A ${statement.keyword} requires an explicit "${required}" property.`,
      );
  }
  compileGeomSurfaces(statement, spec.role === 'primitive', surfaces, ctx, typed);
  compileGeomChildren(statement, children, ctx, typed);
  return freeze({
    kind: 'typed-geometry-block',
    keyword: statement.keyword,
    id: statement.id,
    statements: freeze(typed),
    span: statement.span,
  });
};

const checkBoundBoneProps = (s: LowerScope, stmt: TypedGeometryBlock): void => {
  for (const child of stmt.statements) {
    if (child.kind === 'typed-geometry-property' && COMPETING_BONE_PROPS.has(child.name))
      s.issue(
        child.span,
        'asset.bound-bone-transform',
        'A geometry bone bound to a semantic joint cannot author a competing transform property.',
      );
  }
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
    const semantic = stmt.keyword === 'bone';
    const isBound = semantic && (boundBones.has(stmt.id) || anchorBone === stmt.id);
    if (isRoot && !isBound)
      s.issue(
        stmt.span,
        'asset.unanchored-geometry',
        'Every geometry root must descend from its placement authority.',
      );
    if (semantic)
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
    if (target === null) continue;
    const typed = freeze({
      direction: port.direction,
      domain: port.domain,
      id: port.id,
      type: target.symbol,
      capacity: port.capacity,
      span: port.span,
    });
    ports.push(typed);
    portsById.set(port.id, typed);
  }
  return { ports: freeze(ports), portsById };
};

const buildJointBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  rigBound: boolean,
  requiredRig: readonly TypedPort[],
  rigs: Readonly<Record<string, TypedRigContract>>,
) => {
  const jointBindings: TypedJointBinding[] = [];
  const boundBones = new Set<string>();
  const boundJoints = new Set<string>();
  const rig = requiredRig.length === 1 ? rigs[requiredRig[0]!.type.key] : undefined;
  for (const b of decl.jointBindings) {
    if (!rigBound || rig === undefined) {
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
    jointBindings.push(freeze({ geometryBone: b.geometryBone, rigJoint: joint, span: b.span }));
  }
  if (rigBound && jointBindings.length === 0)
    s.issue(
      decl.span,
      'asset.component-placement',
      'A rig-bound component requires at least one semantic joint binding.',
    );
  return { jointBindings: freeze(jointBindings), boundBones };
};

const buildSocketBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
) => {
  const socketBindings: TypedSocketBinding[] = [];
  const socketEndpoints = new Set<string>();
  for (const b of decl.socketBindings) {
    const port = portsById.get(b.port);
    const contract = port?.domain === 'socket' ? socketContracts[port.type.key] : undefined;
    if (port?.domain !== 'socket' || contract === undefined) {
      s.issue(
        b.span,
        'asset.invalid-socket-binding',
        'A component socket binding must name one declared socket port.',
      );
      continue;
    }
    s.unique(
      socketEndpoints,
      b.port,
      b.span,
      'asset.duplicate-socket-binding',
      `Socket port "${b.port}" is bound more than once.`,
    );
    const frame = s.frame(b.frame, contract.handedness, b.span);
    if (frame !== null)
      socketBindings.push(
        freeze({ port: b.port, geometryBone: b.geometryBone, frame, span: b.span }),
      );
  }
  for (const port of ports) {
    if (port.domain === 'socket' && !socketEndpoints.has(port.id))
      s.issue(
        decl.span,
        'asset.missing-socket-endpoint',
        `Socket port "${port.id}" requires exactly one geometry endpoint.`,
      );
  }
  return freeze(socketBindings);
};

const buildComponentBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
  rigs: Readonly<Record<string, TypedRigContract>>,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
) => {
  const requiredRig = ports.filter((p) => p.domain === 'rig' && p.direction === 'requires');
  const requiredSocket = ports.filter((p) => p.domain === 'socket' && p.direction === 'requires');
  const rigBound = requiredRig.length === 1 && requiredSocket.length === 0;
  const socketAnchored = requiredRig.length === 0 && requiredSocket.length === 1;
  if (!rigBound && !socketAnchored)
    s.issue(
      decl.span,
      'asset.component-placement',
      'A component must be either one-rig-bound or one-required-socket-anchored.',
    );
  const { jointBindings, boundBones } = buildJointBindings(s, decl, rigBound, requiredRig, rigs);
  const socketBindings = buildSocketBindings(s, decl, ports, portsById, socketContracts);
  const anchorBone = socketAnchored
    ? (socketBindings.find((b) => b.port === requiredSocket[0]?.id)?.geometryBone ?? null)
    : null;
  const msg = rigBound
    ? 'Rig-bound socket endpoints must attach to semantic joint-bound geometry bones.'
    : 'Socket-anchored endpoints must share the required socket anchor geometry bone.';
  for (const b of socketBindings) {
    if (!(rigBound ? boundBones.has(b.geometryBone) : b.geometryBone === anchorBone))
      s.issue(b.span, 'asset.socket-placement-authority', msg);
  }
  return { jointBindings, socketBindings, boundBones, anchorBone };
};

const buildComponentParameters = (s: LowerScope, decl: AssetComponentDecl) => {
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
    const evaluated = p.defaultValue ? s.eval(p.defaultValue, p.type) : null;
    if (evaluated !== null) parameterDefaults[p.id] = evaluated;
  }
  return { parameters, parameterDefaults };
};

const compileComponentGeometry = (
  s: LowerScope,
  decl: AssetComponentDecl,
  geomCtx: GeometryCompileContext,
): TypedGeometryPayload => {
  const payloadStmts: TypedGeometryStatement[] = [];
  for (const stmt of decl.geometry.statements) {
    if (stmt.kind === 'geometry-block') payloadStmts.push(compileGeomBlock(stmt, geomCtx));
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
  return freeze({
    kind: 'typed-geometry',
    statements: freeze(payloadStmts),
    span: decl.geometry.span,
  });
};

const checkBoundBonesExist = (
  s: LowerScope,
  geometryBones: ReadonlySet<string>,
  list: readonly { geometryBone: string; span: SourceSpan }[],
  label: string,
): void => {
  for (const b of list)
    if (!geometryBones.has(b.geometryBone))
      s.issue(
        b.span,
        'asset.missing-geometry-bone',
        `${label} names missing geometry bone "${b.geometryBone}".`,
      );
};

const buildComponent = (
  s: LowerScope,
  entry: AssemblyEntry,
  rigs: Readonly<Record<string, TypedRigContract>>,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
  surfaceContracts: Readonly<Record<string, TypedSurfaceContract>>,
): TypedComponent => {
  const decl = entry.declaration as AssetComponentDecl;
  const { parameters, parameterDefaults } = buildComponentParameters(s, decl);
  const { ports, portsById } = buildComponentPorts(s, decl);
  const { jointBindings, socketBindings, boundBones, anchorBone } = buildComponentBindings(
    s,
    decl,
    ports,
    portsById,
    rigs,
    socketContracts,
  );
  const geomCtx: GeometryCompileContext = {
    s,
    environment: new Map(Object.entries(parameters)),
    surfaceChart: (portId: string, chart: string): boolean => {
      const port = portsById.get(portId);
      const contract = port?.domain === 'surface' ? surfaceContracts[port.type.key] : undefined;
      return port?.direction === 'requires' && contract?.charts[chart] !== undefined;
    },
  };
  const geometry = compileComponentGeometry(s, decl, geomCtx);
  const geometryBones = new Set<string>();
  walkGeometryHierarchy(s, geometry.statements, true, geometryBones, boundBones, anchorBone);
  checkBoundBonesExist(s, geometryBones, jointBindings, 'Joint binding');
  checkBoundBonesExist(s, geometryBones, socketBindings, 'Socket endpoint');
  return freeze({
    symbol: entry.symbol,
    parameters: freeze(parameters),
    parameterDefaults: freeze(parameterDefaults),
    ports,
    jointBindings,
    socketBindings,
    geometry,
    span: decl.span,
  });
};

// ── Motion declarations ──────────────────────────────────────────────────────────────────────

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const NUMBER_BOUNDARY = Object.freeze({ minimum: -MAX_SAFE, maximum: MAX_SAFE, integral: false });
const ZERO_FRAC: Fraction = { numerator: 0n, denominator: 1n };
const DEFAULT_SMEAR_END: Fraction = { numerator: 1n, denominator: 20n };

interface MotionScope {
  readonly s: LowerScope;
  readonly rig: TypedRigContract;
  readonly duration: AssetNumberValue;
}

const exactLess = (left: Fraction, right: Fraction): boolean =>
  left.numerator * right.denominator < right.numerator * left.denominator;

const withinDuration = (start: Fraction, end: Fraction, duration: Fraction): boolean =>
  start.numerator >= 0n && (start === end || !exactLess(end, start)) && !exactLess(duration, end);

const checkJointChannel = (
  s: LowerScope,
  rig: TypedRigContract,
  target: string,
  property: AssetMotionChannel,
  span: SourceSpan,
): boolean => {
  const joint = rig.joints[target];
  if (!Object.hasOwn(rig.joints, target) || joint === undefined) {
    s.issue(span, 'asset.motion-target', `Unknown rig joint "${target}".`);
    return false;
  }
  if (!joint.channels.includes(property))
    s.issue(span, 'asset.motion-channel', `Rig joint "${target}" does not expose ${property}.`);
  return true;
};

const checkTimeWindow = (
  m: MotionScope,
  span: SourceSpan,
  label: string,
  start: Fraction,
  end: Fraction,
): boolean => {
  if (withinDuration(start, end, m.duration.value)) return true;
  m.s.issue(
    span,
    'asset.invalid-motion-key',
    `${label} times must satisfy 0s <= start <= end <= duration.`,
  );
  return false;
};

const checkIkLimb = (
  s: LowerScope,
  rig: TypedRigContract,
  limbId: string,
  span: SourceSpan,
): void => {
  const limb = rig.ikLimbs[limbId];
  if (limb === undefined) {
    s.issue(
      span,
      'asset.invalid-property',
      `Unknown ik_limb "${limbId}" on rig.`,
      undefined,
      choices(limbId, Object.keys(rig.ikLimbs).sort(compareText)),
    );
    return;
  }
  for (const joint of limb.chain) checkJointChannel(s, rig, joint, 'rotation', span);
};

type CueScalar = NonNullable<CueEvent['payload']>[string];

const evalCueProp = (s: LowerScope, expr: ProgramExpr): CueScalar | null => {
  if (expr.kind === 'name') return expr.value;
  const result = evaluateAssetExpression(expr, EMPTY_ENV, undefined, 'ratio');
  if (!result.ok) {
    reportValueDiagnostics(result.diagnostics, s.path, s.context.issue, expr.span);
    return null;
  }
  if (result.value.kind === 'vector') {
    s.issue(expr.span, 'asset.invalid-property', 'Cue payloads require scalar values.');
    return null;
  }
  if (result.value.kind !== 'number') return result.value.value;
  const converted = toAssetCanonicalNumber(result.value.value, NUMBER_BOUNDARY, expr.span);
  if (converted.ok) return converted.value;
  reportValueDiagnostics(converted.diagnostics, s.path, s.context.issue, expr.span);
  return null;
};

// ── Layer properties & gait resolution ───────────────────────────────────────────────────────

const readLayerMask = (
  s: LowerScope,
  rig: TypedRigContract,
  prop: AssetPropertyDecl,
): readonly string[] => {
  const entries = prop.value.kind === 'vector' ? prop.value.values : [prop.value];
  const mask: string[] = [];
  for (const entry of entries) {
    const id = nameValue(entry);
    if (id === null || rig.joints[id] === undefined) {
      s.issue(
        entry.span,
        'asset.motion-target',
        `Layer mask lists ${id === null ? 'a non-name entry' : `"${id}"`}; every mask entry must be a rig joint.`,
        undefined,
        id === null ? undefined : choices(id, Object.keys(rig.joints).sort()),
      );
      continue;
    }
    mask.push(id);
  }
  return freeze(mask);
};

const readLayerMode = (
  s: LowerScope,
  layer: AssetMotionLayerDecl,
  prop: AssetPropertyDecl,
): AssetMotionLayerDecl['mode'] => {
  const value = LAYER_MODES.find((m) => m === nameValue(prop.value));
  if (value === undefined) {
    s.issue(prop.span, 'asset.invalid-property', 'Layer mode must be base, override, or additive.');
    return layer.mode;
  }
  if (layer.mode !== 'base' && layer.mode !== value) {
    s.issue(
      prop.span,
      'asset.invalid-property',
      `Layer "${layer.id}" header mode ${layer.mode} conflicts with mode = ${value}.`,
    );
    return layer.mode;
  }
  return value;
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
    const matches = Object.values(rig.ikLimbs).filter((l) => {
      const end = rig.joints[l.endEffector];
      return end?.role === 'end_limb' && end.limb === 'leg' && end.side === side;
    });
    return matches.length === 1 ? matches[0]!.id : null;
  }
  const matches = Object.values(rig.joints).filter((j) => matchesGaitJoint(j, slot, side));
  return matches.length === 1 ? matches[0]!.id : null;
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
  if (id === null) {
    s.issue(
      prop?.span ?? span,
      !prop && kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} must name a rig ${kind} or none.`,
    );
    return null;
  }
  if (id === 'none') return null;
  if (known[id] === undefined) {
    s.issue(
      prop?.span ?? span,
      kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} maps to unknown rig ${kind} "${id}"; set ${role} = <${kind}>; or ${role} = none;.`,
      undefined,
      choices(id, Object.keys(known).sort()),
    );
    return null;
  }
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

const readGaitText = (s: LowerScope, prop: AssetPropertyDecl): string | null => {
  if (prop.value.kind === 'string' || (prop.value.kind === 'name' && prop.value.value !== 'none'))
    return prop.value.value;
  s.issue(
    prop.span,
    'asset.invalid-property',
    `Gait ${prop.name} requires a name or string. Only joint and limb roles support none.`,
  );
  return null;
};

const checkGaitAnchor = (
  s: LowerScope,
  rig: TypedRigContract,
  side: 'left' | 'right',
  text: string | undefined,
  span: SourceSpan,
): void => {
  const id = text ?? GAIT_DEFAULT_FOOT_ANCHORS[side];
  if (rig.anchors[id] === undefined && rig.joints[id] === undefined)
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
    if (id === null) continue;
    const span = p.get(role)?.span ?? gait.span;
    checkJointChannel(s, rig, id, 'rotation', span);
    if (role === 'pelvis') checkJointChannel(s, rig, id, 'position', span);
  }
  const feet = {} as Record<GaitFootRole, string | null>;
  for (const role of GAIT_FOOT_ROLES) {
    const id = resolveGaitId(s, p, role, rig, 'ik_limb', gait.span);
    feet[role] = id;
    if (id !== null) checkIkLimb(s, rig, id, p.get(role)?.span ?? gait.span);
  }
  return freeze({
    kind: gait.kind,
    ...readGaitFields(s, p, rig, gait),
    joints: freeze(joints),
    feet: freeze(feet),
  } as GaitSpec);
};

// ── Combat ops & cues ────────────────────────────────────────────────────────────────────────

const combatWindow = (
  m: MotionScope,
  op: AssetCombatOpDecl,
  p: PropReader,
): readonly [number, number] | null => {
  const at = p.get('at');
  const range = op.timeRange;
  if (p.has('range') || (op.kind === 'smear' ? at : range)) {
    m.s.issue(
      op.span,
      'asset.invalid-motion-key',
      `${op.kind} requires ${op.kind === 'smear' ? 'a time range' : 'a scalar at time'} when timed.`,
    );
    return null;
  }
  const first = range?.[0] ?? at?.value;
  const startTime = first ? m.s.num(first, 'second')?.value : ZERO_FRAC;
  const endTime = range
    ? m.s.num(range[1], 'second')?.value
    : op.kind === 'smear'
      ? DEFAULT_SMEAR_END
      : startTime;
  if (!startTime || !endTime) return null;
  if (!withinDuration(startTime, endTime, m.duration.value)) {
    m.s.issue(
      op.span,
      'asset.invalid-motion-key',
      `${op.kind} times must be ordered and within the motion duration.`,
    );
    return null;
  }
  const start = fractionToFloat(startTime);
  const end = fractionToFloat(endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    m.s.issue(op.span, 'asset.invalid-motion-key', 'Combat times must be finite.');
    return null;
  }
  return [start, end];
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

const buildHitstopOp = (
  s: LowerScope,
  rig: TypedRigContract,
  joint: string | null,
  op: AssetCombatOpDecl,
  at: number,
  p: PropReader,
): HitstopOp => {
  const hitstop = freeze({
    kind: 'hitstop',
    at,
    ...p.readFields(COMBAT_FIELDS.hitstop),
    ...(joint ? { jointId: joint } : {}),
  }) as HitstopOp;
  if (hitstop.shake !== 0) {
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
  return hitstop;
};

const buildSingleCombatOp = (
  m: MotionScope,
  before: number,
  op: AssetCombatOpDecl,
): HitstopOp | RecoilOp | SquashOp | SmearOp | null => {
  const p = propsOf(m.s, op.properties);
  const joint = op.target ?? p.name('joint');
  if (joint !== null && !Object.hasOwn(m.rig.joints, joint)) {
    m.s.issue(op.span, 'asset.motion-target', `Unknown rig joint "${joint}".`);
    return null;
  }
  const window = combatWindow(m, op, p);
  if (!window || m.s.context.errorCount() > before) return null;
  const [start, end] = window;
  if (op.kind === 'hitstop' && (joint !== null || !p.has('joint')))
    return buildHitstopOp(m.s, m.rig, joint, op, start, p);
  if (joint === null) {
    m.s.issue(op.span, 'asset.motion-target', `${op.kind} requires a joint name.`);
    return null;
  }
  checkJointChannel(m.s, m.rig, joint, op.kind === 'recoil' ? 'rotation' : 'scale', op.span);
  if (m.s.context.errorCount() > before) return null;
  const fields = p.readFields(COMBAT_FIELDS[op.kind]);
  if (op.kind === 'squash' && fields.axis === 'y' && fields.pivotHeight)
    checkJointChannel(m.s, m.rig, joint, 'position', op.span);
  const timing = op.kind === 'smear' ? { start, end } : { at: start };
  return freeze({ kind: op.kind, jointId: joint, ...timing, ...fields }) as
    RecoilOp | SquashOp | SmearOp;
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
  return freeze({
    ...(buckets.squashes.length ? { squashes: freeze(buckets.squashes) } : {}),
    ...(buckets.smears.length ? { smears: freeze(buckets.smears) } : {}),
    ...(buckets.hitstops.length ? { hitstops: freeze(buckets.hitstops) } : {}),
    ...(buckets.recoils.length ? { recoils: freeze(buckets.recoils) } : {}),
  }) as CombatOps;
};

const buildCuePayload = (
  s: LowerScope,
  props: readonly AssetPropertyDecl[],
): CueEvent['payload'] => {
  if (props.length === 0) return undefined;
  const entries: Record<string, CueScalar> = {};
  let valid = true;
  for (const prop of props) {
    const value = evalCueProp(s, prop.value);
    if (value === null) valid = false;
    else entries[prop.name] = value;
  }
  return valid ? freeze(entries) : undefined;
};

const buildSingleCue = (m: MotionScope, cue: AssetCueDecl): CueEvent | null => {
  const start = m.s.num(cue.time, 'second');
  const end = cue.endTime ? m.s.num(cue.endTime, 'second') : start;
  const valid =
    start && end && checkTimeWindow(m, cue.span, `Cue "${cue.name}"`, start.value, end.value);
  if (
    cue.anchor !== null &&
    m.rig.anchors[cue.anchor] === undefined &&
    m.rig.joints[cue.anchor] === undefined
  ) {
    const candidates = [...Object.keys(m.rig.anchors), ...Object.keys(m.rig.joints)].sort(
      compareText,
    );
    m.s.issue(
      cue.span,
      'asset.invalid-property',
      `Unknown cue anchor or joint "${cue.anchor}".`,
      undefined,
      choices(cue.anchor, candidates, 'reference', 3),
    );
  }
  const payload = buildCuePayload(m.s, cue.payload);
  if (!valid) return null;
  return freeze({
    kind: cue.cueKind,
    time: toFloat(start),
    ...(cue.endTime ? { endTime: toFloat(end) } : {}),
    name: cue.name,
    ...(cue.anchor !== null ? { anchor: cue.anchor } : {}),
    ...(payload ? { payload } : {}),
  });
};

// ── Curves, waves, tracks, poses, layers, IKs, secondaries ───────────────────────────────────

const CHANNEL_TYPES = {
  position: 'vec3<unit>',
  rotation: 'vec3<degree>',
  scale: 'vec3<ratio>',
} as const satisfies Record<AssetMotionChannel, TypedPoseEntry['value']['type']>;

const evaluateChannelValue = (
  s: LowerScope,
  property: AssetMotionChannel,
  expression: ProgramExpr,
): TypedPoseEntry['value'] | null => {
  const expected = CHANNEL_TYPES[property];
  const value = s.eval(expression, expected);
  if (value?.kind !== 'vector' || value.type !== expected) return null;
  if (property === 'scale' && value.values.some((c) => c.value.numerator <= 0n)) {
    s.issue(
      expression.span,
      'asset.invalid-motion-scale',
      'Motion scale values require strictly positive ratio components.',
    );
    return null;
  }
  return value as TypedPoseEntry['value'];
};

const lowerCurveSpec = (s: LowerScope, curve: AssetCurveDecl): CurveSpec => {
  if (curve.name === 'catmullrom') return freeze({ kind: 'smooth' as CurveKind });
  const kind = CURVE_KINDS.find((c) => c === curve.name) ?? 'linear';
  const params: number[] = [];
  for (const arg of curve.args) {
    const val = s.scalar(arg, 'ratio');
    if (val !== null) params.push(val);
  }
  return params.length > 0 ? freeze({ kind, params: freeze(params) }) : freeze({ kind });
};

type WaveFieldSpec = readonly [
  param: string,
  outKey: string,
  type: AssetValueType | 'amp',
  fallback?: number,
];

const WAVE_SPECS: Readonly<Record<WaveKind, readonly WaveFieldSpec[]>> = {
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
  let positional = 0;
  for (const arg of args) {
    const name = arg.name === null ? names[positional++] : names.find((p) => p === arg.name);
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
  property: AssetWaveBindingDecl['property'],
  args: ReadonlyMap<string, ProgramExpr>,
): WaveSpec => {
  const out: { kind: WaveKind; period: number; [k: string]: unknown } = { kind, period: 0 };
  for (const [param, outKey, rawType, fallback] of WAVE_SPECS[kind]) {
    const expr = args.get(param);
    const type: AssetValueType =
      rawType === 'amp' ? (property === 'position' ? 'unit' : 'degree') : rawType;
    const val = (expr ? s.scalar(expr, type) : null) ?? fallback;
    if (val !== undefined) out[outKey] = val;
  }
  return freeze(out) as WaveSpec;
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
    if (!args) continue;
    result.push(
      freeze({
        target: decl.target,
        property: decl.property,
        axis: decl.axis,
        spec: lowerWaveSpec(s, decl.waveKind, decl.property, args),
        scale,
        span: decl.span,
      }),
    );
  }
  return freeze(result);
};

const claimChannel = (
  seen: Set<string>,
  target: string,
  property: AssetMotionChannel,
  span: SourceSpan,
  s: LowerScope,
): boolean =>
  s.unique(
    seen,
    `${target}\u0000${property}`,
    span,
    'asset.duplicate-motion-track',
    `Channel "${target}.${property}" can be declared only once per motion, layer or pose.`,
  );

const buildTrack = (
  m: MotionScope,
  track: AssetMotionDecl['tracks'][number],
): TypedMotionTrack | null => {
  const joint = m.rig.joints[track.target];
  if (track.target.includes('/') || joint === undefined) {
    m.s.issue(
      track.span,
      'asset.motion-target',
      'Reusable motions target one semantic joint in their nominal rig.',
    );
    return null;
  }
  if (!joint.channels.includes(track.property))
    m.s.issue(
      track.span,
      'asset.motion-channel',
      `Rig joint "${track.target}" does not expose ${track.property}.`,
    );
  const keys: TypedMotionKey[] = [];
  let previous: AssetNumberValue | null = null;
  for (const key of track.keyframes) {
    const time = m.s.num(key.time, 'second');
    const typedVector = evaluateChannelValue(m.s, track.property, key.value);
    if (time === null || typedVector === null) continue;
    if (!withinDuration(time.value, time.value, m.duration.value))
      m.s.issue(
        key.time.span,
        'asset.invalid-motion-key',
        'Motion key time must lie within the declared duration.',
      );
    if (previous !== null && !exactLess(previous.value, time.value))
      m.s.issue(
        key.time.span,
        'asset.invalid-motion-key',
        'Motion key times must be strictly increasing.',
      );
    previous = time;
    keys.push(
      freeze({
        time: time as TypedMotionKey['time'],
        value: typedVector,
        interpolation: key.interpolation,
        curve: lowerCurveSpec(m.s, key.curve),
        span: key.span,
      }),
    );
  }
  if (keys.length === 0)
    m.s.issue(
      track.span,
      'asset.invalid-motion-key',
      'Every motion track requires at least one valid key.',
    );
  return freeze({
    target: track.target,
    property: track.property,
    keyframes: freeze(keys),
    span: track.span,
  });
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
    if (typed !== null) result.push(typed);
  }
  return freeze(result);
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
    const seenChannels = new Set<string>();
    for (const entry of pose.entries) {
      if (!claimChannel(seenChannels, entry.target, entry.property, entry.span, s)) continue;
      if (!checkJointChannel(s, rig, entry.target, entry.property, entry.span)) continue;
      const value = evaluateChannelValue(s, entry.property, entry.value);
      if (value !== null)
        entries.push(
          freeze({ target: entry.target, property: entry.property, value, span: entry.span }),
        );
    }
    result.push(freeze({ id: pose.id, entries: freeze(entries), span: pose.span }));
  }
  return freeze(result);
};

const readDurationTime = (
  m: MotionScope,
  expr: ProgramExpr,
  message: string,
): TypedMotionKey['time'] | null => {
  const sec = m.s.num(expr, 'second');
  if (sec !== null && !withinDuration(sec.value, sec.value, m.duration.value))
    m.s.issue(expr.span, 'asset.invalid-motion-key', message);
  return sec as TypedMotionKey['time'] | null;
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
    if (t === null || t.type !== 'second') continue;
    result.push(
      freeze({
        time: t,
        poseId: pk.poseId,
        curve: lowerCurveSpec(m.s, pk.curve),
        span: pk.span,
      }),
    );
  }
  return freeze(result);
};

const readLayerMirror = (
  s: LowerScope,
  prop: AssetPropertyDecl | undefined,
): 'antiphase' | 'sync' | null => {
  if (!prop) return null;
  const v = nameValue(prop.value);
  if (v === 'antiphase' || v === 'sync') return v;
  s.issue(prop.span, 'asset.invalid-property', 'Layer mirror must be antiphase or sync.');
  return null;
};

const buildLayers = (
  m: MotionScope,
  poseIds: ReadonlySet<string>,
  layers: readonly AssetMotionLayerDecl[],
): readonly TypedMotionLayer[] =>
  freeze(
    layers.map((layer) => {
      const p = propsOf(m.s, layer.properties);
      const modeProp = p.get('mode');
      const maskProp = p.get('mask');
      const weight = p.scalar('weight', ['ratio']) ?? 1;
      if (weight < 0 || weight > 1)
        m.s.issue(
          p.get('weight')?.span ?? layer.span,
          'asset.invalid-property',
          'Layer weight must lie in 0..1.',
        );
      return freeze({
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
      });
    }),
  );

const buildMotionIks = (
  m: MotionScope,
  iks: readonly AssetMotionIkDecl[],
): readonly TypedMotionIk[] =>
  freeze(
    iks.map((ik) => {
      checkIkLimb(m.s, m.rig, ik.limb, ik.span);
      const footLocks = ik.footLocks.flatMap(([sExpr, eExpr]) => {
        const s = m.s.num(sExpr, 'second');
        const e = m.s.num(eExpr, 'second');
        if (s === null || e === null) return [];
        const span = { ...sExpr.span, end: eExpr.span.end };
        return checkTimeWindow(m, span, 'foot_lock', s.value, e.value)
          ? [freeze({ start: toFloat(s), end: toFloat(e) })]
          : [];
      });
      return freeze({ limb: ik.limb, footLocks: freeze(footLocks), span: ik.span });
    }),
  );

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
  secondaries: readonly AssetSecondaryDecl[],
): readonly SecondarySpec[] =>
  freeze(
    secondaries.map((sec) => {
      if (sec.targetKind === 'joint') checkJointChannel(s, rig, sec.targetId, 'rotation', sec.span);
      else if (!Object.hasOwn(rig.chains, sec.targetId))
        s.issue(sec.span, 'asset.invalid-property', `Unknown rig chain "${sec.targetId}".`);
      else
        for (const joint of rig.chains[sec.targetId]!.joints)
          checkJointChannel(s, rig, joint, 'rotation', sec.span);
      return freeze({
        id: `${sec.targetKind}:${sec.targetId}`,
        targetKind: sec.targetKind,
        targetId: sec.targetId,
        ...propsOf(s, sec.properties).readFields(SECONDARY_FIELDS),
      }) as SecondarySpec;
    }),
  );

// ── Expression schedules & motion header ─────────────────────────────────────────────────────

const compileExprTime = (m: MotionScope, expr: ProgramExpr) =>
  readDurationTime(m, expr, 'Expression key time must lie within the declared duration.');

const compileExprEntry = (
  m: MotionScope,
  entry: NonNullable<AssetMotionDecl['expressions']>[number]['entries'][number],
): TypedExpressionEntry | null => {
  const startTime = compileExprTime(m, entry.startTime);
  const endTime = entry.endTime ? compileExprTime(m, entry.endTime) : null;
  if (startTime === null || (entry.endTime !== null && endTime === null)) return null;
  if (endTime !== null && !exactLess(startTime.value, endTime.value)) {
    m.s.issue(
      entry.span,
      'asset.invalid-motion-key',
      'Expression time range start must precede end.',
    );
    return null;
  }
  let aperture = null;
  if (entry.aperture) {
    const close = compileExprTime(m, entry.aperture.close);
    const reopen = compileExprTime(m, entry.aperture.reopen);
    const stagger = compileExprTime(m, entry.aperture.stagger);
    if (!close || !reopen || !stagger) return null;
    aperture = freeze({ stages: entry.aperture.stages, close, reopen, stagger });
  }
  return freeze({ aperture, startTime, endTime, variant: entry.variant, span: entry.span });
};

const buildExpressions = (
  m: MotionScope,
  declaration: AssetMotionDecl,
): readonly TypedMotionExpression[] => {
  if (!declaration.expressions) return freeze([]);
  const schedules: TypedMotionExpression[] = [];
  const slots = new Set<string>();
  for (const exp of declaration.expressions) {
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
    const entries = exp.entries
      .map((entry) => compileExprEntry(m, entry))
      .filter((item): item is TypedExpressionEntry => item !== null);
    schedules.push(freeze({ slot: exp.slot, entries: freeze(entries), span: exp.span }));
  }
  return freeze(schedules);
};

const readRequiredMotionProp = (
  s: LowerScope,
  property: AssetPropertyDecl | undefined,
  type: AssetValueType,
  ownerSpan: SourceSpan,
): AssetValue | null => {
  if (property !== undefined) return s.eval(property.value, type);
  s.issue(
    ownerSpan,
    'asset.missing-motion-property',
    `Motion requires an explicit ${type} property.`,
  );
  return null;
};

const validateMotionScalars = (
  s: LowerScope,
  span: SourceSpan,
  duration: AssetNumberValue | null,
  fps: AssetNumberValue | null,
  restRelative: AssetBooleanValue | null,
): void => {
  if (duration === null || duration.value.numerator <= 0n)
    s.issue(span, 'asset.invalid-motion-duration', 'Motion duration must be positive.');
  if (
    fps === null ||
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

const validateMotionHeader = (s: LowerScope, declaration: AssetMotionDecl) => {
  const p = propsOf(s, declaration.properties);
  const durVal = readRequiredMotionProp(s, p.get('duration'), 'second', declaration.span);
  const fpsVal = readRequiredMotionProp(s, p.get('fps'), 'integer', declaration.span);
  const restField = p.get('rest_relative');
  const restVal = restField
    ? readRequiredMotionProp(s, restField, 'bool', declaration.span)
    : assetBooleanValue(true);
  const duration = durVal?.kind === 'number' && durVal.type === 'second' ? durVal : null;
  const fps = fpsVal?.kind === 'number' && fpsVal.type === 'integer' ? fpsVal : null;
  const restRelative = restVal?.kind === 'boolean' ? restVal : null;
  validateMotionScalars(s, declaration.span, duration, fps, restRelative);
  const purpose = modelSchemas.motion.fields.purpose.type.values.find(
    (v) => v === p.name('purpose'),
  );
  const loopName = p.name('loop');
  const allowed = modelSchemas.motion.fields.loop.type.values;
  const loop = allowed.find((name) => name === loopName) ?? null;
  if (loop === null)
    s.issue(
      p.get('loop')?.value.span ?? declaration.span,
      'asset.invalid-motion-loop',
      `Motion loop must be one of ${allowed.join(', ')}.`,
      docsHint('animation'),
      loopName ? choices(loopName, allowed) : undefined,
    );
  if (duration === null || fps === null || restRelative === null || loop === null) return null;
  if (!withinFrameBudget(duration.value, fps.value)) {
    s.issue(
      p.get('duration')?.span ?? declaration.span,
      'asset.motion-frame-limit',
      `Motion duration at its fps must not exceed ${ASSET_BUDGET.motionFrames} frames.`,
    );
    return null;
  }
  return { duration, fps: fps as AssetIntegerValue, loop, purpose, restRelative };
};

const buildMotion = (
  s: LowerScope,
  entry: AssemblyEntry,
  rigs: Readonly<Record<string, TypedRigContract>>,
): TypedMotion | null => {
  const declaration = entry.declaration as AssetMotionDecl;
  const resolved = s.resolveIn(
    declaration.rig,
    'rig-contract',
    rigs,
    'Resolved rig contract is missing from the typed HIR index.',
  );
  if (!resolved) return null;
  const rig = resolved.value;
  const header = validateMotionHeader(s, declaration);
  if (header === null) return null;
  const m: MotionScope = { s, rig, duration: header.duration };
  const poses = buildPoses(s, rig, declaration.poses);
  const poseIds = new Set(poses.map((p) => p.id));
  const expressions = buildExpressions(m, declaration);
  return freeze({
    symbol: entry.symbol,
    rig: rig.symbol,
    duration: header.duration as TypedMotion['duration'],
    fps: header.fps,
    loop: header.loop,
    ...(header.purpose && { purpose: header.purpose }),
    restRelative: header.restRelative,
    tracks: collectMotionTracks(m, declaration.tracks),
    layers: buildLayers(m, poseIds, declaration.layers),
    waves: buildWaves(s, rig, declaration.waves),
    poses,
    poseKeys: buildPoseKeys(m, poseIds, declaration.poseKeys),
    iks: buildMotionIks(m, declaration.iks),
    secondaries: buildSecondaries(s, rig, declaration.secondaries),
    combat: buildCombatOps(m, declaration.combatOps),
    cues: freeze(declaration.cues.flatMap((cue) => buildSingleCue(m, cue) ?? [])),
    ...(expressions.length > 0 ? { expressions } : {}),
    span: declaration.span,
  });
};

// ── Asset assembly builder ───────────────────────────────────────────────────────────────────

const DEFAULT_CROWD_FPS = 30;
const CROWD_FPS_BOUNDARY = { minimum: 1, maximum: 120, integral: true } as const;

const evalCrowdFps = (s: LowerScope, expr: ProgramExpr | null | undefined): number => {
  const fpsEval = expr ? s.num(expr, 'integer') : null;
  if (!fpsEval || !expr) return DEFAULT_CROWD_FPS;
  const converted = toAssetCanonicalNumber(fpsEval.value, CROWD_FPS_BOUNDARY, expr.span);
  if (converted.ok) return converted.value;
  s.issue(
    expr.span,
    'asset.invalid-settings',
    'Asset settings crowd_fps must be an integer between 1 and 120.',
  );
  return DEFAULT_CROWD_FPS;
};

const buildAssemblySettings = (
  s: LowerScope,
  decl: AssetAssemblyDecl,
): TypedAssetAssembly['settings'] => {
  const settings = decl.settings;
  const density = settings?.density ? s.num(settings.density, 'integer') : null;
  const validDensity =
    density?.type === 'integer' &&
    density.value.numerator === 16n &&
    density.value.denominator === 1n;
  if (settings === null || !validDensity || settings.forward === null)
    s.issue(
      decl.span,
      'asset.invalid-settings',
      'Asset assemblies require density = 16 and a horizontal forward direction.',
    );
  const crowdEval = settings?.crowd ? s.eval(settings.crowd, 'bool') : null;
  const crowd = crowdEval?.kind === 'boolean' && crowdEval.value;
  const crowdFps = evalCrowdFps(s, settings?.crowdFps);
  return freeze({
    density: validDensity
      ? (density as AssetIntegerValue)
      : (assetNumberValue(assetExactNumber(0n, 1n, 'plain')) as AssetIntegerValue),
    forward: settings?.forward ?? null,
    profile: settings?.profile ?? null,
    ...(crowd ? { crowd: true, crowdFps } : {}),
  });
};

type AssemblyInstance = Readonly<{
  readonly use: AssetAssemblyUse;
  readonly component: TypedComponent;
}>;

const qualifiedTarget = (expr: ProgramExpr): AssetQualifiedName | null => {
  const segments =
    expr.kind === 'name'
      ? expr.value.split('.')
      : expr.kind === 'member' && expr.object.kind === 'name'
        ? [...expr.object.value.split('.'), expr.member]
        : null;
  return segments
    ? freeze({ kind: 'qualified-name', segments: freeze(segments), span: expr.span })
    : null;
};

const buildUseParameters = (
  s: LowerScope,
  use: AssetAssemblyUse,
  component: TypedComponent,
  paramSets: readonly AssetParamSetDecl[],
) => {
  const parameters = nullRecord<AssetValue>();
  const seenParams = new Set<string>();
  for (const set of paramSets) {
    s.unique(
      seenParams,
      set.id,
      set.span,
      'asset.duplicate-parameter-set',
      `Component parameter "${set.id}" is set more than once.`,
    );
    const type = component.parameters[set.id];
    if (type === undefined) {
      s.issue(
        set.span,
        'asset.unknown-parameter',
        `Component use sets an undeclared parameter "${set.id}".`,
        undefined,
        choices(set.id, Object.keys(component.parameters)),
      );
      continue;
    }
    const val = s.eval(set.value, type);
    if (val !== null) parameters[set.id] = val;
  }
  for (const id of Object.keys(component.parameters)) {
    if (seenParams.has(id)) continue;
    const fallback = component.parameterDefaults?.[id];
    if (fallback !== undefined) parameters[id] = fallback;
    else
      s.issue(
        use.span,
        'asset.missing-parameter',
        `Component parameter "${id}" must be set exactly once.`,
      );
  }
  return freeze(parameters);
};

const bindUsePort = (
  s: LowerScope,
  binding: { port: string; target: AssetQualifiedName; span: SourceSpan },
  component: TypedComponent,
  skeleton: TypedSkeleton,
  surfaces: Readonly<Record<string, TypedSurface>>,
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
  const surface = surfaces[target.symbol.key];
  if (surface !== undefined && surface.contract.key === port.type.key)
    portBindings[binding.port] = target.symbol;
  else
    s.issue(
      binding.span,
      'asset.port-binding-mismatch',
      'A component surface port must bind a concrete surface implementing its nominal contract.',
    );
};

const buildAssemblyUse = (
  s: LowerScope,
  use: AssetAssemblyUse,
  component: TypedComponent,
  skeleton: TypedSkeleton,
  surfaces: Readonly<Record<string, TypedSurface>>,
  instances: Map<string, AssemblyInstance>,
): TypedAssetUse => {
  if (instances.has(use.id))
    s.issue(
      use.span,
      'asset.duplicate-instance',
      `Component instance "${use.id}" is declared more than once.`,
    );
  const portNames = new Set(component.ports.map((p) => p.id));
  const paramSets: AssetParamSetDecl[] = [];
  const portList: { port: string; target: AssetQualifiedName; span: SourceSpan }[] = [];
  for (const entry of use.parameterSets) {
    if (!portNames.has(entry.id)) {
      paramSets.push(entry);
      continue;
    }
    const target = qualifiedTarget(entry.value);
    if (target === null)
      s.issue(
        entry.value.span,
        'asset.invalid-port-binding',
        `Component port binding "${entry.id}" requires a qualified symbol.`,
      );
    else portList.push({ port: entry.id, target, span: entry.span });
  }
  const parameters = buildUseParameters(s, use, component, paramSets);
  const portBindings = nullRecord<AssetSymbolId>();
  const seenPorts = new Set<string>();
  for (const binding of portList) {
    s.unique(
      seenPorts,
      binding.port,
      binding.span,
      'asset.duplicate-port-binding',
      `Component port "${binding.port}" is bound more than once.`,
    );
    bindUsePort(s, binding, component, skeleton, surfaces, portBindings);
  }
  for (const port of component.ports) {
    if (port.direction === 'requires' && port.domain !== 'socket' && !seenPorts.has(port.id))
      s.issue(
        use.span,
        'asset.missing-port-binding',
        `Required component port "${port.id}" must be bound by the assembly.`,
      );
  }
  instances.set(use.id, { use, component });
  return freeze({
    component: component.symbol,
    id: use.id,
    parameters,
    portBindings: freeze(portBindings),
    span: use.span,
  });
};

const resolveConnectionSource = (
  from: readonly string[],
  instances: ReadonlyMap<string, AssemblyInstance>,
  rig: TypedRigContract,
) => {
  if (from[0] === 'skeleton') {
    const socket = rig.sockets[from[1]!];
    return {
      sourceInstance: null,
      sourceType: socket?.contract,
      capacity: socket?.capacity,
      isSkeletonMissing: socket === undefined,
    };
  }
  const sourceInstance = instances.get(from[0]!) ?? null;
  const sourcePort = sourceInstance?.component.ports.find((p) => p.id === from[1]);
  const sourceType =
    sourcePort?.domain === 'socket' && sourcePort.direction === 'provides'
      ? sourcePort.type
      : undefined;
  return { sourceInstance, sourceType, capacity: sourcePort?.capacity, isSkeletonMissing: false };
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
  const from = item.from.segments;
  const to = item.to.segments;
  if (from.length !== 2 || to.length !== 2) {
    s.issue(
      item.span,
      'asset.invalid-connection',
      'Connections require provider.port -> required.port endpoints.',
    );
    return null;
  }
  const targetPort = instances.get(to[0]!)?.component.ports.find((p) => p.id === to[1]);
  if (targetPort?.domain !== 'socket' || targetPort.direction !== 'requires') {
    s.issue(
      item.span,
      'asset.socket-direction',
      'Connection targets must be declared required socket ports.',
    );
    return null;
  }
  const src = resolveConnectionSource(from, instances, rig);
  if (src.isSkeletonMissing && targetPort.type.socketRole === 'armor') {
    s.issue(
      item.span,
      'armor.unsupported-slot',
      `Armor slot "${from[1]!}" is not declared on rig contract "${rig.symbol.name}".`,
    );
    return null;
  }
  if (src.sourceType === undefined || src.sourceType.key !== targetPort.type.key) {
    s.issue(
      item.span,
      'asset.socket-mismatch',
      'Connected socket contracts must match nominally and have explicit endpoints.',
    );
    return null;
  }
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
    const targets = edges.get(from[0]!) ?? new Set<string>();
    targets.add(to[0]!);
    edges.set(from[0]!, targets);
  }
  return freeze({
    fromInstance: from[0]!,
    fromPort: from[1]!,
    toInstance: to[0]!,
    toPort: to[1]!,
    span: item.span,
  });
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
    if (conn !== null) connections.push(conn);
  }
  for (const [id, item] of instances) {
    for (const port of item.component.ports) {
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
    }
  }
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
  return freeze(connections);
};

const buildAssemblyMotions = (
  s: LowerScope,
  decl: AssetAssemblyDecl,
  skeleton: TypedSkeleton,
  motions: Readonly<Record<string, TypedMotion>>,
): readonly AssetSymbolId[] => {
  const motionIds: AssetSymbolId[] = [];
  const motionKeys = new Set<string>();
  for (const ref of decl.motions) {
    const motionEntry = s.resolve(ref, 'motion');
    const motion = motionEntry === null ? null : motions[motionEntry.symbol.key];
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
  return freeze(motionIds);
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
    return freeze({
      id: hz.id,
      bone: hz.bone.segments.join('.'),
      shape: hz.shape,
      multiplier: val ?? 1,
      tag: hz.tag ?? hz.id,
      span: hz.span,
    });
  });

const buildAssetAssembly = (
  s: LowerScope,
  entry: AssemblyEntry,
  skeletons: Readonly<Record<string, TypedSkeleton>>,
  rigs: Readonly<Record<string, TypedRigContract>>,
  surfaces: Readonly<Record<string, TypedSurface>>,
  components: Readonly<Record<string, TypedComponent>>,
  motions: Readonly<Record<string, TypedMotion>>,
): TypedAssetAssembly | null => {
  const decl = entry.declaration as AssetAssemblyDecl;
  const settings = buildAssemblySettings(s, decl);
  const skeletonEntry = decl.skeleton === null ? null : s.resolve(decl.skeleton, 'skeleton');
  if (skeletonEntry === null) {
    s.issue(decl.span, 'asset.missing-skeleton', 'Asset assemblies require a concrete skeleton.');
    return null;
  }
  const skeleton = skeletons[skeletonEntry.symbol.key];
  const rig = skeleton === undefined ? undefined : rigs[skeleton.rig.key];
  if (skeleton === undefined || rig === undefined) return null;
  const motionIds = buildAssemblyMotions(s, decl, skeleton, motions);
  const instances = new Map<string, AssemblyInstance>();
  const typedUses: TypedAssetUse[] = [];
  for (const use of decl.uses) {
    const compEntry = s.resolve(use.component, 'component');
    const comp = compEntry === null ? null : components[compEntry.symbol.key];
    if (comp) typedUses.push(buildAssemblyUse(s, use, comp, skeleton, surfaces, instances));
  }
  const connections = buildAssemblyConnections(s, decl, instances, rig);
  const hitzones = buildAssemblyHitzones(s, decl);
  return freeze({
    symbol: entry.symbol,
    settings,
    skeleton: skeleton.symbol,
    motions: motionIds,
    uses: freeze(typedUses),
    connections,
    ...(hitzones.length > 0 ? { hitzones: freeze(hitzones) } : {}),
    span: decl.span,
  });
};

// ── Top-level HIR assembly ───────────────────────────────────────────────────────────────────

interface BuildSession {
  readonly diagnostics: AssetDiagnostic[];
  states: ReadonlyMap<string, BuildState>;
  declarations: number;
  treeNodes: number;
  treeLimitReported: boolean;
}

const indexClosureImports = (
  closure: WorkspaceCompilationClosure,
  issue: HirIssue,
): Map<string, Map<string, string>> => {
  const edgeMaps = new Map<string, Map<string, string>>();
  for (const edge of closure.imports) {
    const aliases = edgeMaps.get(edge.importer.key) ?? new Map<string, string>();
    if (aliases.has(edge.alias))
      issue(
        edge.importer.path,
        freeze({ start: edge.source.start, end: edge.source.end }),
        'asset.duplicate-import-alias',
        `Import alias "${edge.alias}" is declared more than once.`,
      );
    aliases.set(edge.alias, edge.target.key);
    edgeMaps.set(edge.importer.key, aliases);
  }
  return edgeMaps;
};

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
      designs.set(decl.id, indexDesignDeclaration(file, decl, designBudget, issue));
      if (imports.has(decl.id)) {
        issue(
          file.identity.path,
          decl.span,
          'asset.design-namespace',
          `Design "${decl.id}" conflicts with an import alias.`,
        );
      }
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
    const symbol: AssetSymbolId = freeze({
      modulePath: file.identity.key,
      name: decl.id,
      kind: decl.kind,
      ...(decl.kind === 'socket-contract' && decl.role && { socketRole: decl.role }),
      key: [file.identity.key, decl.kind, decl.id].join('\u0000'),
    });
    const entry = freeze({ symbol, declaration: decl, path: file.identity.path });
    symbols.set(decl.id, entry);
    if (decl.exported) exports.set(decl.id, entry);
  }
  return freeze({
    path: file.identity.path,
    file,
    imports,
    direct: directNames(file),
    symbols,
    exports,
    designs,
  });
};

const indexClosureStates = (
  closure: WorkspaceCompilationClosure,
  session: BuildSession,
  issue: HirIssue,
): ReadonlyMap<string, BuildState> => {
  const edgeMaps = indexClosureImports(closure, issue);
  const designBudget = { fields: 0 };
  const states = new Map<string, BuildState>();
  for (const file of closure.files) {
    const imports = edgeMaps.get(file.identity.key) ?? new Map<string, string>();
    states.set(file.identity.key, indexFileState(file, imports, session, designBudget, issue));
  }
  return states;
};

const resolveClosureDesigns = (states: ReadonlyMap<string, BuildState>, issue: HirIssue): void => {
  for (const ownerState of states.values()) validateModuleDirectBindings(ownerState, states, issue);
  const designState: DesignEvalState = {
    states,
    cached: new Map(),
    active: new Set(),
    issue,
    nodes: 0,
  };
  for (const ownerState of states.values())
    for (const owner of ownerState.designs.values())
      evaluateOwnerDesigns(designState, ownerState, owner);
  for (const ownerState of states.values()) elaborateModuleDeclarations(designState, ownerState);
};

const entriesOfKind = (states: ReadonlyMap<string, BuildState>, kind: AssetSymbolKind) => {
  const entries: { state: BuildState; entry: AssemblyEntry }[] = [];
  for (const state of states.values())
    for (const entry of state.symbols.values())
      if (entry.symbol.kind === kind) entries.push({ state, entry });
  return entries.sort((a, b) => compareText(a.entry.symbol.key, b.entry.symbol.key));
};

const collectDecls = <T extends { readonly symbol: AssetSymbolId }>(
  context: AssemblyContext,
  states: ReadonlyMap<string, BuildState>,
  kind: AssetSymbolKind,
  build: (scope: LowerScope, entry: AssemblyEntry) => T | null,
): Record<string, T> => {
  const target = nullRecord<T>();
  const scopes = new Map<BuildState, LowerScope>();
  for (const item of entriesOfKind(states, kind)) {
    let scope = scopes.get(item.state);
    if (scope === undefined) {
      scope = createLowerScope(context, item.state);
      scopes.set(item.state, scope);
    }
    const val = build(scope, item.entry);
    if (val !== null) target[val.symbol.key] = val;
  }
  return target;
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
  if (entry === undefined) {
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

const createAssemblyContext = (session: BuildSession, issue: HirIssue): AssemblyContext =>
  freeze({
    issue,
    errorCount: () => session.diagnostics.length,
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
  });

const buildAllDeclarations = (
  context: AssemblyContext,
  states: ReadonlyMap<string, BuildState>,
) => {
  const collect = <T extends { readonly symbol: AssetSymbolId }>(
    kind: AssetSymbolKind,
    build: (s: LowerScope, e: AssemblyEntry) => T | null,
  ) => collectDecls(context, states, kind, build);
  const socketContracts = collect('socket-contract', buildSocketContract);
  const rigs = collect('rig-contract', (s, e) => buildRigContract(s, e, socketContracts));
  const skeletons = collect('skeleton', (s, e) => buildSkeleton(s, e, rigs));
  const surfaceContracts = collect('surface-contract', (s, e) =>
    e.declaration.kind === 'surface-contract' ? buildSurfaceContract(s, e, e.declaration) : null,
  );
  const resolveChart = resolveStyles(context, states, entriesOfKind(states, 'style'));
  const surfaces = collect('surface', (s, e) => buildSurface(s, e, surfaceContracts, resolveChart));
  const components = collect('component', (s, e) =>
    buildComponent(s, e, rigs, socketContracts, surfaceContracts),
  );
  const motions = collect('motion', (s, e) => buildMotion(s, e, rigs));
  const assets = collect('asset', (s, e) =>
    buildAssetAssembly(s, e, skeletons, rigs, surfaces, components, motions),
  );
  return {
    socketContracts,
    rigs,
    skeletons,
    surfaceContracts,
    surfaces,
    components,
    motions,
    assets,
  };
};

const toSortedRecord = <T>(
  entries: Iterable<readonly [string, T]>,
): Readonly<Record<string, T>> => {
  const out = nullRecord<T>();
  for (const [k, v] of [...entries].sort(([a], [b]) => compareText(a, b))) out[k] = v;
  return freeze(out);
};

const assembleTypedHir = (
  closure: WorkspaceCompilationClosure,
  states: ReadonlyMap<string, BuildState>,
  declarations: ReturnType<typeof buildAllDeclarations>,
): TypedAssetHir => {
  const modules = nullRecord<TypedAssetModule>();
  const symbols = nullRecord<AssetSymbolId>();
  for (const state of [...states.values()].sort((a, b) =>
    compareText(a.file.identity.key, b.file.identity.key),
  )) {
    const decls = [...state.symbols.values()]
      .sort((a, b) => compareText(a.symbol.key, b.symbol.key))
      .map((e) => e.symbol);
    modules[state.file.identity.key] = freeze({
      path: state.path,
      id: state.file.identity.unitName,
      imports: toSortedRecord(state.imports),
      exports: toSortedRecord([...state.exports].map(([k, v]) => [k, v.symbol] as const)),
      declarations: freeze(decls),
    });
    for (const sym of decls) symbols[sym.key] = sym;
  }
  return deepFreeze({
    rootPath: closure.root.identity.path,
    modules: freeze(modules),
    symbols: freeze(symbols),
    socketContracts: freeze(declarations.socketContracts),
    rigs: freeze(declarations.rigs),
    skeletons: freeze(declarations.skeletons),
    surfaceContracts: freeze(declarations.surfaceContracts),
    surfaces: freeze(declarations.surfaces),
    components: freeze(declarations.components),
    motions: freeze(declarations.motions),
    assets: freeze(declarations.assets),
  });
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
  if (rootAsset === undefined)
    issue(
      rootState.path,
      rootState.file.unit.span,
      'asset.root-export',
      `Selected entry must export asset "${closure.build.entryName}".`,
    );
  const rootAssets = [...rootState.symbols.values()].filter((e) => e.symbol.kind === 'asset');
  if (
    rootAsset !== undefined &&
    (rootAssets.length !== 1 || rootAssets[0]!.symbol.key !== rootAsset.symbol.key)
  ) {
    issue(
      rootState.path,
      rootState.file.unit.span,
      'asset.root-export',
      'A selected source unit contains exactly the selected exported asset entry.',
    );
  }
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
    if (rootState === undefined) throw new TypeError('Sealed closure omitted its root state.');
    resolveClosureDesigns(states, issue);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    validateRootAsset(closure, rootState, issue);
    const declarations = buildAllDeclarations(createAssemblyContext(session, issue), states);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    return freeze({ ok: true as const, hir: assembleTypedHir(closure, states, declarations) });
  } catch (error) {
    if (!(error instanceof AssetBudgetAbort)) throw error;
    return freeze({ ok: false, diagnostics: freeze([...diagnostics].sort(compareDiagnostics)) });
  }
};
