import { choices, compareText, declFailure } from '@ashfox/internal-contracts';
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
  compileAndEvaluateHirExpression,
  compileHirExpression,
  directNames,
  evalNumber,
  evalOptionalScalar,
  evalScalar,
  evaluateHirExpression,
  exactUnitVector,
  exactZeroUnitVector,
  fractionToFloat,
  identityTypedFrame,
  isAssetExactFrame,
  nullRecord,
  toFloat,
  withinFrameBudget,
  withStyleSources,
  type AssemblyContext,
  type AssemblyEntry,
  type AssemblyState,
  type AssetExactFrame,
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
  type HirIssue,
  type ScalarCandidates,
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
  compileAssetExpression,
  evaluateAssetExpression,
  toAssetCanonicalNumber,
  type AssetBooleanValue,
  type AssetExpressionTypeEnvironment,
  type AssetNumberValue,
  type AssetValue,
} from './value';

// ── Design elaboration & direct import binding validation ────────────────────────────────────

interface DesignOwner {
  readonly file: WorkspaceCompilationFile;
  readonly declaration: AssetDesignDecl;
  readonly fields: ReadonlyMap<string, AssetDesignField>;
}

interface DesignState {
  readonly owners: Map<string, Map<string, DesignOwner>>;
  readonly direct: Map<string, Set<string>>;
  readonly nonDesign: Map<string, Set<string>>;
  readonly imports: Map<string, Map<string, string>>;
  readonly cached: Map<AssetDesignField, AssetValue | null>;
  readonly active: Set<AssetDesignField>;
  readonly issue: HirIssue;
  nodes: number;
  fields: number;
}

const designLiteral = (value: AssetValue, span: SourceSpan): ProgramExpr => {
  if (value.kind === 'number') {
    return freeze({
      kind: 'number',
      numerator: value.value.numerator,
      denominator: value.value.denominator,
      unit: value.value.unit,
      rawUnit: value.value.unit,
      text: '',
      span,
    });
  }
  if (value.kind === 'vector') {
    return freeze({
      kind: 'vector',
      values: freeze(value.values.map((c) => designLiteral(c, span))),
      span,
    });
  }
  if (value.kind === 'boolean') return freeze({ kind: 'boolean', value: value.value, span });
  if (value.kind === 'string') return freeze({ kind: 'string', value: value.value, span });
  return freeze({ kind: 'color', value: value.value, span });
};

const referenceName = (expr: ProgramExpr): string | null => {
  if (expr.kind === 'name') return expr.value;
  if (expr.kind !== 'member') return null;
  const obj = referenceName(expr.object);
  return obj === null ? null : obj + '.' + expr.member;
};

const validateDirectBindings = (
  file: WorkspaceCompilationFile,
  exportsByFile: ReadonlyMap<string, ReadonlySet<string>>,
  imports: ReadonlyMap<string, string> | undefined,
  issue: HirIssue,
): void => {
  const names = new Set(file.unit.declarations.map((d) => d.id));
  for (const item of file.unit.imports) {
    if (item.binding !== 'direct') continue;
    const target = imports?.get(item.alias);
    if (!target || !exportsByFile.get(target)?.has(item.alias)) {
      issue(
        file.identity.path,
        item.span,
        'asset.unresolved-symbol',
        'Cannot import ' + item.alias + '.',
      );
    }
    if (names.has(item.alias)) {
      issue(
        file.identity.path,
        item.span,
        'asset.duplicate-symbol',
        'Import conflicts with ' + item.alias + '.',
      );
    }
  }
};

const indexDesignDeclaration = (
  file: WorkspaceCompilationFile,
  declaration: AssetDesignDecl,
  state: DesignState,
): DesignOwner => {
  const indexed = new Map<string, AssetDesignField>();
  const members = new Set<string>();
  for (const member of [...declaration.fields, ...declaration.checks]) {
    state.fields += 1;
    if (state.fields > ASSET_BUDGET.declarations) {
      state.issue(
        file.identity.path,
        member.span,
        'asset.design-limit',
        'Design fields and checks exceed the closure budget.',
      );
      throw new AssetBudgetAbort();
    }
    if (members.has(member.id)) {
      state.issue(
        file.identity.path,
        member.span,
        'asset.design-duplicate-field',
        `Design member "${member.id}" has multiple owners.`,
      );
    }
    members.add(member.id);
  }
  for (const field of declaration.fields) indexed.set(field.id, field);
  return freeze({ file, declaration, fields: indexed });
};

const collectFileDesignOwners = (file: WorkspaceCompilationFile, state: DesignState): void => {
  const local = new Map<string, DesignOwner>();
  const nonDesign = new Set<string>();
  const names = new Set<string>();
  for (const decl of file.unit.declarations) {
    if (names.has(decl.id)) {
      state.issue(
        file.identity.path,
        decl.span,
        'asset.duplicate-symbol',
        `Symbol "${decl.id}" is declared more than once.`,
      );
    }
    names.add(decl.id);
    if (decl.kind === 'design') local.set(decl.id, indexDesignDeclaration(file, decl, state));
    else nonDesign.add(decl.id);
  }
  state.direct.set(file.identity.key, directNames(file));
  const fileImports = state.imports.get(file.identity.key);
  for (const [name, owner] of local) {
    if (fileImports?.has(name)) {
      state.issue(
        file.identity.path,
        owner.declaration.span,
        'asset.design-namespace',
        `Design "${name}" conflicts with an import alias.`,
      );
    }
  }
  state.owners.set(file.identity.key, local);
  state.nonDesign.set(file.identity.key, nonDesign);
};

const isImportedNonDesign = (
  state: DesignState,
  targetKey: string | undefined,
  segments: readonly string[],
): boolean =>
  segments.length === 2 &&
  targetKey !== undefined &&
  (state.nonDesign.get(targetKey)?.has(segments[1]!) ?? false);

const resolveDesignOwner = (
  state: DesignState,
  file: WorkspaceCompilationFile,
  segments: readonly string[],
) => {
  const local = state.owners.get(file.identity.key)?.get(segments[0]!);
  if (local !== undefined) return { owner: local, fieldIndex: 1, local: true };
  const targetKey = state.imports.get(file.identity.key)?.get(segments[0]!);
  if (targetKey && state.direct.get(file.identity.key)?.has(segments[0]!)) {
    return { owner: state.owners.get(targetKey)?.get(segments[0]!), fieldIndex: 1, local: false };
  }
  if (isImportedNonDesign(state, targetKey, segments))
    return { owner: undefined, fieldIndex: 2, local: false };
  return {
    owner: targetKey === undefined ? undefined : state.owners.get(targetKey)?.get(segments[1]!),
    fieldIndex: 2,
    local: false,
  };
};

const lookupDesignField = (
  state: DesignState,
  file: WorkspaceCompilationFile,
  raw: string,
  span: SourceSpan,
): Readonly<{ owner: DesignOwner; field: AssetDesignField; axis: string | null }> | null => {
  const segments = raw.split('.');
  const { owner, fieldIndex, local } = resolveDesignOwner(state, file, segments);
  const targetKey = state.imports.get(file.identity.key)?.get(segments[0]!);
  if (owner === undefined || (!local && !owner.declaration.exported)) {
    if (isImportedNonDesign(state, targetKey, segments)) return null;
    if (segments.length === 2 && ['x', 'y', 'z'].includes(segments[1]!) && targetKey === undefined)
      return null;
    if (segments.length > 1) {
      state.issue(
        file.identity.path,
        span,
        'asset.design-reference',
        `Cannot resolve exported design reference "${raw}".`,
      );
    }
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
      file.identity.path,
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

const transformDesignArray = <T>(
  state: DesignState,
  file: WorkspaceCompilationFile,
  input: readonly unknown[],
  scope: unknown,
  depth: number,
): T => {
  let changed = false;
  let out: unknown[] | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const item = input[i];
    if (isFillToneProperty(scope, item)) continue;
    const next = transformDesignValue(state, file, item, depth + 1);
    if (next !== item) {
      if (out === null) out = input.slice();
      out[i] = next;
      changed = true;
    }
  }
  if (!changed) return (Object.isFrozen(input) ? input : freeze(input.slice())) as T;
  return freeze(out!) as T;
};

const isDesignRefExpr = (
  value: object,
): value is Extract<ProgramExpr, { kind: 'name' | 'member' }> => {
  const kind = (value as { kind?: unknown }).kind;
  return kind === 'name' || kind === 'member';
};

const transformSlotStatements = (
  state: DesignState,
  file: WorkspaceCompilationFile,
  value: readonly unknown[],
  depth: number,
): unknown => {
  const mapped = value.map((stmt) =>
    skipSlotSubstitution(stmt) ? stmt : transformDesignValue(state, file, stmt, depth + 1),
  );
  return mapped.some((m, i) => m !== value[i]) ? freeze(mapped) : value;
};

const transformDesignRecord = <T>(
  state: DesignState,
  file: WorkspaceCompilationFile,
  input: Record<string, unknown>,
  depth: number,
): T => {
  let out: Record<string, unknown> | null = null;
  const skipVariants = input.kind === 'geometry-block' && input.keyword === 'expression_slot';
  for (const key of Object.keys(input)) {
    const value = input[key];
    const next =
      skipVariants && key === 'statements' && Array.isArray(value)
        ? transformSlotStatements(state, file, value, depth)
        : key === 'span'
          ? value
          : transformDesignValue(state, file, value, depth + 1, input.kind);
    if (next === value) continue;
    out ??= { ...input };
    out[key] = next;
  }
  return (
    out === null ? (Object.isFrozen(input) ? input : freeze({ ...input })) : freeze(out)
  ) as T;
};

const resolveDesignRefExpr = (
  state: DesignState,
  file: WorkspaceCompilationFile,
  expr: ProgramExpr,
): ProgramExpr | null => {
  const name = referenceName(expr);
  if (name === null || name.indexOf('.') < 0) return null;
  const target = lookupDesignField(state, file, name, expr.span);
  if (target === null) return null;
  const value = evaluateDesignField(state, target.owner, target.field);
  if (value === null) return null;
  if (target.axis === null) return designLiteral(value, expr.span);
  const index = target.axis === 'x' ? 0 : target.axis === 'y' ? 1 : 2;
  if (value.kind !== 'vector' || value.values[index] === undefined) {
    state.issue(
      file.identity.path,
      expr.span,
      'asset.design-axis',
      `Design reference "${name}" selects an unavailable vector axis.`,
    );
    return null;
  }
  return designLiteral(value.values[index]!, expr.span);
};

const transformDesignValue = <T>(
  state: DesignState,
  file: WorkspaceCompilationFile,
  input: T,
  depth = 0,
  scope?: unknown,
): T => {
  state.nodes += 1;
  if (state.nodes > ASSET_BUDGET.treeNodes * 16 || depth > 128) {
    state.issue(
      file.identity.path,
      file.unit.span,
      'asset.design-limit',
      'Design elaboration exceeds the semantic traversal budget.',
    );
    throw new AssetBudgetAbort();
  }
  if (input === null || typeof input !== 'object') return input;
  if (Array.isArray(input)) return transformDesignArray<T>(state, file, input, scope, depth);
  if (isDesignRefExpr(input)) {
    const replacement = resolveDesignRefExpr(state, file, input);
    if (replacement !== null) return replacement as T;
  }
  return transformDesignRecord<T>(state, file, input as Record<string, unknown>, depth);
};

const evaluateDesignField = (
  state: DesignState,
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
  const expr = transformDesignValue(state, owner.file, field.value);
  const value = compileAndEvaluateHirExpression(
    expr,
    field.type,
    new Map(),
    new Map(),
    owner.file.identity.path,
    state.issue,
  );
  state.active.delete(field);
  state.cached.set(field, value);
  return value;
};

const evaluateOwnerDesigns = (state: DesignState, owner: DesignOwner): void => {
  for (const field of owner.fields.values()) evaluateDesignField(state, owner, field);
  for (const check of owner.declaration.checks) {
    const value = compileAndEvaluateHirExpression(
      transformDesignValue(state, owner.file, check.value),
      'bool',
      new Map(),
      new Map(),
      owner.file.identity.path,
      state.issue,
    );
    if (value?.kind === 'boolean' && !value.value) {
      state.issue(
        owner.file.identity.path,
        check.span,
        'asset.design-check',
        `Design check "${owner.declaration.id}.${check.id}" failed.`,
      );
    }
  }
};

const elaborateClosureFile = (
  state: DesignState,
  file: WorkspaceCompilationFile,
): WorkspaceCompilationFile => {
  const declarations = file.unit.declarations.filter((d) => d.kind !== 'design');
  const designs = state.owners.get(file.identity.key)!;
  const imports = state.imports.get(file.identity.key) ?? new Map();
  for (const decl of declarations) {
    if (decl.kind !== 'component') continue;
    for (const binding of [...decl.parameters, ...decl.ports]) {
      if (designs.has(binding.id) || imports.has(binding.id)) {
        state.issue(
          file.identity.path,
          binding.span,
          'asset.design-namespace',
          `Component binding "${binding.id}" conflicts with a design or import namespace.`,
        );
      }
    }
  }
  return freeze({
    ...file,
    unit: freeze({
      ...file.unit,
      declarations: freeze(declarations.map((d) => transformDesignValue(state, file, d))),
    }),
  });
};

const elaborateAssetDesigns = (
  closure: WorkspaceCompilationClosure,
  issue: HirIssue,
): WorkspaceCompilationClosure => {
  const exportsByFile = new Map(
    closure.files.map((f) => [f.identity.key, new Set(f.exportedNames)]),
  );
  const imports = new Map<string, Map<string, string>>();
  for (const edge of closure.imports) {
    const aliases = imports.get(edge.importer.key) ?? new Map<string, string>();
    aliases.set(edge.alias, edge.target.key);
    imports.set(edge.importer.key, aliases);
  }
  const state: DesignState = {
    owners: new Map(),
    direct: new Map(),
    nonDesign: new Map(),
    imports,
    cached: new Map(),
    active: new Set(),
    issue,
    nodes: 0,
    fields: 0,
  };
  for (const file of closure.files) collectFileDesignOwners(file, state);
  for (const file of closure.files)
    validateDirectBindings(file, exportsByFile, imports.get(file.identity.key), issue);
  for (const local of state.owners.values())
    for (const owner of local.values()) evaluateOwnerDesigns(state, owner);
  const elaborated = closure.files.map((file) => elaborateClosureFile(state, file));
  const root = elaborated.find((file) => file.identity.key === closure.root.identity.key);
  if (root === undefined || !exportsByFile.has(root.identity.key))
    throw new TypeError('Design closure omitted root.');
  return freeze({ ...closure, files: freeze(elaborated), root });
};

// ── Typed frames ─────────────────────────────────────────────────────────────────────────────

const toSignedCoord = (val: AssetValue | null): AssetSignedCoordinate | null => {
  if (val?.kind !== 'number' || val.type !== 'integer' || val.value.denominator !== 1n) return null;
  if (val.value.numerator === -1n) return -1;
  if (val.value.numerator === 0n) return 0;
  return val.value.numerator === 1n ? 1 : null;
};

const readFrameAxis = (
  expr: ProgramExpr | undefined,
  path: string,
  ownerSpan: SourceSpan,
  issue: HirIssue,
): AssetSignedAxis | null => {
  if (expr === undefined || expr.kind !== 'vector' || expr.values.length !== 3) {
    issue(
      path,
      expr?.span ?? ownerSpan,
      'asset.invalid-frame',
      'Frame axes require exact three-component signed integer vectors.',
    );
    return null;
  }
  const values: AssetSignedCoordinate[] = [];
  for (const comp of expr.values) {
    const typed = compileHirExpression(comp, 'integer', new Map(), path, issue);
    const coord = toSignedCoord(
      typed === null ? null : evaluateHirExpression(typed, new Map(), path, issue),
    );
    if (coord === null)
      issue(
        path,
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
  expr: ProgramExpr | undefined,
  path: string,
  issue: HirIssue,
): AssetExactUnitVector | null => {
  if (expr === undefined) return exactZeroUnitVector();
  const typed = compileHirExpression(expr, 'vec3<unit>', new Map(), path, issue);
  const val = typed === null ? null : evaluateHirExpression(typed, new Map(), path, issue);
  if (val === null) return null;
  const vec = exactUnitVector(val);
  if (vec === null)
    issue(path, expr.span, 'asset.invalid-frame', 'Frame origin requires an exact vec3<unit>.');
  return vec;
};

const readFramePropertyMap = (declaration: AssetFrameDecl, path: string, issue: HirIssue) => {
  const properties = new Map<string, AssetFrameDecl['properties'][number]>();
  for (const prop of declaration.properties) {
    if (properties.has(prop.name)) {
      issue(
        path,
        prop.span,
        'asset.duplicate-frame-field',
        'Frame field "' + prop.name + '" is declared more than once.',
      );
    } else properties.set(prop.name, prop);
    if (
      prop.name !== 'at' &&
      prop.name !== 'x_axis' &&
      prop.name !== 'y_axis' &&
      prop.name !== 'z_axis'
    ) {
      issue(
        path,
        prop.span,
        'asset.invalid-frame',
        'Frames only accept at, x_axis, y_axis, and z_axis fields.',
      );
    }
  }
  return properties;
};

const buildTypedFrame = (
  path: string,
  declaration: AssetFrameDecl | null,
  explicitOrigin: ProgramExpr | null,
  required: boolean,
  ownerSpan: SourceSpan,
  handedness: 'right' | 'left',
  issue: HirIssue,
): TypedFrame | null => {
  if (declaration === null) {
    if (required) {
      issue(path, ownerSpan, 'asset.missing-frame', 'This declaration requires an explicit frame.');
      return null;
    }
    if (explicitOrigin === null) return identityTypedFrame();
    const o = readFrameOrigin(explicitOrigin, path, issue);
    return o === null ? null : freeze({ ...identityTypedFrame(), origin: o });
  }
  const properties = readFramePropertyMap(declaration, path, issue);
  if (explicitOrigin !== null && properties.has('at')) {
    issue(
      path,
      properties.get('at')!.span,
      'asset.duplicate-frame-origin',
      'A frame cannot combine a separate origin with a frame origin.',
    );
    return null;
  }
  const x = readFrameAxis(properties.get('x_axis')?.value, path, declaration.span, issue);
  const y = readFrameAxis(properties.get('y_axis')?.value, path, declaration.span, issue);
  const z = readFrameAxis(properties.get('z_axis')?.value, path, declaration.span, issue);
  const o = readFrameOrigin(explicitOrigin ?? properties.get('at')?.value, path, issue);
  if (x === null || y === null || z === null || o === null) return null;
  const frame: AssetExactFrame = freeze({
    origin: o,
    xAxis: x,
    yAxis: y,
    zAxis: z,
    determinant: handedness === 'right' ? 1 : -1,
  });
  if (!isAssetExactFrame(frame)) {
    issue(
      path,
      declaration.span,
      'asset.invalid-frame',
      'Frame axes must be signed orthonormal axes with the declared handedness.',
    );
    return null;
  }
  return frame;
};

// ── Socket contracts, rig contracts & skeletons ──────────────────────────────────────────────

const buildSocketContract = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
): TypedSocketContract | null => {
  const decl = entry.declaration as AssetSocketContractDecl;
  const frame = buildTypedFrame(
    state.path,
    decl.frame,
    null,
    decl.handedness === 'left',
    decl.span,
    decl.handedness,
    context.issue,
  );
  if (frame === null) return null;
  if (frame.origin.some((v) => v.numerator !== 0n)) {
    context.issue(
      state.path,
      decl.frame?.span ?? decl.span,
      'asset.socket-contract-origin',
      'Socket contract frames must have an exact zero origin.',
    );
    return null;
  }
  return freeze({ symbol: entry.symbol, handedness: decl.handedness, frame, span: decl.span });
};

const evalRigScalar = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
  type: AssetValueType,
): number | null => {
  const val = compileAndEvaluateHirExpression(
    expr,
    type,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  return val?.kind === 'number'
    ? Number(val.value.numerator) / Number(val.value.denominator)
    : null;
};

const evalRigVec3 = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
  expectedType: Extract<AssetValueType, 'vec3<unit>' | 'vec3<ratio>'>,
): readonly [number, number, number] | undefined => {
  const val = compileAndEvaluateHirExpression(
    expr,
    expectedType,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  if (val?.kind !== 'vector' || val.values.length !== 3) return undefined;
  return freeze([
    Number(val.values[0]!.value.numerator) / Number(val.values[0]!.value.denominator),
    Number(val.values[1]!.value.numerator) / Number(val.values[1]!.value.denominator),
    Number(val.values[2]!.value.numerator) / Number(val.values[2]!.value.denominator),
  ] as const);
};

const readLimitRange = (
  context: AssemblyContext,
  state: AssemblyState,
  range: readonly [ProgramExpr, ProgramExpr] | null,
): readonly [number, number] | undefined => {
  if (range === null) return undefined;
  const min = evalRigScalar(context, state, range[0], 'degree');
  const max = evalRigScalar(context, state, range[1], 'degree');
  if (min === null || max === null) return undefined;
  if (min > max) {
    context.issue(
      state.path,
      range[0].span,
      'asset.invalid-property',
      'Joint limit minimum must not exceed maximum.',
    );
    return undefined;
  }
  return freeze([min, max] as const);
};

const readLocalJointRef = (
  context: AssemblyContext,
  state: AssemblyState,
  ref: AssetRigContractDecl['joints'][number]['parent'],
  code: 'asset.invalid-joint-parent' | 'asset.invalid-joint-mirror',
  message: string,
): string | null => {
  if (ref === null) return null;
  if (ref.segments.length === 1) return ref.segments[0]!;
  context.issue(state.path, ref.span, code, message);
  return null;
};

const readJointLimits = (
  context: AssemblyContext,
  state: AssemblyState,
  limits: AssetRigContractDecl['joints'][number]['limits'],
): JointLimits | null => {
  if (!limits) return null;
  const pitch = readLimitRange(context, state, limits.pitch);
  const yaw = readLimitRange(context, state, limits.yaw);
  const roll = readLimitRange(context, state, limits.roll);
  if (pitch === undefined && yaw === undefined && roll === undefined) return null;
  return freeze({
    ...(pitch ? { pitch } : {}),
    ...(yaw ? { yaw } : {}),
    ...(roll ? { roll } : {}),
  });
};

const buildRigJoints = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
) => {
  const joints = nullRecord<TypedRigContract['joints'][string]>();
  for (const joint of decl.joints) {
    if (joints[joint.id] !== undefined) {
      context.issue(
        state.path,
        joint.span,
        'asset.duplicate-joint',
        `Rig joint "${joint.id}" is declared more than once.`,
      );
    }
    const frame = buildTypedFrame(
      state.path,
      joint.frame,
      null,
      decl.handedness === 'left',
      joint.span,
      decl.handedness,
      context.issue,
    );
    const parent = readLocalJointRef(
      context,
      state,
      joint.parent,
      'asset.invalid-joint-parent',
      'Rig joint parents are local semantic joint names.',
    );
    const mirror = readLocalJointRef(
      context,
      state,
      joint.mirror,
      'asset.invalid-joint-mirror',
      'Rig mirror pairs are local semantic joint names.',
    );
    if (new Set(joint.channels).size !== joint.channels.length) {
      context.issue(
        state.path,
        joint.span,
        'asset.duplicate-joint-channel',
        'A rig joint cannot declare the same transform channel twice.',
      );
    }
    const limits = readJointLimits(context, state, joint.limits);
    if (frame !== null) {
      joints[joint.id] = freeze({
        id: joint.id,
        parent,
        ...jointBinding(joint),
        frame,
        channels: freeze([...joint.channels]),
        mirror,
        limits,
        span: joint.span,
      });
    }
  }
  return joints;
};

const validateJointMirror = (
  context: AssemblyContext,
  state: AssemblyState,
  joint: TypedRigContract['joints'][string],
  joints: TypedRigContract['joints'],
): void => {
  if (joint.mirror === null) return;
  const other = joints[joint.mirror];
  if (joint.mirror === joint.id) {
    context.issue(
      state.path,
      joint.span,
      'asset.invalid-joint-mirror',
      `Rig joint "${joint.id}" cannot mirror itself.`,
    );
  } else if (other === undefined || other.mirror !== joint.id) {
    context.issue(
      state.path,
      joint.span,
      'asset.invalid-joint-mirror',
      `Rig joint "${joint.id}" requires a reciprocal mirror pair.`,
    );
  } else if (
    joint.id < other.id &&
    (joint.channels.length !== other.channels.length ||
      joint.channels.some((c) => !other.channels.includes(c)))
  ) {
    context.issue(
      state.path,
      joint.span,
      'asset.mirror-channel-mismatch',
      `Mirrored joints "${joint.id}" and "${other.id}" must expose identical channels.`,
    );
  }
};

const checkRigAcyclic = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
): void => {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) {
      context.issue(
        state.path,
        joints[id]?.span ?? decl.span,
        'asset.rig-cycle',
        'Rig joint parents must form an acyclic tree.',
      );
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    const parent = joints[id]?.parent;
    if (parent !== null && parent !== undefined) visit(parent);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of Object.keys(joints)) visit(id);
};

const validateRigJoints = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
): void => {
  for (const joint of Object.values(joints)) {
    if (joint.parent !== null && joints[joint.parent] === undefined) {
      context.issue(
        state.path,
        joint.span,
        'asset.missing-joint-parent',
        `Rig joint "${joint.id}" names a missing parent "${joint.parent}".`,
      );
    }
    validateJointMirror(context, state, joint, joints);
  }
  if (Object.values(joints).filter((j) => j.parent === null).length !== 1) {
    context.issue(
      state.path,
      decl.span,
      'asset.rig-root',
      'A rig contract requires exactly one semantic root joint.',
    );
  }
  checkRigAcyclic(context, state, decl, joints);
};

const buildRigSocket = (
  context: AssemblyContext,
  state: AssemblyState,
  socket: AssetRigContractDecl['sockets'][number],
  joints: TypedRigContract['joints'],
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
): TypedRigSocket | null => {
  const contractEntry = context.resolve(state, socket.contract, 'socket-contract');
  const contract = contractEntry === null ? null : socketContracts[contractEntry.symbol.key];
  if (contractEntry !== null && contract === undefined) {
    context.issue(
      state.path,
      socket.contract.span,
      'asset.internal-reference',
      'Resolved socket contract is missing from the typed HIR index.',
    );
  }
  const joint = socket.joint.segments.length === 1 ? socket.joint.segments[0]! : '';
  if (socket.joint.segments.length !== 1 || joints[joint] === undefined) {
    context.issue(
      state.path,
      socket.joint.span,
      'asset.missing-socket-joint',
      'Rig sockets must bind one local semantic joint.',
    );
  }
  if (contractEntry === null || !contract) return null;
  const localFrame = buildTypedFrame(
    state.path,
    socket.frame,
    null,
    contract.handedness === 'left',
    socket.span,
    contract.handedness,
    context.issue,
  );
  return localFrame !== null && joint !== ''
    ? freeze({
        contract: contractEntry.symbol,
        joint,
        capacity: socket.capacity,
        frame: localFrame,
        span: socket.span,
      })
    : null;
};

const buildRigSockets = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
): Readonly<Record<string, TypedRigSocket>> => {
  const sockets = nullRecord<TypedRigSocket>();
  for (const socket of decl.sockets) {
    if (sockets[socket.id] !== undefined) {
      context.issue(
        state.path,
        socket.span,
        'asset.duplicate-socket',
        `Rig socket "${socket.id}" is declared more than once.`,
      );
    }
    const built = buildRigSocket(context, state, socket, joints, socketContracts);
    if (built !== null) sockets[socket.id] = built;
  }
  return freeze(sockets);
};

const buildRigChains = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => {
  const chains = nullRecord<TypedRigChain>();
  for (const chain of decl.chains) {
    if (chains[chain.id] !== undefined)
      context.issue(
        state.path,
        chain.span,
        'asset.duplicate-chain',
        `Rig chain "${chain.id}" is declared more than once.`,
      );
    const ids: string[] = [];
    for (const ref of chain.joints) {
      const id = ref.segments.length === 1 ? ref.segments[0]! : '';
      if (id === '' || joints[id] === undefined)
        context.issue(
          state.path,
          ref.span,
          'asset.missing-chain-joint',
          `Chain "${chain.id}" references missing joint "${id}".`,
        );
      else ids.push(id);
    }
    chains[chain.id] = freeze({ id: chain.id, joints: freeze(ids), span: chain.span });
  }
  return freeze(chains);
};

const buildRigIkLimb = (
  context: AssemblyContext,
  state: AssemblyState,
  ik: AssetRigContractDecl['ikLimbs'][number],
  joints: TypedRigContract['joints'],
  onlyChildren: ReadonlyMap<string, string | null>,
): TypedRigIkLimb | null => {
  const upper = ik.chain[0].segments[0] ?? '';
  const lower = ik.chain[1].segments[0] ?? '';
  if (upper === lower || !joints[upper] || joints[lower]?.parent !== upper) {
    context.issue(
      state.path,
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
    context.issue(
      state.path,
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
    pole: ik.pole
      ? (evalRigVec3(context, state, ik.pole, 'vec3<ratio>') ?? [0, 0, -1])
      : ([0, 0, -1] as const),
    ground: ik.ground ? evalRigScalar(context, state, ik.ground, 'unit') : null,
    mirror: ik.mirror?.segments[0] ?? null,
    span: ik.span,
  });
};

const buildRigIkLimbs = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => {
  const ikLimbs = nullRecord<TypedRigIkLimb>();
  if (!decl.ikLimbs.length) return freeze(ikLimbs);
  const onlyChildren = new Map<string, string | null>();
  for (const { id, parent } of Object.values(joints))
    if (parent !== null) onlyChildren.set(parent, onlyChildren.has(parent) ? null : id);
  for (const ik of decl.ikLimbs) {
    if (ikLimbs[ik.id] !== undefined)
      context.issue(
        state.path,
        ik.span,
        'asset.duplicate-ik-limb',
        `Rig ik_limb "${ik.id}" is declared more than once.`,
      );
    const built = buildRigIkLimb(context, state, ik, joints, onlyChildren);
    if (built !== null) ikLimbs[ik.id] = built;
  }
  return freeze(ikLimbs);
};

const buildRigAnchors = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => {
  const anchors = nullRecord<TypedRigAnchor>();
  for (const anchor of decl.anchors) {
    if (anchors[anchor.id] !== undefined)
      context.issue(
        state.path,
        anchor.span,
        'asset.duplicate-anchor',
        `Rig anchor "${anchor.id}" is declared more than once.`,
      );
    const joint = anchor.joint.segments[0] ?? '';
    if (joints[joint] === undefined) {
      context.issue(
        state.path,
        anchor.joint.span,
        'asset.missing-anchor-joint',
        `Rig anchor "${anchor.id}" references missing joint "${joint}".`,
      );
      continue;
    }
    anchors[anchor.id] = freeze({
      id: anchor.id,
      ...(anchor.role && { role: anchor.role }),
      joint,
      offset: anchor.offset
        ? (evalRigVec3(context, state, anchor.offset, 'vec3<unit>') ?? [0, 0, 0])
        : ([0, 0, 0] as const),
      span: anchor.span,
    });
  }
  return freeze(anchors);
};

const buildRigExtras = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => ({
  chains: buildRigChains(context, state, decl, joints),
  ikLimbs: buildRigIkLimbs(context, state, decl, joints),
  anchors: buildRigAnchors(context, state, decl, joints),
});

const buildRigContract = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
): TypedRigContract | null => {
  const decl = entry.declaration as AssetRigContractDecl;
  const frame = buildTypedFrame(
    state.path,
    decl.frame,
    null,
    decl.handedness === 'left',
    decl.span,
    decl.handedness,
    context.issue,
  );
  const joints = buildRigJoints(context, state, decl);
  validateRigJoints(context, state, decl, joints);
  const sockets = buildRigSockets(context, state, decl, joints, socketContracts);
  const extras = buildRigExtras(context, state, decl, joints);
  return frame === null
    ? null
    : freeze({
        symbol: entry.symbol,
        frame,
        handedness: decl.handedness,
        joints: freeze(joints),
        sockets,
        ...extras,
        span: decl.span,
      });
};

const buildSkeleton = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  rigs: Readonly<Record<string, TypedRigContract>>,
): TypedSkeleton | null => {
  const decl = entry.declaration as AssetSkeletonDecl;
  const rigEntry = context.resolve(state, decl.implements, 'rig-contract');
  if (rigEntry === null) return null;
  const rig = rigs[rigEntry.symbol.key];
  if (!rig) {
    context.issue(
      state.path,
      decl.implements.span,
      'asset.internal-reference',
      'Resolved rig contract is missing from the typed HIR index.',
    );
    return null;
  }
  const binds = nullRecord<TypedFrame>();
  for (const binding of decl.binds) {
    if (binds[binding.joint] !== undefined)
      context.issue(
        state.path,
        binding.span,
        'asset.duplicate-skeleton-bind',
        `Skeleton joint "${binding.joint}" is bound more than once.`,
      );
    if (rig.joints[binding.joint] === undefined) {
      context.issue(
        state.path,
        binding.span,
        'asset.unknown-skeleton-joint',
        `Skeleton binds a joint outside rig "${binding.joint}".`,
      );
      continue;
    }
    const frame = buildTypedFrame(
      state.path,
      binding.frame,
      binding.parentOrigin,
      rig.handedness === 'left',
      binding.span,
      rig.handedness,
      context.issue,
    );
    if (frame !== null) binds[binding.joint] = frame;
  }
  for (const joint of Object.keys(rig.joints)) {
    if (binds[joint] === undefined)
      context.issue(
        state.path,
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
  if (expr.kind === 'binary') {
    indexExprSpans(sources, path, expr.left);
    indexExprSpans(sources, path, expr.right);
  } else if (expr.kind === 'unary') indexExprSpans(sources, path, expr.operand);
  else if (expr.kind === 'member') indexExprSpans(sources, path, expr.object);
  else if (expr.kind === 'vector') expr.values.forEach((v) => indexExprSpans(sources, path, v));
  else if (expr.kind === 'call') expr.args.forEach((a) => indexExprSpans(sources, path, a));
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

interface StyleNode {
  readonly depth: number;
  readonly parent: StyleNode | null;
  readonly body: ChartBody;
  readonly entry: AssemblyEntry;
}

const buildStyleBody = (statements: ChartStatements): StyleBody => {
  let weight = 0;
  const patterns = new Set<StyleAlgorithm>();
  for (const s of statements) {
    weight += stmtWeight(s);
    if (s.kind === 'pattern') patterns.add(s.algorithm);
  }
  return { statements, patterns, weight };
};

const collectStyleNodes = (
  context: AssemblyContext,
  states: ReadonlyMap<string, AssemblyState>,
  styles: readonly { entry: AssemblyEntry }[],
): Map<AssemblyEntry, StyleNode> => {
  const nodes = new Map<AssemblyEntry, StyleNode>();
  const active = new Set<AssemblyEntry>();
  const visit = (entry: AssemblyEntry): StyleNode | null => {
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
    const cached = nodes.get(entry);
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
    const parent = target ? visit(target) : null;
    active.delete(entry);
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > 3)
      context.issue(
        entry.path,
        style.span,
        'asset.style-depth',
        'Style inheritance allows at most three levels.',
      );
    const node = { entry, depth, parent, body: bindBodyMasks(context, state, style) };
    nodes.set(entry, node);
    return node;
  };
  for (const { entry } of styles) visit(entry);
  return nodes;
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
  if (!base)
    return freeze({
      kind: 'chart',
      id: chart.id,
      span: chart.span,
      layout: chart.layout,
      statements: body.statements,
    });
  const charge = (count: number) => context.chargeTree(state.path, chart.span, count);
  const statements = mergeStyleBody(base, body, charge);
  if (statements === base.statements) charge(base.weight);
  if (chart.layout === 'flat' && statements.some((s) => s.kind === 'face')) {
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

const resolveStyles = (
  context: AssemblyContext,
  states: ReadonlyMap<string, AssemblyState>,
  styles: readonly { entry: AssemblyEntry }[],
): ChartResolver => {
  const nodes = collectStyleNodes(context, states, styles);
  const sources = new WeakMap<SourceSpan, string>();
  const cache = new Map<AssemblyEntry, StyleBody>();
  for (const { entry, body, parent } of nodes.values()) {
    indexStyleSources(sources, entry.path, body.statements);
    const base = parent ? cache.get(parent.entry)! : null;
    const statements = base
      ? mergeStyleBody(base, body, (c) => context.chargeTree(entry.path, entry.declaration.span, c))
      : body.statements;
    cache.set(entry, base?.statements === statements ? base : buildStyleBody(statements));
  }
  return {
    stylePath: sources.get.bind(sources),
    resolve: (state, chart) => resolveSingleChart(context, cache, state, chart),
  };
};

const readPositiveTexel = (
  expr: ProgramExpr | null,
  path: string,
  owner: SourceSpan,
  issue: HirIssue,
): AssetTexelValue | null => {
  if (expr === null) {
    issue(path, owner, 'asset.missing-size', 'An explicit integral texel size is required.');
    return null;
  }
  const value = compileAndEvaluateHirExpression(expr, 'texel', new Map(), new Map(), path, issue);
  if (
    value?.kind !== 'number' ||
    value.type !== 'texel' ||
    value.value.denominator !== 1n ||
    value.value.numerator <= 0n
  ) {
    issue(
      path,
      expr.span,
      'asset.invalid-size',
      'Atlas and chart dimensions require positive integral texel values.',
    );
    return null;
  }
  return value as AssetTexelValue;
};

const buildSurfaceContract = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  decl: AssetSurfaceContractDecl,
): TypedSurfaceContract | null => {
  if (decl.material === null)
    context.issue(
      state.path,
      decl.span,
      'asset.missing-material',
      'Surface contracts require an explicit material.',
    );
  const charts = nullRecord<TypedChartAbi>();
  for (const chart of decl.charts) {
    if (charts[chart.id] !== undefined)
      context.issue(
        state.path,
        chart.span,
        'asset.duplicate-chart',
        `Surface chart "${chart.id}" is declared more than once.`,
      );
    let width: AssetTexelValue | null = null;
    let height: AssetTexelValue | null = null;
    if (chart.size !== null) {
      if (chart.size.kind !== 'vector' || chart.size.values.length !== 2) {
        context.issue(
          state.path,
          chart.span,
          'asset.invalid-size',
          'Chart size requires (width, height) in pixels.',
        );
        continue;
      }
      width = readPositiveTexel(chart.size.values[0]!, state.path, chart.span, context.issue);
      height = readPositiveTexel(chart.size.values[1]!, state.path, chart.span, context.issue);
      if (width === null || height === null) continue;
    }
    charts[chart.id] = freeze({
      id: chart.id,
      layout: chart.layout,
      width,
      height,
      coverage: chart.coverage,
      span: chart.span,
    });
  }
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

const readChartOrigin = (
  stmt: ProgramTextureChart,
  path: string,
  issue: (path: string, span: SourceSpan, code: string, message: string) => void,
): { origin: readonly [bigint, bigint] | null; originSpan: SourceSpan } => {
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
      path,
      originSpan,
      'asset.invalid-chart-origin',
      'Surface chart origins require exactly two integral texel coordinates.',
    );
  return { origin, originSpan };
};

const collectConcreteCharts = (
  texture: ProgramTextureDecl | null,
  path: string,
  issue: (path: string, span: SourceSpan, code: string, message: string) => void,
): Map<string, SurfaceChartInfo> => {
  const charts = new Map<string, SurfaceChartInfo>();
  for (const stmt of texture?.statements ?? []) {
    if (stmt.kind !== 'chart') continue;
    if (charts.has(stmt.id))
      issue(
        path,
        stmt.span,
        'asset.duplicate-chart',
        'Surface texture chart "' + stmt.id + '" is declared more than once.',
      );
    const { origin, originSpan } = readChartOrigin(stmt, path, issue);
    charts.set(stmt.id, {
      layout: stmt.layout,
      maskSpan: stmt.statements.find((c) => c.kind === 'mask')?.span ?? null,
      origin,
      originSpan,
      span: stmt.span,
    });
  }
  return charts;
};

const validateConcreteChart = (
  chart: TypedChartAbi,
  concrete: SurfaceChartInfo | undefined,
  fallbackSpan: SourceSpan,
  path: string,
  issue: (path: string, span: SourceSpan, code: string, message: string) => void,
): void => {
  if (concrete === undefined) {
    issue(
      path,
      fallbackSpan,
      'asset.missing-chart',
      'Surface texture is missing ABI chart "' + chart.id + '".',
    );
    return;
  }
  if (concrete.layout !== chart.layout)
    issue(
      path,
      concrete.span,
      'asset.chart-layout-mismatch',
      'Surface chart "' + chart.id + '" has the wrong layout.',
    );
  if (concrete.origin !== null && (concrete.origin[0] < 0n || concrete.origin[1] < 0n)) {
    issue(
      path,
      concrete.originSpan,
      'asset.chart-out-of-bounds',
      'Surface chart "' + chart.id + '" lies outside its texture atlas.',
    );
  }
  if (chart.coverage === 'binary' && concrete.maskSpan === null)
    issue(
      path,
      concrete.span,
      'asset.missing-coverage',
      'Binary chart "' + chart.id + '" requires an explicit mask.',
    );
  if (concrete.maskSpan !== null && concrete.layout !== 'flat')
    issue(
      path,
      concrete.maskSpan,
      'asset.chart-coverage-mismatch',
      'Only flat charts can use masks.',
    );
  if (chart.coverage === 'opaque' && concrete.maskSpan !== null)
    issue(
      path,
      concrete.maskSpan,
      'asset.chart-coverage-mismatch',
      'Opaque chart "' + chart.id + '" cannot declare transparent coverage.',
    );
};

const validateConcreteSurfaceCharts = (
  source: AssetUnloweredTextureSource | null,
  definition: TypedSurfaceContract,
  path: string,
  ownerSpan: SourceSpan,
  issue: (path: string, span: SourceSpan, code: string, message: string) => void,
): void => {
  const texture: ProgramTextureDecl | null = source?.payload ?? null;
  if (texture === null) {
    issue(
      path,
      ownerSpan,
      'asset.missing-surface-texture',
      'A concrete surface must directly own an explicit texture payload.',
    );
  }
  const charts = collectConcreteCharts(texture, path, issue);
  for (const chart of Object.values(definition.charts)) {
    validateConcreteChart(chart, charts.get(chart.id), source?.span ?? ownerSpan, path, issue);
  }
  for (const [id, concrete] of charts) {
    if (definition.charts[id] === undefined)
      issue(
        path,
        concrete.span,
        'asset.unknown-chart',
        'Surface texture declares chart "' + id + '" outside its ABI.',
      );
  }
  if (texture !== null && texture.statements.length === 0)
    issue(
      path,
      texture.span,
      'asset.missing-chart',
      'Surface texture must contain its ABI charts.',
    );
};

const resolveStampDecl = (
  stamp: ProgramTextureStampDecl,
  context: AssemblyContext,
  state: AssemblyState,
): ProgramTextureStampDecl => {
  if (stamp.source.kind === 'inline') return stamp;
  const { target, args } = stamp.source;
  const template = context.resolve(state, target, 'stamp')?.declaration;
  if (template?.kind !== 'stamp') return stamp;
  if (args.length !== template.parameters.length) {
    context.issue(
      state.path,
      stamp.span,
      'asset.stamp-arity',
      'Expected ' + template.parameters.length + ' stamp color arguments.',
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
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetSurfaceDecl,
  resolveChart: ChartResolver,
): AssetUnloweredTextureSource | null => {
  if (decl.texture === null) return null;
  const statements = decl.texture.statements.map((item) =>
    item.kind === 'stamp-decl'
      ? resolveStampDecl(item, context, state)
      : item.kind === 'chart'
        ? resolveChart.resolve(state, item)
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
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  decl: AssetSurfaceDecl,
  textureSource: AssetUnloweredTextureSource | null,
): TypedSurfaceContract | null =>
  buildSurfaceContract(context, state, entry, {
    ...decl,
    kind: 'surface-contract',
    charts: (textureSource?.payload.statements ?? [])
      .filter((s) => s.kind === 'chart')
      .map((chart) => ({
        kind: 'chart-abi',
        id: chart.id,
        layout: chart.layout,
        size: null,
        coverage: chart.statements.some((s) => s.kind === 'mask') ? 'binary' : 'opaque',
        span: chart.span,
      })),
  });

const buildSurface = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  contracts: Record<string, TypedSurfaceContract>,
  resolveChart: ChartResolver,
): TypedSurface | null => {
  const decl = entry.declaration as AssetSurfaceDecl;
  const contractEntry =
    decl.contract === null ? entry : context.resolve(state, decl.contract, 'surface-contract');
  if (!contractEntry) return null;
  const textureSource = buildUnloweredTextureSource(context, state, decl, resolveChart);
  const contract =
    decl.contract === null
      ? inferSurfaceContract(context, state, entry, decl, textureSource)
      : contracts[contractEntry.symbol.key];
  if (!contract) return null;
  if (decl.contract === null) contracts[entry.symbol.key] = contract;
  if (decl.material === null || decl.material !== contract.material) {
    context.issue(
      state.path,
      decl.span,
      'asset.material-mismatch',
      'A concrete surface must explicitly use its contract material.',
    );
  }
  validateConcreteSurfaceCharts(
    textureSource,
    contract,
    state.path,
    decl.span,
    withStyleSources(textureSource, context.issue),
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
  readonly path: string;
  readonly environment: AssetExpressionTypeEnvironment;
  readonly issue: HirIssue;
  readonly surfaceChart: (port: string, chart: string) => boolean;
}

const FACE_DIRECTIONS = new Set(['north', 'south', 'east', 'west', 'up', 'down']);
const BONE_CHILDREN = new Set([
  'bone',
  'cube',
  'plane',
  'taper',
  'wedge',
  'cylinder',
  'expression_slot',
  'locator',
]);
const CUBE_CHILDREN = new Set(['face']);
const EMPTY_CHILDREN = new Set<string>();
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
    ctx.issue(
      ctx.path,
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
  if (role !== 'primitive') {
    ctx.issue(
      ctx.path,
      prop.span,
      'asset.invalid-geometry-property',
      'Property "mirror_x" is allowed only on geometric surface primitives.',
    );
    return;
  }
  if (prop.value.kind !== 'name' || !prop.value.value || prop.value.value === stmt.id) {
    ctx.issue(
      ctx.path,
      prop.value.span,
      'asset.invalid-mirror-target',
      'mirror_x must name a distinct sibling geometry node identifier.',
    );
    return;
  }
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
    ctx.issue(
      ctx.path,
      prop.value.span,
      'asset.surface-chart-binding',
      `Expression variant "${prop.name}" requires <surface_port>.<chart>.`,
    );
    return false;
  }
  if (!ctx.surfaceChart(parts[0], parts[1])) {
    ctx.issue(
      ctx.path,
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
    ctx.issue(
      ctx.path,
      prop.span,
      'asset.invalid-geometry-property',
      `Property "${prop.name}" is not allowed on a ${stmt.keyword}.`,
      docsHint('model'),
      choices(prop.name, allowed),
    );
    return false;
  }
  const expression = compileHirExpression(
    prop.value,
    expected,
    ctx.environment,
    ctx.path,
    ctx.issue,
  );
  if (expression !== null)
    typed.push(
      freeze({
        kind: 'typed-geometry-property',
        name: prop.name,
        type: expected,
        expression,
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
    ctx.issue(
      ctx.path,
      surfaces[0]!.span,
      'asset.surface-chart-binding',
      `${statement.keyword} cannot own a surface chart binding.`,
    );
  if (owner && surfaces.length !== 1)
    ctx.issue(
      ctx.path,
      statement.span,
      'asset.surface-chart-binding',
      `${statement.keyword} requires exactly one typed surface chart binding.`,
    );
  for (const surface of surfaces) {
    if (!ctx.surfaceChart(surface.surfacePort, surface.chart)) {
      ctx.issue(
        ctx.path,
        surface.span,
        'asset.surface-chart-binding',
        'Geometry chart binding must name a chart in a required surface contract.',
      );
    }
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
  const [allowed, msg] =
    statement.keyword === 'bone'
      ? [
          BONE_CHILDREN,
          'Bones may contain only bone, cube, plane, taper, wedge, cylinder, expression_slot, or locator children.',
        ]
      : statement.keyword === 'cube'
        ? [CUBE_CHILDREN, 'Cubes may contain only direct face children.']
        : [EMPTY_CHILDREN, 'Plane, locator, and face nodes cannot contain geometry children.'];
  const faceNames = new Set<string>();
  for (const child of children) {
    if (!allowed.has(child.keyword)) {
      ctx.issue(ctx.path, child.span, 'asset.invalid-geometry-scope', msg);
      continue;
    }
    if (statement.keyword === 'cube') {
      if (!FACE_DIRECTIONS.has(child.id))
        ctx.issue(
          ctx.path,
          child.span,
          'asset.invalid-geometry-face',
          'Cube faces must use a canonical face direction.',
        );
      if (faceNames.has(child.id))
        ctx.issue(
          ctx.path,
          child.span,
          'asset.duplicate-geometry-face',
          'Cube face directions must be unique.',
        );
      faceNames.add(child.id);
    }
    typed.push(compileGeomBlock(child, ctx));
  }
};

const validateGeomRequired = (
  statement: AssetGeometryBlock,
  names: ReadonlySet<string>,
  variantCount: number,
  ctx: GeometryCompileContext,
): void => {
  const spec = geometryKinds[statement.keyword];
  if (spec.role === 'slot' && variantCount === 0) {
    ctx.issue(
      ctx.path,
      statement.span,
      'asset.missing-geometry-property',
      'expression_slot requires at least one variant = surface.chart assignment.',
    );
  }
  for (const required of spec.required) {
    if (!names.has(required))
      ctx.issue(
        ctx.path,
        statement.span,
        'asset.missing-geometry-property',
        `A ${statement.keyword} requires an explicit "${required}" property.`,
      );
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
      if (names.has(child.name))
        ctx.issue(
          ctx.path,
          child.span,
          'asset.duplicate-geometry-property',
          `Geometry property "${child.name}" is declared more than once.`,
        );
      names.add(child.name);
      if (compileGeomProperty(statement, child, ctx, typed)) variantCount += 1;
    }
  }
  validateGeomRequired(statement, names, variantCount, ctx);
  compileGeomSurfaces(
    statement,
    geometryKinds[statement.keyword].role === 'primitive',
    surfaces,
    ctx,
    typed,
  );
  compileGeomChildren(statement, children, ctx, typed);
  return freeze({
    kind: 'typed-geometry-block',
    keyword: statement.keyword,
    id: statement.id,
    statements: freeze(typed),
    span: statement.span,
  });
};

const checkBoundBoneProps = (
  stmt: TypedGeometryBlock,
  path: string,
  context: AssemblyContext,
): void => {
  for (const child of stmt.statements) {
    if (child.kind === 'typed-geometry-property' && COMPETING_BONE_PROPS.has(child.name)) {
      context.issue(
        path,
        child.span,
        'asset.bound-bone-transform',
        'A geometry bone bound to a semantic joint cannot author a competing transform property.',
      );
    }
  }
};

const walkGeometryHierarchy = (
  nodes: readonly TypedGeometryStatement[],
  isRoot: boolean,
  bones: Set<string>,
  boundBones: ReadonlySet<string>,
  anchorBone: string | null,
  path: string,
  context: AssemblyContext,
): void => {
  for (const stmt of nodes) {
    context.chargeTree(path, stmt.span, 1);
    if (stmt.kind !== 'typed-geometry-block') continue;
    const semantic = stmt.keyword === 'bone';
    const isBound = semantic && (boundBones.has(stmt.id) || anchorBone === stmt.id);
    if (isRoot && !isBound)
      context.issue(
        path,
        stmt.span,
        'asset.unanchored-geometry',
        'Every geometry root must descend from its placement authority.',
      );
    if (semantic) {
      if (bones.has(stmt.id))
        context.issue(
          path,
          stmt.span,
          'asset.duplicate-geometry-bone',
          'Geometry bone "' + stmt.id + '" is declared more than once.',
        );
      bones.add(stmt.id);
    }
    if (isBound) checkBoundBoneProps(stmt, path, context);
    walkGeometryHierarchy(stmt.statements, false, bones, boundBones, anchorBone, path, context);
  }
};

const buildComponentPorts = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetComponentDecl,
) => {
  const ports: TypedPort[] = [];
  const portsById = new Map<string, TypedPort>();
  for (const port of decl.ports) {
    if (portsById.has(port.id))
      context.issue(
        state.path,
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
    const target = context.resolve(state, port.type, expectedKind);
    if (
      port.domain === 'surface' &&
      target &&
      target.declaration.kind !== 'surface-contract' &&
      !(target.declaration.kind === 'surface' && target.declaration.contract === null)
    ) {
      context.issue(
        state.path,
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
  context: AssemblyContext,
  state: AssemblyState,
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
      context.issue(
        state.path,
        b.span,
        'asset.component-placement',
        'Only a rig-bound component may bind semantic joints.',
      );
      continue;
    }
    const [port, joint, extra] = b.rigJoint.segments;
    if (
      extra !== undefined ||
      port !== requiredRig[0]?.id ||
      joint === undefined ||
      rig.joints[joint] === undefined
    ) {
      context.issue(
        state.path,
        b.span,
        'asset.invalid-joint-binding',
        'A component joint binding must name its required rig port and a declared semantic joint.',
      );
      continue;
    }
    if (boundBones.has(b.geometryBone) || boundJoints.has(joint)) {
      context.issue(
        state.path,
        b.span,
        'asset.duplicate-joint-binding',
        'Geometry bones and semantic joints bind at most once per component.',
      );
    }
    boundBones.add(b.geometryBone);
    boundJoints.add(joint);
    jointBindings.push(freeze({ geometryBone: b.geometryBone, rigJoint: joint, span: b.span }));
  }
  if (rigBound && jointBindings.length === 0) {
    context.issue(
      state.path,
      decl.span,
      'asset.component-placement',
      'A rig-bound component requires at least one semantic joint binding.',
    );
  }
  return { jointBindings: freeze(jointBindings), boundBones };
};

const buildSocketBindings = (
  context: AssemblyContext,
  state: AssemblyState,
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
      context.issue(
        state.path,
        b.span,
        'asset.invalid-socket-binding',
        'A component socket binding must name one declared socket port.',
      );
      continue;
    }
    if (socketEndpoints.has(b.port))
      context.issue(
        state.path,
        b.span,
        'asset.duplicate-socket-binding',
        `Socket port "${b.port}" is bound more than once.`,
      );
    socketEndpoints.add(b.port);
    const frame = buildTypedFrame(
      state.path,
      b.frame,
      null,
      contract.handedness === 'left',
      b.span,
      contract.handedness,
      context.issue,
    );
    if (frame !== null)
      socketBindings.push(
        freeze({ port: b.port, geometryBone: b.geometryBone, frame, span: b.span }),
      );
  }
  for (const port of ports) {
    if (port.domain === 'socket' && !socketEndpoints.has(port.id)) {
      context.issue(
        state.path,
        decl.span,
        'asset.missing-socket-endpoint',
        `Socket port "${port.id}" requires exactly one geometry endpoint.`,
      );
    }
  }
  return freeze(socketBindings);
};

const validateSocketPlacement = (
  context: AssemblyContext,
  state: AssemblyState,
  rigBound: boolean,
  boundBones: ReadonlySet<string>,
  anchorBone: string | null,
  socketBindings: readonly TypedSocketBinding[],
): void => {
  const msg = rigBound
    ? 'Rig-bound socket endpoints must attach to semantic joint-bound geometry bones.'
    : 'Socket-anchored endpoints must share the required socket anchor geometry bone.';
  for (const b of socketBindings) {
    const valid = rigBound ? boundBones.has(b.geometryBone) : b.geometryBone === anchorBone;
    if (!valid) context.issue(state.path, b.span, 'asset.socket-placement-authority', msg);
  }
};

const buildComponentBindings = (
  context: AssemblyContext,
  state: AssemblyState,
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
  if (!rigBound && !socketAnchored) {
    context.issue(
      state.path,
      decl.span,
      'asset.component-placement',
      'A component must be either one-rig-bound or one-required-socket-anchored.',
    );
  }
  const { jointBindings, boundBones } = buildJointBindings(
    context,
    state,
    decl,
    rigBound,
    requiredRig,
    rigs,
  );
  const socketBindings = buildSocketBindings(
    context,
    state,
    decl,
    ports,
    portsById,
    socketContracts,
  );
  const anchorBone = socketAnchored
    ? (socketBindings.find((b) => b.port === requiredSocket[0]?.id)?.geometryBone ?? null)
    : null;
  validateSocketPlacement(context, state, rigBound, boundBones, anchorBone, socketBindings);
  return { jointBindings, socketBindings, boundBones, anchorBone };
};

const buildComponentParameters = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetComponentDecl,
) => {
  const parameters = nullRecord<AssetValueType>();
  const parameterDefaults = nullRecord<AssetValue>();
  for (const p of decl.parameters) {
    if (parameters[p.id] !== undefined)
      context.issue(
        state.path,
        p.span,
        'asset.duplicate-parameter',
        `Component parameter "${p.id}" is declared more than once.`,
      );
    parameters[p.id] = p.type;
    if (p.defaultValue) {
      const evaluated = compileAndEvaluateHirExpression(
        p.defaultValue,
        p.type,
        new Map(),
        new Map(),
        state.path,
        context.issue,
      );
      if (evaluated !== null) parameterDefaults[p.id] = evaluated;
    }
  }
  return { parameters, parameterDefaults };
};

const compileComponentGeometry = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetComponentDecl,
  geomCtx: GeometryCompileContext,
): TypedGeometryPayload => {
  const payloadStmts: TypedGeometryStatement[] = [];
  for (const stmt of decl.geometry.statements) {
    if (stmt.kind === 'geometry-block') payloadStmts.push(compileGeomBlock(stmt, geomCtx));
    else if (stmt.kind === 'geometry-surface-bind')
      context.issue(
        state.path,
        stmt.span,
        'asset.surface-chart-binding',
        'A geometry surface binding must belong to a surface primitive.',
      );
    else
      context.issue(
        state.path,
        stmt.span,
        'asset.invalid-geometry-property',
        'Component geometry cannot contain root-level properties.',
      );
  }
  return freeze({
    kind: 'typed-geometry',
    statements: freeze(payloadStmts),
    span: decl.geometry.span,
  });
};

const buildComponent = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  rigs: Readonly<Record<string, TypedRigContract>>,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
  surfaceContracts: Readonly<Record<string, TypedSurfaceContract>>,
): TypedComponent => {
  const decl = entry.declaration as AssetComponentDecl;
  const { parameters, parameterDefaults } = buildComponentParameters(context, state, decl);
  const { ports, portsById } = buildComponentPorts(context, state, decl);
  const { jointBindings, socketBindings, boundBones, anchorBone } = buildComponentBindings(
    context,
    state,
    decl,
    ports,
    portsById,
    rigs,
    socketContracts,
  );
  const geomCtx: GeometryCompileContext = {
    path: state.path,
    environment: new Map(Object.entries(parameters)),
    issue: context.issue,
    surfaceChart: (portId: string, chart: string): boolean => {
      const port = portsById.get(portId);
      const contract = port?.domain === 'surface' ? surfaceContracts[port.type.key] : undefined;
      return port?.direction === 'requires' && contract?.charts[chart] !== undefined;
    },
  };
  const geometry = compileComponentGeometry(context, state, decl, geomCtx);
  const geometryBones = new Set<string>();
  walkGeometryHierarchy(
    geometry.statements,
    true,
    geometryBones,
    boundBones,
    anchorBone,
    state.path,
    context,
  );
  for (const b of jointBindings) {
    if (!geometryBones.has(b.geometryBone))
      context.issue(
        state.path,
        b.span,
        'asset.missing-geometry-bone',
        `Joint binding names missing geometry bone "${b.geometryBone}".`,
      );
  }
  for (const b of socketBindings) {
    if (!geometryBones.has(b.geometryBone))
      context.issue(
        state.path,
        b.span,
        'asset.missing-geometry-bone',
        `Socket endpoint names missing geometry bone "${b.geometryBone}".`,
      );
  }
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

const exactLess = (left: Fraction, right: Fraction): boolean =>
  left.numerator * right.denominator < right.numerator * left.denominator;

const withinDuration = (start: Fraction, end: Fraction, duration: Fraction): boolean =>
  start.numerator >= 0n && (start === end || !exactLess(end, start)) && !exactLess(duration, end);

const nameValue = (expr: ProgramExpr | undefined): string | null =>
  expr?.kind === 'name' ? expr.value : null;

const propName = (prop: AssetPropertyDecl | undefined): string | null => nameValue(prop?.value);

const axisOr = (prop: AssetPropertyDecl | undefined): 'x' | 'y' | 'z' | undefined => {
  const v = propName(prop);
  return v === 'x' || v === 'y' || v === 'z' ? v : undefined;
};

const checkJointChannel = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  target: string,
  property: AssetMotionChannel,
  span: SourceSpan,
): boolean => {
  const joint = rig.joints[target];
  if (!Object.hasOwn(rig.joints, target) || joint === undefined) {
    context.issue(state.path, span, 'asset.motion-target', `Unknown rig joint "${target}".`);
    return false;
  }
  if (!joint.channels.includes(property)) {
    context.issue(
      state.path,
      span,
      'asset.motion-channel',
      `Rig joint "${target}" does not expose ${property}.`,
    );
  }
  return true;
};

const checkTimeWindow = (
  context: AssemblyContext,
  state: AssemblyState,
  span: SourceSpan,
  label: string,
  start: Fraction,
  end: Fraction,
  duration: Fraction,
): boolean => {
  if (withinDuration(start, end, duration)) return true;
  context.issue(
    state.path,
    span,
    'asset.invalid-motion-key',
    `${label} times must satisfy 0s <= start <= end <= duration.`,
  );
  return false;
};

const checkIkLimb = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  limbId: string,
  span: SourceSpan,
): void => {
  const limb = rig.ikLimbs[limbId];
  if (limb === undefined) {
    context.issue(
      state.path,
      span,
      'asset.invalid-property',
      `Unknown ik_limb "${limbId}" on rig.`,
      undefined,
      choices(limbId, Object.keys(rig.ikLimbs).sort(compareText)),
    );
    return;
  }
  for (const joint of limb.chain) checkJointChannel(context, state, rig, joint, 'rotation', span);
};

type CueScalar = NonNullable<CueEvent['payload']>[string];

const evalCueProp = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
): CueScalar | null => {
  if (expr.kind === 'name') return expr.value;
  const typed = compileAssetExpression(expr, new Map(), undefined, 'ratio');
  const result = typed.ok ? evaluateAssetExpression(typed.value, new Map()) : typed;
  if (!result.ok) {
    for (const { code, message } of result.diagnostics)
      context.issue(state.path, expr.span, code, message);
    return null;
  }
  if (result.value.kind === 'vector') {
    context.issue(
      state.path,
      expr.span,
      'asset.invalid-property',
      'Cue payloads require scalar values.',
    );
    return null;
  }
  if (result.value.kind !== 'number') return result.value.value;
  const converted = toAssetCanonicalNumber(result.value.value, NUMBER_BOUNDARY, expr.span);
  if (converted.ok) return converted.value;
  for (const { code, message } of converted.diagnostics)
    context.issue(state.path, expr.span, code, message);
  return null;
};

const buildCuePayload = (
  context: AssemblyContext,
  state: AssemblyState,
  props: readonly AssetPropertyDecl[],
): CueEvent['payload'] => {
  if (props.length === 0) return undefined;
  const entries: Record<string, CueScalar> = {};
  let valid = true;
  for (const prop of props) {
    const value = evalCueProp(context, state, prop.value);
    if (value === null) valid = false;
    else entries[prop.name] = value;
  }
  return valid ? freeze(entries) : undefined;
};

// ── Layer properties & gait resolution ───────────────────────────────────────────────────────

const readLayerMask = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  prop: AssetPropertyDecl,
): readonly string[] => {
  const entries = prop.value.kind === 'vector' ? prop.value.values : [prop.value];
  const mask: string[] = [];
  for (const entry of entries) {
    const id = nameValue(entry);
    if (id === null || rig.joints[id] === undefined) {
      context.issue(
        state.path,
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
  context: AssemblyContext,
  state: AssemblyState,
  layer: AssetMotionLayerDecl,
  prop: AssetPropertyDecl,
  fallback: AssetMotionLayerDecl['mode'],
): AssetMotionLayerDecl['mode'] => {
  const value = LAYER_MODES.find((m) => m === nameValue(prop.value));
  if (value === undefined) {
    context.issue(
      state.path,
      prop.span,
      'asset.invalid-property',
      'Layer mode must be base, override, or additive.',
    );
    return fallback;
  }
  if (layer.mode !== 'base' && layer.mode !== value) {
    context.issue(
      state.path,
      prop.span,
      'asset.invalid-property',
      `Layer "${layer.id}" header mode ${layer.mode} conflicts with mode = ${value}.`,
    );
    return fallback;
  }
  return value;
};

const readLayerProps = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  layer: AssetMotionLayerDecl,
): Readonly<{
  readonly mode: AssetMotionLayerDecl['mode'];
  readonly mask: readonly string[] | null;
  readonly mirrorMode: 'antiphase' | 'sync' | null;
}> => {
  let mode = layer.mode;
  let mask: readonly string[] | null = null;
  let mirrorMode: 'antiphase' | 'sync' | null = null;
  for (const prop of layer.properties) {
    if (prop.name === 'mode') mode = readLayerMode(context, state, layer, prop, mode);
    else if (prop.name === 'mask') mask = readLayerMask(context, state, rig, prop);
    else if (prop.name === 'mirror') {
      const v = nameValue(prop.value);
      if (v === 'antiphase' || v === 'sync') mirrorMode = v;
      else
        context.issue(
          state.path,
          prop.span,
          'asset.invalid-property',
          'Layer mirror must be antiphase or sync.',
        );
    }
  }
  return { mode, mask, mirrorMode };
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
  context: AssemblyContext,
  state: AssemblyState,
  map: ReadonlyMap<string, AssetPropertyDecl>,
  role: GaitJointRole | GaitFootRole,
  rig: TypedRigContract,
  kind: 'joint' | 'ik_limb',
  span: SourceSpan,
): string | null => {
  const prop = map.get(role);
  const known = kind === 'joint' ? rig.joints : rig.ikLimbs;
  const id = prop === undefined ? gaitBinding(rig, role) : nameValue(prop.value);
  if (id === null) {
    context.issue(
      state.path,
      prop?.span ?? span,
      !prop && kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} must name a rig ${kind} or none.`,
    );
    return null;
  }
  if (id === 'none') return null;
  if (known[id] === undefined) {
    context.issue(
      state.path,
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

const GAIT_SCALARS: ReadonlyArray<readonly [string, string, ScalarCandidates]> = [
  ['stride', 'stride', ['unit', 'ratio']],
  ['lift', 'lift', ['unit', 'ratio']],
  ['bounce', 'bounce', ['unit', 'ratio']],
  ['hip_sway', 'hipSway', ['unit', 'ratio']],
  ['counter_twist', 'counterTwist', ['degree', 'ratio']],
  ['lean', 'lean', ['degree', 'ratio']],
  ['arm_swing', 'armSwing', ['degree', 'ratio']],
];

const GAIT_STRINGS = [
  ['footstep_sound', 'footstepSound', null],
  ['left_foot_anchor', 'leftFootAnchor', 'left'],
  ['right_foot_anchor', 'rightFootAnchor', 'right'],
] as const;

const readGaitText = (
  context: AssemblyContext,
  state: AssemblyState,
  prop: AssetPropertyDecl,
): string | null => {
  if (prop.value.kind === 'string' || (prop.value.kind === 'name' && prop.value.value !== 'none'))
    return prop.value.value;
  context.issue(
    state.path,
    prop.span,
    'asset.invalid-property',
    `Gait ${prop.name} requires a name or string. Only joint and limb roles support none.`,
  );
  return null;
};

const checkGaitAnchor = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  side: 'left' | 'right',
  text: string | undefined,
  span: SourceSpan,
): void => {
  const id = text ?? GAIT_DEFAULT_FOOT_ANCHORS[side];
  if (rig.anchors[id] !== undefined || rig.joints[id] !== undefined) return;
  context.issue(
    state.path,
    span,
    'asset.invalid-property',
    `Gait ${side}_foot_anchor "${id}" is not a rig anchor or joint.`,
  );
};

const readGaitFields = (
  context: AssemblyContext,
  state: AssemblyState,
  map: ReadonlyMap<string, AssetPropertyDecl>,
  rig: TypedRigContract,
  gait: NonNullable<AssetMotionLayerDecl['gait']>,
): Record<string, string | number> => {
  const fields: Record<string, string | number> = {};
  for (const [propKey, outKey, types] of GAIT_SCALARS) {
    const val = evalOptionalScalar(context, state, map.get(propKey), types);
    if (val !== undefined) fields[outKey] = val;
  }
  for (const [propKey, outKey, side] of GAIT_STRINGS) {
    const prop = map.get(propKey);
    const text = prop === undefined ? undefined : readGaitText(context, state, prop);
    if (text === null) continue;
    if (text !== undefined) fields[outKey] = text;
    if (side !== null && (prop || gait.kind !== 'avian_glide')) {
      checkGaitAnchor(context, state, rig, side, text, prop?.span ?? gait.span);
    }
  }
  return fields;
};

const buildGaitSpec = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  gait: NonNullable<AssetMotionLayerDecl['gait']>,
): GaitSpec => {
  const map = new Map(gait.properties.map((p) => [p.name, p]));
  const joints = {} as Record<GaitJointRole, string | null>;
  for (const role of GAIT_JOINT_ROLES) {
    const id = resolveGaitId(context, state, map, role, rig, 'joint', gait.span);
    joints[role] = id;
    if (id === null) continue;
    checkJointChannel(context, state, rig, id, 'rotation', map.get(role)?.span ?? gait.span);
    if (role === 'pelvis')
      checkJointChannel(context, state, rig, id, 'position', map.get(role)?.span ?? gait.span);
  }
  const feet = {} as Record<GaitFootRole, string | null>;
  for (const role of GAIT_FOOT_ROLES) {
    const id = resolveGaitId(context, state, map, role, rig, 'ik_limb', gait.span);
    feet[role] = id;
    if (id !== null) checkIkLimb(context, state, rig, id, map.get(role)?.span ?? gait.span);
  }
  return freeze({
    kind: gait.kind,
    ...readGaitFields(context, state, map, rig, gait),
    joints: freeze(joints),
    feet: freeze(feet),
  } as GaitSpec);
};

// ── Combat ops & cues ────────────────────────────────────────────────────────────────────────

const ZERO_FRAC: Fraction = { numerator: 0n, denominator: 1n };
const DEFAULT_SMEAR_END: Fraction = { numerator: 1n, denominator: 20n };

const combatWindow = (
  context: AssemblyContext,
  state: AssemblyState,
  duration: AssetNumberValue,
  op: AssetCombatOpDecl,
  map: ReadonlyMap<string, AssetPropertyDecl>,
): readonly [number, number] | null => {
  const at = map.get('at');
  const range = op.timeRange;
  if (map.has('range') || (op.kind === 'smear' ? at : range)) {
    context.issue(
      state.path,
      op.span,
      'asset.invalid-motion-key',
      `${op.kind} requires ${op.kind === 'smear' ? 'a time range' : 'a scalar at time'} when timed.`,
    );
    return null;
  }
  const first = range?.[0] ?? at?.value;
  const startTime = first ? evalNumber(context, state, first, 'second')?.value : ZERO_FRAC;
  const endTime = range
    ? evalNumber(context, state, range[1], 'second')?.value
    : op.kind === 'smear'
      ? DEFAULT_SMEAR_END
      : startTime;
  if (!startTime || !endTime) return null;
  if (!withinDuration(startTime, endTime, duration.value)) {
    context.issue(
      state.path,
      op.span,
      'asset.invalid-motion-key',
      `${op.kind} times must be ordered and within the motion duration.`,
    );
    return null;
  }
  const start = fractionToFloat(startTime);
  const end = fractionToFloat(endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    context.issue(state.path, op.span, 'asset.invalid-motion-key', 'Combat times must be finite.');
    return null;
  }
  return [start, end];
};

const buildHitstopOp = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  joint: string | null,
  op: AssetCombatOpDecl,
  at: number,
  map: Map<string, AssetPropertyDecl>,
): HitstopOp => {
  const hitstop: HitstopOp = freeze({
    kind: 'hitstop',
    at,
    hold: evalOptionalScalar(context, state, map.get('hold'), ['second']) ?? 0.06,
    shake: evalOptionalScalar(context, state, map.get('shake'), ['unit']) ?? 0.25,
    ...(joint ? { jointId: joint } : {}),
  });
  if (hitstop.shake !== 0) {
    if (joint !== null) checkJointChannel(context, state, rig, joint, 'position', op.span);
    else if (
      !Object.values(rig.joints).some(
        (j) => (j.role === 'root' || j.role === 'hips') && j.channels.includes('position'),
      )
    ) {
      context.issue(
        state.path,
        op.span,
        'asset.motion-channel',
        'Hitstop shake lands on root/pelvis-role joints, but none exposes position; name a joint with position or set shake = 0u.',
      );
    }
  }
  return hitstop;
};

const buildRecoilOp = (
  context: AssemblyContext,
  state: AssemblyState,
  joint: string,
  at: number,
  map: Map<string, AssetPropertyDecl>,
): RecoilOp => {
  const impProp = map.get('impulse');
  let impulseDeg: readonly [number, number, number] = [-10, 0, 0];
  if (impProp) {
    const vec = compileAndEvaluateHirExpression(
      impProp.value,
      'vec3<degree>',
      new Map(),
      new Map(),
      state.path,
      context.issue,
    );
    if (vec?.kind === 'vector' && vec.values.length === 3) {
      impulseDeg = [
        toFloat(vec.values[0]!),
        toFloat(vec.values[1]!),
        toFloat(vec.values[2]!),
      ] as const;
    }
  }
  return freeze({
    kind: 'recoil',
    jointId: joint,
    at,
    impulseDeg,
    decay: evalOptionalScalar(context, state, map.get('decay'), ['second']) ?? 0.18,
  });
};

const buildSquashOp = (
  rig: TypedRigContract,
  op: AssetCombatOpDecl,
  context: AssemblyContext,
  state: AssemblyState,
  joint: string,
  at: number,
  map: Map<string, AssetPropertyDecl>,
): SquashOp => {
  const dur = evalOptionalScalar(context, state, map.get('duration'), ['second']);
  const pivotHeight = evalOptionalScalar(context, state, map.get('pivot'), ['unit']);
  const axis = axisOr(map.get('axis')) ?? 'y';
  if (axis === 'y' && pivotHeight)
    checkJointChannel(context, state, rig, joint, 'position', op.span);
  return freeze({
    kind: 'squash',
    jointId: joint,
    at,
    ...(dur !== undefined ? { duration: dur } : {}),
    axis,
    amount: evalOptionalScalar(context, state, map.get('amount'), ['ratio']) ?? -0.15,
    ...(pivotHeight !== undefined ? { pivotHeight } : {}),
  });
};

const buildSmearOp = (
  context: AssemblyContext,
  state: AssemblyState,
  joint: string,
  start: number,
  end: number,
  map: Map<string, AssetPropertyDecl>,
): SmearOp => {
  const axis = axisOr(map.get('axis'));
  return freeze({
    kind: 'smear',
    jointId: joint,
    start,
    end,
    stretch: evalOptionalScalar(context, state, map.get('stretch'), ['ratio']) ?? 1.5,
    ...(axis ? { axis } : {}),
  });
};

const buildSingleCombatOp = (
  context: AssemblyContext & { readonly invalid: boolean },
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
  op: AssetCombatOpDecl,
): HitstopOp | RecoilOp | SquashOp | SmearOp | null => {
  const map = new Map(op.properties.map((p) => [p.name, p]));
  const joint = op.target ?? propName(map.get('joint'));
  if (joint !== null && !Object.hasOwn(rig.joints, joint)) {
    context.issue(state.path, op.span, 'asset.motion-target', `Unknown rig joint "${joint}".`);
    return null;
  }
  const window = combatWindow(context, state, duration, op, map);
  if (!window || context.invalid) return null;
  const [start, end] = window;
  if (op.kind === 'hitstop' && (joint !== null || !map.has('joint'))) {
    return buildHitstopOp(context, state, rig, joint, op, start, map);
  }
  if (joint === null) {
    context.issue(state.path, op.span, 'asset.motion-target', `${op.kind} requires a joint name.`);
    return null;
  }
  checkJointChannel(
    context,
    state,
    rig,
    joint,
    op.kind === 'recoil' ? 'rotation' : 'scale',
    op.span,
  );
  if (context.invalid) return null;
  if (op.kind === 'squash') return buildSquashOp(rig, op, context, state, joint, start, map);
  if (op.kind === 'smear') return buildSmearOp(context, state, joint, start, end, map);
  return buildRecoilOp(context, state, joint, start, map);
};

const buildCombatOps = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
  ops: readonly AssetCombatOpDecl[],
): CombatOps => {
  const squashes: SquashOp[] = [];
  const smears: SmearOp[] = [];
  const hitstops: HitstopOp[] = [];
  const recoils: RecoilOp[] = [];
  const local = {
    ...context,
    invalid: false,
    issue(...args: Parameters<AssemblyContext['issue']>) {
      local.invalid = true;
      context.issue(...args);
    },
  };
  for (const op of ops) {
    local.invalid = false;
    const effect = buildSingleCombatOp(local, state, rig, duration, op);
    if (!effect || local.invalid) continue;
    if (effect.kind === 'hitstop') hitstops.push(effect);
    else if (effect.kind === 'recoil') recoils.push(effect);
    else if (effect.kind === 'squash') squashes.push(effect);
    else smears.push(effect);
  }
  return freeze({
    ...(squashes.length ? { squashes: freeze(squashes) } : {}),
    ...(smears.length ? { smears: freeze(smears) } : {}),
    ...(hitstops.length ? { hitstops: freeze(hitstops) } : {}),
    ...(recoils.length ? { recoils: freeze(recoils) } : {}),
  });
};

const buildSingleCue = (
  cue: AssetCueDecl,
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
): CueEvent | null => {
  const start = evalNumber(context, state, cue.time, 'second');
  const end = cue.endTime ? evalNumber(context, state, cue.endTime, 'second') : start;
  const valid =
    start &&
    end &&
    checkTimeWindow(
      context,
      state,
      cue.span,
      `Cue "${cue.name}"`,
      start.value,
      end.value,
      duration.value,
    );
  if (
    cue.anchor !== null &&
    rig.anchors[cue.anchor] === undefined &&
    rig.joints[cue.anchor] === undefined
  ) {
    const candidates = [...Object.keys(rig.anchors), ...Object.keys(rig.joints)].sort(compareText);
    context.issue(
      state.path,
      cue.span,
      'asset.invalid-property',
      `Unknown cue anchor or joint "${cue.anchor}".`,
      undefined,
      choices(cue.anchor, candidates, 'reference', 3),
    );
  }
  const payload = buildCuePayload(context, state, cue.payload);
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
  context: AssemblyContext,
  state: AssemblyState,
  property: AssetMotionChannel,
  expression: ProgramExpr,
): TypedPoseEntry['value'] | null => {
  const expected = CHANNEL_TYPES[property];
  const value = compileAndEvaluateHirExpression(
    expression,
    expected,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  if (value?.kind !== 'vector' || value.type !== expected) return null;
  if (property === 'scale' && value.values.some((c) => c.value.numerator <= 0n)) {
    context.issue(
      state.path,
      expression.span,
      'asset.invalid-motion-scale',
      'Motion scale values require strictly positive ratio components.',
    );
    return null;
  }
  return value as TypedPoseEntry['value'];
};

const lowerCurveSpec = (
  context: AssemblyContext,
  state: AssemblyState,
  curve: AssetCurveDecl,
): CurveSpec => {
  if (curve.name === 'catmullrom') return freeze({ kind: 'smooth' as CurveKind });
  const kind = CURVE_KINDS.find((c) => c === curve.name) ?? 'linear';
  const params: number[] = [];
  for (const arg of curve.args) {
    const val = evalScalar(context, state, arg, 'ratio');
    if (val !== null) params.push(val);
  }
  return params.length > 0 ? freeze({ kind, params: freeze(params) }) : freeze({ kind });
};

const WAVE_PARAMETERS = {
  breath: ['period', 'inhale'],
  flap: ['period', 'down_ratio', 'com_lift'],
  simplex: ['freq', 'amp', 'seed', 'period'],
} as const satisfies Record<WaveKind, readonly string[]>;

type WaveParameter = (typeof WAVE_PARAMETERS)[WaveKind][number];

const bindWaveArgs = (
  context: AssemblyContext,
  state: AssemblyState,
  kind: WaveKind,
  args: AssetWaveBindingDecl['args'],
): ReadonlyMap<WaveParameter, ProgramExpr> | null => {
  const parameters: readonly WaveParameter[] = WAVE_PARAMETERS[kind];
  const bound = new Map<WaveParameter, ProgramExpr>();
  let positional = 0;
  for (const arg of args) {
    const name =
      arg.name === null ? parameters[positional++] : parameters.find((p) => p === arg.name);
    if (name === undefined) {
      context.issue(
        state.path,
        arg.span,
        'asset.invalid-property',
        arg.name === null
          ? `Too many positional arguments for ${kind}. Expected at most ${parameters.length}.`
          : `Unknown ${kind} argument "${arg.name}". Expected one of ${parameters.join(', ')}.`,
      );
    } else if (bound.has(name)) {
      context.issue(
        state.path,
        arg.span,
        'asset.duplicate-property',
        `Duplicate ${kind} argument "${name}".`,
      );
    } else bound.set(name, arg.value);
  }
  return bound.size === args.length ? bound : null;
};

const lowerWaveSpec = (
  context: AssemblyContext,
  state: AssemblyState,
  kind: WaveKind,
  property: AssetWaveBindingDecl['property'],
  args: ReadonlyMap<WaveParameter, ProgramExpr>,
): WaveSpec => {
  const scalar = (name: WaveParameter, type: AssetValueType) => {
    const expr = args.get(name);
    return expr && evalScalar(context, state, expr, type);
  };
  const period = scalar('period', 'second');
  if (kind === 'breath')
    return freeze({ kind, period: period ?? 2.5, inhale: scalar('inhale', 'ratio') ?? 0.42 });
  if (kind === 'flap') {
    const comLiftAmp = scalar('com_lift', 'unit');
    return freeze({
      kind,
      period: period ?? 0.42,
      downRatio: scalar('down_ratio', 'ratio') ?? 0.38,
      ...(comLiftAmp != null ? { comLiftAmp } : {}),
    });
  }
  return freeze({
    kind,
    period: period ?? 1,
    freq: scalar('freq', 'ratio') ?? 1.5,
    amp: scalar('amp', property === 'position' ? 'unit' : 'degree') ?? 1,
    seed: scalar('seed', 'integer') ?? 1,
  });
};

const buildWaves = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  waves: readonly AssetWaveBindingDecl[],
): readonly TypedWaveBinding[] => {
  const result: TypedWaveBinding[] = [];
  for (const decl of waves) {
    if (!checkJointChannel(context, state, rig, decl.target, decl.property, decl.span)) continue;
    const scaleType: AssetValueType =
      decl.property === 'position' ? 'unit' : decl.property === 'rotation' ? 'degree' : 'ratio';
    const scale = decl.scale ? (evalScalar(context, state, decl.scale, scaleType) ?? 1) : 1;
    const args = bindWaveArgs(context, state, decl.waveKind, decl.args);
    if (!args) continue;
    result.push(
      freeze({
        target: decl.target,
        property: decl.property,
        axis: decl.axis,
        spec: lowerWaveSpec(context, state, decl.waveKind, decl.property, args),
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
  context: AssemblyContext,
  state: AssemblyState,
): boolean => {
  const key = `${target}\u0000${property}`;
  if (seen.has(key)) {
    context.issue(
      state.path,
      span,
      'asset.duplicate-motion-track',
      `Channel "${target}.${property}" can be declared only once per motion, layer or pose.`,
    );
    return false;
  }
  seen.add(key);
  return true;
};

const buildTrack = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
  track: AssetMotionDecl['tracks'][number],
): TypedMotionTrack | null => {
  const joint = rig.joints[track.target];
  if (track.target.includes('/') || joint === undefined) {
    context.issue(
      state.path,
      track.span,
      'asset.motion-target',
      'Reusable motions target one semantic joint in their nominal rig.',
    );
    return null;
  }
  if (!joint.channels.includes(track.property)) {
    context.issue(
      state.path,
      track.span,
      'asset.motion-channel',
      `Rig joint "${track.target}" does not expose ${track.property}.`,
    );
  }
  const keys: TypedMotionKey[] = [];
  let previous: AssetNumberValue | null = null;
  for (const key of track.keyframes) {
    const time = evalNumber(context, state, key.time, 'second');
    const typedVector = evaluateChannelValue(context, state, track.property, key.value);
    if (time === null || typedVector === null) continue;
    if (!withinDuration(time.value, time.value, duration.value)) {
      context.issue(
        state.path,
        key.time.span,
        'asset.invalid-motion-key',
        'Motion key time must lie within the declared duration.',
      );
    }
    if (previous !== null && !exactLess(previous.value, time.value)) {
      context.issue(
        state.path,
        key.time.span,
        'asset.invalid-motion-key',
        'Motion key times must be strictly increasing.',
      );
    }
    previous = time;
    keys.push(
      freeze({
        time: time as TypedMotionKey['time'],
        value: typedVector,
        interpolation: key.interpolation,
        curve: lowerCurveSpec(context, state, key.curve),
        span: key.span,
      }),
    );
  }
  if (keys.length === 0)
    context.issue(
      state.path,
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
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
  tracks: AssetMotionDecl['tracks'],
): readonly TypedMotionTrack[] => {
  const seen = new Set<string>();
  const result: TypedMotionTrack[] = [];
  for (const track of tracks) {
    if (!claimChannel(seen, track.target, track.property, track.span, context, state)) continue;
    const typed = buildTrack(context, state, rig, duration, track);
    if (typed !== null) result.push(typed);
  }
  return freeze(result);
};

const buildPoses = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  poses: readonly AssetPoseDecl[],
): readonly TypedPose[] => {
  const result: TypedPose[] = [];
  const seenPoses = new Set<string>();
  for (const pose of poses) {
    if (seenPoses.has(pose.id))
      context.issue(
        state.path,
        pose.span,
        'asset.duplicate-property',
        `Duplicate pose "${pose.id}".`,
      );
    seenPoses.add(pose.id);
    const entries: TypedPoseEntry[] = [];
    const seenChannels = new Set<string>();
    for (const entry of pose.entries) {
      if (!claimChannel(seenChannels, entry.target, entry.property, entry.span, context, state))
        continue;
      if (!checkJointChannel(context, state, rig, entry.target, entry.property, entry.span))
        continue;
      const value = evaluateChannelValue(context, state, entry.property, entry.value);
      if (value !== null)
        entries.push(
          freeze({ target: entry.target, property: entry.property, value, span: entry.span }),
        );
    }
    result.push(freeze({ id: pose.id, entries: freeze(entries), span: pose.span }));
  }
  return freeze(result);
};

const buildPoseKeys = (
  context: AssemblyContext,
  state: AssemblyState,
  poseIds: ReadonlySet<string>,
  duration: AssetNumberValue,
  keys: readonly AssetPoseKeyDecl[],
): readonly TypedPoseKey[] => {
  const result: TypedPoseKey[] = [];
  for (const pk of keys) {
    const t = evalNumber(context, state, pk.time, 'second');
    if (!poseIds.has(pk.poseId))
      context.issue(state.path, pk.span, 'asset.invalid-property', `Unknown pose "${pk.poseId}".`);
    if (t?.kind !== 'number' || t.type !== 'second') continue;
    if (!withinDuration(t.value, t.value, duration.value)) {
      context.issue(
        state.path,
        pk.time.span,
        'asset.invalid-motion-key',
        'Pose key time must lie within duration.',
      );
    }
    result.push(
      freeze({
        time: t as TypedPoseKey['time'],
        poseId: pk.poseId,
        curve: lowerCurveSpec(context, state, pk.curve),
        span: pk.span,
      }),
    );
  }
  return freeze(result);
};

const buildLayers = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  poseIds: ReadonlySet<string>,
  duration: AssetNumberValue,
  layers: readonly AssetMotionLayerDecl[],
): readonly TypedMotionLayer[] =>
  freeze(
    layers.map((layer) => {
      const props = new Map(layer.properties.map((p) => [p.name, p]));
      const { mode, mask, mirrorMode } = readLayerProps(context, state, rig, layer);
      const weight = evalOptionalScalar(context, state, props.get('weight'), ['ratio']) ?? 1;
      if (weight < 0 || weight > 1) {
        context.issue(
          state.path,
          props.get('weight')?.span ?? layer.span,
          'asset.invalid-property',
          'Layer weight must lie in 0..1.',
        );
      }
      return freeze({
        id: layer.id,
        mode,
        weight,
        mask,
        mirrorMode,
        gait: layer.gait ? buildGaitSpec(context, state, rig, layer.gait) : null,
        tracks: collectMotionTracks(context, state, rig, duration, layer.tracks),
        waves: buildWaves(context, state, rig, layer.waves),
        poseKeys: buildPoseKeys(context, state, poseIds, duration, layer.poseKeys),
        span: layer.span,
      });
    }),
  );

const buildMotionIks = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
  iks: readonly AssetMotionIkDecl[],
): readonly TypedMotionIk[] =>
  freeze(
    iks.map((ik) => {
      checkIkLimb(context, state, rig, ik.limb, ik.span);
      const footLocks = ik.footLocks.flatMap(([sExpr, eExpr]) => {
        const s = evalNumber(context, state, sExpr, 'second');
        const e = evalNumber(context, state, eExpr, 'second');
        if (s === null || e === null) return [];
        const span = { ...sExpr.span, end: eExpr.span.end };
        return checkTimeWindow(context, state, span, 'foot_lock', s.value, e.value, duration.value)
          ? [freeze({ start: toFloat(s), end: toFloat(e) })]
          : [];
      });
      return freeze({ limb: ik.limb, footLocks: freeze(footLocks), span: ik.span });
    }),
  );

const checkSecondaryChannels = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  sec: AssetSecondaryDecl,
): void => {
  if (sec.targetKind === 'joint')
    checkJointChannel(context, state, rig, sec.targetId, 'rotation', sec.span);
  else if (!Object.hasOwn(rig.chains, sec.targetId)) {
    context.issue(
      state.path,
      sec.span,
      'asset.invalid-property',
      `Unknown rig chain "${sec.targetId}".`,
    );
  } else {
    for (const joint of rig.chains[sec.targetId]!.joints)
      checkJointChannel(context, state, rig, joint, 'rotation', sec.span);
  }
};

const buildSecondaries = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  secondaries: readonly AssetSecondaryDecl[],
): readonly SecondarySpec[] => {
  const result: SecondarySpec[] = [];
  for (const sec of secondaries) {
    checkSecondaryChannels(context, state, rig, sec);
    const map = new Map(sec.properties.map((p) => [p.name, p]));
    const gravity = evalOptionalScalar(context, state, map.get('gravity'), ['ratio']);
    const drag = evalOptionalScalar(context, state, map.get('drag'), ['ratio']);
    const lagSeconds = evalOptionalScalar(context, state, map.get('lag'), ['second']);
    result.push(
      freeze({
        id: `${sec.targetKind}:${sec.targetId}`,
        targetKind: sec.targetKind,
        targetId: sec.targetId,
        stiffness: evalOptionalScalar(context, state, map.get('stiffness'), ['ratio']) ?? 16,
        damping: evalOptionalScalar(context, state, map.get('damping'), ['ratio']) ?? 0.35,
        ...(gravity !== undefined ? { gravity } : {}),
        ...(drag !== undefined ? { drag } : {}),
        ...(lagSeconds !== undefined ? { lagSeconds } : {}),
      }),
    );
  }
  return freeze(result);
};

// ── Expression schedules & motion header ─────────────────────────────────────────────────────

const compileExprTime = (
  expr: ProgramExpr,
  duration: AssetNumberValue,
  state: AssemblyState,
  context: AssemblyContext,
): AssetNumberValue | null => {
  const sec = evalNumber(context, state, expr, 'second');
  if (sec !== null && !withinDuration(sec.value, sec.value, duration.value)) {
    context.issue(
      state.path,
      expr.span,
      'asset.invalid-motion-key',
      'Expression key time must lie within the declared duration.',
    );
  }
  return sec;
};

const compileExprEntry = (
  entry: NonNullable<AssetMotionDecl['expressions']>[number]['entries'][number],
  duration: AssetNumberValue,
  state: AssemblyState,
  context: AssemblyContext,
): TypedExpressionEntry | null => {
  const startTime = compileExprTime(entry.startTime, duration, state, context);
  const endTime = entry.endTime ? compileExprTime(entry.endTime, duration, state, context) : null;
  if (startTime === null || (entry.endTime !== null && endTime === null)) return null;
  if (endTime !== null && !exactLess(startTime.value, endTime.value)) {
    context.issue(
      state.path,
      entry.span,
      'asset.invalid-motion-key',
      'Expression time range start must precede end.',
    );
    return null;
  }
  let aperture = null;
  if (entry.aperture) {
    const close = compileExprTime(entry.aperture.close, duration, state, context) as
      TypedExpressionEntry['startTime'] | null;
    const reopen = compileExprTime(entry.aperture.reopen, duration, state, context) as
      TypedExpressionEntry['startTime'] | null;
    const stagger = compileExprTime(entry.aperture.stagger, duration, state, context) as
      TypedExpressionEntry['startTime'] | null;
    if (!close || !reopen || !stagger) return null;
    aperture = freeze({ stages: entry.aperture.stages, close, reopen, stagger });
  }
  return freeze({
    aperture,
    startTime: startTime as TypedExpressionEntry['startTime'],
    endTime: endTime as TypedExpressionEntry['endTime'],
    variant: entry.variant,
    span: entry.span,
  });
};

const buildExpressions = (
  context: AssemblyContext,
  state: AssemblyState,
  duration: AssetNumberValue,
  declaration: AssetMotionDecl,
): readonly TypedMotionExpression[] => {
  if (!declaration.expressions) return freeze([]);
  const schedules: TypedMotionExpression[] = [];
  const slots = new Set<string>();
  for (const exp of declaration.expressions) {
    if (slots.has(exp.slot)) {
      context.issue(
        state.path,
        exp.span,
        'asset.duplicate-expression-schedule',
        `A motion may define only one expression schedule for slot "${exp.slot}".`,
      );
      continue;
    }
    slots.add(exp.slot);
    const entries = exp.entries
      .map((entry) => compileExprEntry(entry, duration, state, context))
      .filter((item): item is TypedExpressionEntry => item !== null);
    schedules.push(freeze({ slot: exp.slot, entries: freeze(entries), span: exp.span }));
  }
  return freeze(schedules);
};

const readRequiredMotionProp = (
  context: AssemblyContext,
  state: AssemblyState,
  property: AssetPropertyDecl | undefined,
  type: AssetValueType,
  owner: AssetMotionDecl,
): AssetValue | null => {
  if (property === undefined) {
    context.issue(
      state.path,
      owner.span,
      'asset.missing-motion-property',
      `Motion requires an explicit ${type} property.`,
    );
    return null;
  }
  return compileAndEvaluateHirExpression(
    property.value,
    type,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
};

const validateMotionScalars = (
  context: AssemblyContext,
  state: AssemblyState,
  declaration: AssetMotionDecl,
  duration: AssetNumberValue | null,
  fps: AssetNumberValue | null,
  restRelative: AssetBooleanValue | null,
): void => {
  if (duration === null || duration.value.numerator <= 0n) {
    context.issue(
      state.path,
      declaration.span,
      'asset.invalid-motion-duration',
      'Motion duration must be positive.',
    );
  }
  if (
    fps === null ||
    fps.value.numerator <= 0n ||
    fps.value.denominator !== 1n ||
    fps.value.numerator > BigInt(ASSET_BUDGET.motionFps)
  ) {
    context.issue(
      state.path,
      declaration.span,
      'asset.invalid-motion-fps',
      `Motion fps must be an integer from 1 through ${ASSET_BUDGET.motionFps}.`,
    );
  }
  if (restRelative?.value !== true) {
    context.issue(
      state.path,
      declaration.span,
      'asset.motion-space',
      'Reusable rig motion must explicitly be rest-space relative.',
    );
  }
};

const readMotionLoop = (
  context: AssemblyContext,
  state: AssemblyState,
  declaration: AssetMotionDecl,
  fields: ReadonlyMap<string, AssetPropertyDecl>,
): TypedMotion['loop'] | null => {
  const loopExpr = fields.get('loop')?.value;
  const loopName = loopExpr?.kind === 'name' ? loopExpr.value : null;
  const allowed = modelSchemas.motion.fields.loop.type.values;
  const match = allowed.find((name) => name === loopName);
  if (match) return match;
  context.issue(
    state.path,
    loopExpr?.span ?? declaration.span,
    'asset.invalid-motion-loop',
    `Motion loop must be one of ${allowed.join(', ')}.`,
    docsHint('animation'),
    loopName ? choices(loopName, allowed) : undefined,
  );
  return null;
};

const validateMotionHeader = (
  context: AssemblyContext,
  state: AssemblyState,
  declaration: AssetMotionDecl,
) => {
  const fields = new Map(declaration.properties.map((p) => [p.name, p]));
  const durVal = readRequiredMotionProp(
    context,
    state,
    fields.get('duration'),
    'second',
    declaration,
  );
  const fpsVal = readRequiredMotionProp(context, state, fields.get('fps'), 'integer', declaration);
  const restField = fields.get('rest_relative');
  const restVal =
    restField === undefined
      ? assetBooleanValue(true)
      : readRequiredMotionProp(context, state, restField, 'bool', declaration);
  const duration = durVal?.kind === 'number' && durVal.type === 'second' ? durVal : null;
  const fps = fpsVal?.kind === 'number' && fpsVal.type === 'integer' ? fpsVal : null;
  const restRelative = restVal?.kind === 'boolean' ? restVal : null;
  validateMotionScalars(context, state, declaration, duration, fps, restRelative);
  const purposeExpr = fields.get('purpose')?.value;
  const purpose = modelSchemas.motion.fields.purpose.type.values.find(
    (p) => purposeExpr?.kind === 'name' && p === purposeExpr.value,
  );
  const loop = readMotionLoop(context, state, declaration, fields);
  if (duration === null || fps === null || restRelative === null || loop === null) return null;
  if (!withinFrameBudget(duration.value, fps.value)) {
    context.issue(
      state.path,
      fields.get('duration')?.span ?? declaration.span,
      'asset.motion-frame-limit',
      `Motion duration at its fps must not exceed ${ASSET_BUDGET.motionFrames} frames.`,
    );
    return null;
  }
  return {
    duration,
    fps: fps as AssetIntegerValue,
    loop,
    purpose,
    restRelative: restRelative as AssetBooleanValue,
  };
};

const buildMotion = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  rigs: Readonly<Record<string, TypedRigContract>>,
): TypedMotion | null => {
  const declaration = entry.declaration as AssetMotionDecl;
  const rigEntry = context.resolve(state, declaration.rig, 'rig-contract');
  if (rigEntry === null) return null;
  const rig = rigs[rigEntry.symbol.key];
  if (!rig) {
    context.issue(
      state.path,
      declaration.rig.span,
      'asset.internal-reference',
      'Resolved rig contract is missing from the typed HIR index.',
    );
    return null;
  }
  const header = validateMotionHeader(context, state, declaration);
  if (header === null) return null;
  const poses = buildPoses(context, state, rig, declaration.poses);
  const poseIds = new Set(poses.map((p) => p.id));
  const expressions = buildExpressions(context, state, header.duration, declaration);
  return freeze({
    symbol: entry.symbol,
    rig: rig.symbol,
    duration: header.duration as TypedMotion['duration'],
    fps: header.fps,
    loop: header.loop,
    ...(header.purpose && { purpose: header.purpose }),
    restRelative: header.restRelative,
    tracks: collectMotionTracks(context, state, rig, header.duration, declaration.tracks),
    layers: buildLayers(context, state, rig, poseIds, header.duration, declaration.layers),
    waves: buildWaves(context, state, rig, declaration.waves),
    poses,
    poseKeys: buildPoseKeys(context, state, poseIds, header.duration, declaration.poseKeys),
    iks: buildMotionIks(context, state, rig, header.duration, declaration.iks),
    secondaries: buildSecondaries(context, state, rig, declaration.secondaries),
    combat: buildCombatOps(context, state, rig, header.duration, declaration.combatOps),
    cues: freeze(
      declaration.cues.flatMap(
        (cue) => buildSingleCue(cue, context, state, rig, header.duration) ?? [],
      ),
    ),
    ...(expressions.length > 0 ? { expressions } : {}),
    span: declaration.span,
  });
};

// ── Asset assembly builder ───────────────────────────────────────────────────────────────────

const DEFAULT_CROWD_FPS = 30;
const CROWD_FPS_BOUNDARY = { minimum: 1, maximum: 120, integral: true } as const;

const evalCrowdFps = (
  expr: ProgramExpr | null | undefined,
  path: string,
  issue: HirIssue,
): number => {
  if (expr === null || expr === undefined) return DEFAULT_CROWD_FPS;
  const fpsEval = compileAndEvaluateHirExpression(
    expr,
    'integer',
    new Map(),
    new Map(),
    path,
    issue,
  );
  if (fpsEval?.kind !== 'number') return DEFAULT_CROWD_FPS;
  const converted = toAssetCanonicalNumber(fpsEval.value, CROWD_FPS_BOUNDARY, expr.span);
  if (converted.ok) return converted.value;
  issue(
    path,
    expr.span,
    'asset.invalid-settings',
    'Asset settings crowd_fps must be an integer between 1 and 120.',
  );
  return DEFAULT_CROWD_FPS;
};

const buildAssemblySettings = (
  decl: AssetAssemblyDecl,
  path: string,
  issue: HirIssue,
): TypedAssetAssembly['settings'] => {
  const settings = decl.settings;
  const density = settings?.density
    ? compileAndEvaluateHirExpression(
        settings.density,
        'integer',
        new Map(),
        new Map(),
        path,
        issue,
      )
    : null;
  const validDensity =
    density?.kind === 'number' &&
    density.type === 'integer' &&
    density.value.numerator === 16n &&
    density.value.denominator === 1n;
  if (settings === null || !validDensity || settings.forward === null) {
    issue(
      path,
      decl.span,
      'asset.invalid-settings',
      'Asset assemblies require density = 16 and a horizontal forward direction.',
    );
  }
  const crowdEval = settings?.crowd
    ? compileAndEvaluateHirExpression(settings.crowd, 'bool', new Map(), new Map(), path, issue)
    : null;
  const crowd = crowdEval?.kind === 'boolean' && crowdEval.value;
  const crowdFps = evalCrowdFps(settings?.crowdFps, path, issue);
  return freeze({
    density: validDensity
      ? (density as AssetIntegerValue)
      : (assetNumberValue(assetExactNumber(0n, 1n, 'plain')) as AssetIntegerValue),
    forward: settings?.forward ?? null,
    profile: settings?.profile ?? null,
    ...(crowd ? { crowd: true, crowdFps } : {}),
  });
};

const qualifiedTarget = (expr: ProgramExpr): AssetQualifiedName | null => {
  if (expr.kind === 'name')
    return freeze({
      kind: 'qualified-name',
      segments: freeze(expr.value.split('.')),
      span: expr.span,
    });
  if (expr.kind === 'member' && expr.object.kind === 'name') {
    return freeze({
      kind: 'qualified-name',
      segments: freeze([...expr.object.value.split('.'), expr.member]),
      span: expr.span,
    });
  }
  return null;
};

const buildUseParameters = (
  context: AssemblyContext,
  state: AssemblyState,
  use: AssetAssemblyUse,
  component: TypedComponent,
  paramSets: readonly AssetParamSetDecl[],
) => {
  const parameters = nullRecord<AssetValue>();
  const seenParams = new Set<string>();
  for (const set of paramSets) {
    if (seenParams.has(set.id))
      context.issue(
        state.path,
        set.span,
        'asset.duplicate-parameter-set',
        'Component parameter "' + set.id + '" is set more than once.',
      );
    seenParams.add(set.id);
    const type = component.parameters[set.id];
    if (type === undefined) {
      context.issue(
        state.path,
        set.span,
        'asset.unknown-parameter',
        `Component use sets an undeclared parameter "${set.id}".`,
        undefined,
        choices(set.id, Object.keys(component.parameters)),
      );
      continue;
    }
    const val = compileAndEvaluateHirExpression(
      set.value,
      type,
      new Map(),
      new Map(),
      state.path,
      context.issue,
    );
    if (val !== null) parameters[set.id] = val;
  }
  for (const id of Object.keys(component.parameters)) {
    if (seenParams.has(id)) continue;
    const fallback = component.parameterDefaults?.[id];
    if (fallback !== undefined) parameters[id] = fallback;
    else
      context.issue(
        state.path,
        use.span,
        'asset.missing-parameter',
        'Component parameter "' + id + '" must be set exactly once.',
      );
  }
  return freeze(parameters);
};

const bindUsePort = (
  context: AssemblyContext,
  state: AssemblyState,
  binding: { port: string; target: AssetQualifiedName; span: SourceSpan },
  component: TypedComponent,
  skeleton: TypedSkeleton,
  surfaces: Readonly<Record<string, TypedSurface>>,
  portBindings: Record<string, AssetSymbolId>,
): void => {
  const port = component.ports.find((p) => p.id === binding.port);
  if (!port) {
    context.issue(
      state.path,
      binding.span,
      'asset.unknown-port-binding',
      `Component binding names an undeclared port "${binding.port}".`,
      undefined,
      choices(
        binding.port,
        component.ports.map((p) => p.id),
      ),
    );
    return;
  }
  if (port.domain === 'socket') {
    context.issue(
      state.path,
      binding.span,
      'asset.socket-port-binding',
      'Socket ports are bound only by connect provider -> required statements.',
    );
    return;
  }
  if (port.direction !== 'requires') {
    context.issue(
      state.path,
      binding.span,
      'asset.provided-port-binding',
      'Provided component ports cannot be bound by an assembly use.',
    );
    return;
  }
  const target = context.resolve(
    state,
    binding.target,
    port.domain === 'rig' ? 'rig-contract' : 'surface',
  );
  if (!target) return;
  if (port.domain === 'rig') {
    if (target.symbol.key === skeleton.rig.key && target.symbol.key === port.type.key)
      portBindings[binding.port] = target.symbol;
    else
      context.issue(
        state.path,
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
    context.issue(
      state.path,
      binding.span,
      'asset.port-binding-mismatch',
      'A component surface port must bind a concrete surface implementing its nominal contract.',
    );
};

const buildAssemblyUse = (
  context: AssemblyContext,
  state: AssemblyState,
  use: AssetAssemblyUse,
  component: TypedComponent,
  skeleton: TypedSkeleton,
  surfaces: Readonly<Record<string, TypedSurface>>,
  instances: Map<
    string,
    Readonly<{ readonly use: AssetAssemblyUse; readonly component: TypedComponent }>
  >,
): TypedAssetUse => {
  if (instances.has(use.id))
    context.issue(
      state.path,
      use.span,
      'asset.duplicate-instance',
      'Component instance "' + use.id + '" is declared more than once.',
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
      context.issue(
        state.path,
        entry.value.span,
        'asset.invalid-port-binding',
        'Component port binding "' + entry.id + '" requires a qualified symbol.',
      );
    else portList.push({ port: entry.id, target, span: entry.span });
  }
  const parameters = buildUseParameters(context, state, use, component, paramSets);
  const portBindings = nullRecord<AssetSymbolId>();
  const seenPorts = new Set<string>();
  for (const binding of portList) {
    if (seenPorts.has(binding.port))
      context.issue(
        state.path,
        binding.span,
        'asset.duplicate-port-binding',
        'Component port "' + binding.port + '" is bound more than once.',
      );
    seenPorts.add(binding.port);
    bindUsePort(context, state, binding, component, skeleton, surfaces, portBindings);
  }
  for (const port of component.ports) {
    if (port.direction === 'requires' && port.domain !== 'socket' && !seenPorts.has(port.id)) {
      context.issue(
        state.path,
        use.span,
        'asset.missing-port-binding',
        'Required component port "' + port.id + '" must be bound by the assembly.',
      );
    }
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

const checkConnectionGraphAcyclic = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetAssemblyDecl,
  instances: ReadonlyMap<
    string,
    Readonly<{ readonly use: AssetAssemblyUse; readonly component: TypedComponent }>
  >,
  edges: ReadonlyMap<string, ReadonlySet<string>>,
): void => {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) {
      context.issue(
        state.path,
        decl.span,
        'asset.socket-cycle',
        'Socket provider connections must not form a cycle.',
      );
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const next of edges.get(id) ?? []) visit(next);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of instances.keys()) visit(id);
};

const resolveConnectionSource = (
  from: readonly string[],
  instances: ReadonlyMap<
    string,
    Readonly<{ readonly use: AssetAssemblyUse; readonly component: TypedComponent }>
  >,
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
  context: AssemblyContext,
  state: AssemblyState,
  item: AssetAssemblyDecl['connections'][number],
  instances: ReadonlyMap<
    string,
    Readonly<{ readonly use: AssetAssemblyUse; readonly component: TypedComponent }>
  >,
  rig: TypedRigContract,
  requiredConnected: Set<string>,
  providerUseCount: Map<string, number>,
  edges: Map<string, Set<string>>,
): TypedAssemblyConnection | null => {
  const from = item.from.segments;
  const to = item.to.segments;
  if (from.length !== 2 || to.length !== 2) {
    context.issue(
      state.path,
      item.span,
      'asset.invalid-connection',
      'Connections require provider.port -> required.port endpoints.',
    );
    return null;
  }
  const targetPort = instances.get(to[0]!)?.component.ports.find((p) => p.id === to[1]);
  if (
    targetPort === undefined ||
    targetPort.domain !== 'socket' ||
    targetPort.direction !== 'requires'
  ) {
    context.issue(
      state.path,
      item.span,
      'asset.socket-direction',
      'Connection targets must be declared required socket ports.',
    );
    return null;
  }
  const src = resolveConnectionSource(from, instances, rig);
  if (src.isSkeletonMissing && targetPort.type.socketRole === 'armor') {
    context.issue(
      state.path,
      item.span,
      'armor.unsupported-slot',
      `Armor slot "${from[1]!}" is not declared on rig contract "${rig.symbol.name}".`,
    );
    return null;
  }
  if (src.sourceType === undefined || src.sourceType.key !== targetPort.type.key) {
    context.issue(
      state.path,
      item.span,
      'asset.socket-mismatch',
      'Connected socket contracts must match nominally and have explicit endpoints.',
    );
    return null;
  }
  const key = to.join('.');
  if (requiredConnected.has(key))
    context.issue(
      state.path,
      item.span,
      'asset.socket-cardinality',
      'Every required socket endpoint must connect exactly once.',
    );
  requiredConnected.add(key);
  const providerKey = from.join('.');
  const count = (providerUseCount.get(providerKey) ?? 0) + 1;
  providerUseCount.set(providerKey, count);
  if (src.capacity === 'one' && count > 1)
    context.issue(
      state.path,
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
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetAssemblyDecl,
  instances: ReadonlyMap<
    string,
    Readonly<{ readonly use: AssetAssemblyUse; readonly component: TypedComponent }>
  >,
  rig: TypedRigContract,
): readonly TypedAssemblyConnection[] => {
  const connections: TypedAssemblyConnection[] = [];
  const requiredConnected = new Set<string>();
  const providerUseCount = new Map<string, number>();
  const edges = new Map<string, Set<string>>();
  for (const item of decl.connections) {
    const conn = buildAssemblyConnection(
      context,
      state,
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
        !requiredConnected.has(id + '.' + port.id)
      ) {
        context.issue(
          state.path,
          item.use.span,
          'asset.missing-socket-connection',
          'Every required socket port needs exactly one provider connection.',
        );
      }
    }
  }
  checkConnectionGraphAcyclic(context, state, decl, instances, edges);
  return freeze(connections);
};

const buildAssemblyMotions = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetAssemblyDecl,
  skeleton: TypedSkeleton,
  motions: Readonly<Record<string, TypedMotion>>,
): readonly AssetSymbolId[] => {
  const motionIds: AssetSymbolId[] = [];
  const motionKeys = new Set<string>();
  for (const ref of decl.motions) {
    const motionEntry = context.resolve(state, ref, 'motion');
    const motion = motionEntry === null ? null : motions[motionEntry.symbol.key];
    if (!motion) continue;
    if (motionKeys.has(motion.symbol.key))
      context.issue(
        state.path,
        ref.span,
        'asset.duplicate-motion',
        'An asset cannot select the same motion more than once.',
      );
    motionKeys.add(motion.symbol.key);
    if (motion.rig.key !== skeleton.rig.key)
      context.issue(
        state.path,
        ref.span,
        'asset.nominal-mismatch',
        'Motion rig contract is incompatible with the assembly skeleton.',
      );
    motionIds.push(motion.symbol);
  }
  return freeze(motionIds);
};

const buildAssemblyHitzones = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetAssemblyDecl,
): readonly TypedHitZone[] =>
  (decl.hitzones ?? []).map((hz) => {
    let multiplier = 1;
    if (hz.multiplier !== null) {
      const val = compileAndEvaluateHirExpression(
        hz.multiplier,
        'ratio',
        new Map(),
        new Map(),
        state.path,
        context.issue,
      );
      if (val?.kind === 'number') {
        multiplier = Number(val.value.numerator) / Number(val.value.denominator);
        if (multiplier <= 0)
          context.issue(
            state.path,
            hz.multiplier.span,
            'asset.invalid-hitzone-multiplier',
            `Hitzone "${hz.id}" multiplier must be > 0.`,
          );
      }
    }
    return freeze({
      id: hz.id,
      bone: hz.bone.segments.join('.'),
      shape: hz.shape,
      multiplier,
      tag: hz.tag ?? hz.id,
      span: hz.span,
    });
  });

const buildAssetAssembly = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  skeletons: Readonly<Record<string, TypedSkeleton>>,
  rigs: Readonly<Record<string, TypedRigContract>>,
  surfaces: Readonly<Record<string, TypedSurface>>,
  components: Readonly<Record<string, TypedComponent>>,
  motions: Readonly<Record<string, TypedMotion>>,
): TypedAssetAssembly | null => {
  const decl = entry.declaration as AssetAssemblyDecl;
  const settings = buildAssemblySettings(decl, state.path, context.issue);
  const skeletonEntry =
    decl.skeleton === null ? null : context.resolve(state, decl.skeleton, 'skeleton');
  if (skeletonEntry === null) {
    context.issue(
      state.path,
      decl.span,
      'asset.missing-skeleton',
      'Asset assemblies require a concrete skeleton.',
    );
    return null;
  }
  const skeleton = skeletons[skeletonEntry.symbol.key];
  const rig = skeleton === undefined ? undefined : rigs[skeleton.rig.key];
  if (skeleton === undefined || rig === undefined) return null;
  const motionIds = buildAssemblyMotions(context, state, decl, skeleton, motions);
  const instances = new Map<
    string,
    Readonly<{ readonly use: AssetAssemblyUse; readonly component: TypedComponent }>
  >();
  const typedUses: TypedAssetUse[] = [];
  for (const use of decl.uses) {
    const compEntry = context.resolve(state, use.component, 'component');
    const comp = compEntry === null ? null : components[compEntry.symbol.key];
    if (comp)
      typedUses.push(buildAssemblyUse(context, state, use, comp, skeleton, surfaces, instances));
  }
  const connections = buildAssemblyConnections(context, state, decl, instances, rig);
  const hitzones = buildAssemblyHitzones(context, state, decl);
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

interface BuildState extends AssemblyState {
  readonly direct: ReadonlySet<string>;
  readonly file: WorkspaceCompilationFile;
}

interface BuildSession {
  readonly diagnostics: AssetDiagnostic[];
  readonly direct: Map<AssemblyState, ReadonlySet<string>>;
  states: ReadonlyMap<string, BuildState>;
  declarations: number;
  treeNodes: number;
  treeLimitReported: boolean;
}

const createHirStates = (
  closure: WorkspaceCompilationClosure,
  session: BuildSession,
  issue: HirIssue,
): ReadonlyMap<string, BuildState> => {
  const edgeMaps = new Map<string, Map<string, string>>();
  for (const edge of closure.imports) {
    const aliases = edgeMaps.get(edge.importer.key) ?? new Map<string, string>();
    if (aliases.has(edge.alias)) {
      issue(
        edge.importer.path,
        freeze({ start: edge.source.start, end: edge.source.end }),
        'asset.duplicate-import-alias',
        `Import alias "${edge.alias}" is declared more than once.`,
      );
    }
    aliases.set(edge.alias, edge.target.key);
    edgeMaps.set(edge.importer.key, aliases);
  }
  const states = new Map<string, BuildState>();
  for (const file of closure.files) {
    const symbols = new Map<string, AssemblyEntry>();
    const exports = new Map<string, AssemblyEntry>();
    for (const decl of file.unit.declarations) {
      session.declarations += 1;
      if (session.declarations > ASSET_BUDGET.declarations) {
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
    states.set(
      file.identity.key,
      freeze({
        path: file.identity.path,
        file,
        imports: new Map(edgeMaps.get(file.identity.key) ?? []),
        direct: directNames(file),
        symbols,
        exports,
      }),
    );
  }
  return states;
};

const entriesOfKind = (states: ReadonlyMap<string, BuildState>, kind: AssetSymbolKind) => {
  const entries: { state: BuildState; entry: AssemblyEntry }[] = [];
  for (const state of states.values())
    for (const entry of state.symbols.values())
      if (entry.symbol.kind === kind) entries.push({ state, entry });
  return entries.sort((a, b) => compareText(a.entry.symbol.key, b.entry.symbol.key));
};

const collectDecls = <T extends { readonly symbol: AssetSymbolId }>(
  states: ReadonlyMap<string, BuildState>,
  kind: AssetSymbolKind,
  build: (state: BuildState, entry: AssemblyEntry) => T | null,
): Record<string, T> => {
  const target = nullRecord<T>();
  for (const item of entriesOfKind(states, kind)) {
    const val = build(item.state, item.entry);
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
  const direct = session.direct.get(state)?.has(head);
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
  const socketContracts = collectDecls<TypedSocketContract>(states, 'socket-contract', (s, e) =>
    buildSocketContract(context, s, e),
  );
  const rigs = collectDecls<TypedRigContract>(states, 'rig-contract', (s, e) =>
    buildRigContract(context, s, e, socketContracts),
  );
  const skeletons = collectDecls<TypedSkeleton>(states, 'skeleton', (s, e) =>
    buildSkeleton(context, s, e, rigs),
  );
  const surfaceContracts = collectDecls<TypedSurfaceContract>(states, 'surface-contract', (s, e) =>
    e.declaration.kind === 'surface-contract'
      ? buildSurfaceContract(context, s, e, e.declaration)
      : null,
  );
  const resolveChart = resolveStyles(context, states, entriesOfKind(states, 'style'));
  const surfaces = collectDecls<TypedSurface>(states, 'surface', (s, e) =>
    buildSurface(context, s, e, surfaceContracts, resolveChart),
  );
  const components = collectDecls<TypedComponent>(states, 'component', (s, e) =>
    buildComponent(context, s, e, rigs, socketContracts, surfaceContracts),
  );
  const motions = collectDecls<TypedMotion>(states, 'motion', (s, e) =>
    buildMotion(context, s, e, rigs),
  );
  const assets = collectDecls<TypedAssetAssembly>(states, 'asset', (s, e) =>
    buildAssetAssembly(context, s, e, skeletons, rigs, surfaces, components, motions),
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
    const imports = nullRecord<string>();
    for (const [alias, target] of [...state.imports].sort(([a], [b]) => compareText(a, b)))
      imports[alias] = target;
    const exports = nullRecord<AssetSymbolId>();
    for (const [name, entry] of [...state.exports].sort(([a], [b]) => compareText(a, b)))
      exports[name] = entry.symbol;
    const decls = [...state.symbols.values()]
      .sort((a, b) => compareText(a.symbol.key, b.symbol.key))
      .map((e) => e.symbol);
    modules[state.file.identity.key] = freeze({
      path: state.path,
      id: state.file.identity.unitName,
      imports: freeze(imports),
      exports: freeze(exports),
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
    direct: new Map(),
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
    const elaborated = elaborateAssetDesigns(closure, issue);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    const states = createHirStates(elaborated, session, issue);
    session.states = states;
    for (const state of states.values()) session.direct.set(state, state.direct);
    const rootState = states.get(closure.root.identity.key);
    if (rootState === undefined) throw new TypeError('Sealed closure omitted its root state.');
    validateRootAsset(closure, rootState, issue);
    const declarations = buildAllDeclarations(createAssemblyContext(session, issue), states);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    return freeze({ ok: true as const, hir: assembleTypedHir(closure, states, declarations) });
  } catch (error) {
    if (!(error instanceof AssetBudgetAbort)) throw error;
    return freeze({ ok: false, diagnostics: freeze([...diagnostics].sort(compareDiagnostics)) });
  }
};
