import { compareText, diagnosticDetails, type DiagnosticDetails } from '@ashfox/internal-contracts';
import type {
  CombatOps,
  CueEvent,
  CurveSpec,
  GaitSpec,
  JointLimits,
  LayerBlendMode,
  SecondarySpec,
  WaveSpec,
} from '../../../animation/contract';
import { deepFreeze, freeze } from '../../../immutable';
import type { AssetQualityProfile } from '../../../model/compiled';
import type { HitZoneShape } from '../../../model/hitzone';
import type { JointBinding, SocketRole } from '../../../model/joint';
import type { MotionPurpose } from '../../../model/motion';
import type {
  AssetDeclaration,
  AssetDiagnostic,
  AssetMotionChannel,
  AssetPortDecl,
  AssetPropertyDecl,
  AssetQualifiedName,
  AssetValueType,
} from '../../../project/program/asset/contract';
import type {
  ProgramExpr,
  ProgramProperty,
  ProgramTextureDecl,
} from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  errorDiagnostic,
  sortWorkspaceDiagnostics,
  type SourceRef,
  type WorkspaceDiagnostic,
} from '../../../project/workspace/diagnostic';
import type { WorkspaceEntryCompilation } from '../../../project/workspace/graph/visit';
import type { WorkspaceCompilationFile } from '../../../project/workspace/closure';
import {
  type AssetBooleanValue,
  type AssetExactNumber,
  type AssetExpectedType,
  type AssetExpressionTypeEnvironment,
  type AssetExpressionValueEnvironment,
  type AssetNumberValue,
  type AssetScalarValueType,
  type AssetTypedExpression,
  type AssetValue,
  type AssetValueDiagnostic,
  type AssetVectorValue,
} from './value';
import { compileAssetExpression } from './valueTyping';
import { evaluateAssetExpression } from './valueEval';

import { type AssetExactFrame, type AssetExactUnitVector, identityTypedFrame } from './frame';

// ── Budgets & diagnostics ────────────────────────────────────────────────────────────────────

export const ASSET_BUDGET = Object.freeze({
  files: 128,
  declarations: 4096,
  diagnostics: 256,
  footprintWork: 4_194_304,
  treeNodes: 16384,
  motionFps: 240,
  motionFrames: 300,
  motionJointSamples: 65_536,
});

export const withinFrameBudget = (duration: AssetExactNumber, fps: AssetExactNumber): boolean =>
  duration.unit === 'second' &&
  fps.unit === 'plain' &&
  duration.denominator > 0n &&
  fps.denominator > 0n &&
  duration.numerator * fps.numerator <=
    BigInt(ASSET_BUDGET.motionFrames) * duration.denominator * fps.denominator;

export class AssetBudgetAbort extends Error {
  constructor() {
    super('asset budget exceeded');
    this.name = 'AssetBudgetAbort';
  }
}

export const nullRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

export const compareDiagnostics = (left: AssetDiagnostic, right: AssetDiagnostic): number =>
  compareText(left.path, right.path) ||
  left.span.start.offset - right.span.start.offset ||
  left.span.end.offset - right.span.end.offset ||
  compareText(left.code, right.code) ||
  compareText(left.message, right.message);

export type CompileAssetWorkspaceFailure = Readonly<{
  readonly ok: false;
  readonly diagnostics: readonly WorkspaceDiagnostic[];
}>;

export interface RootLocation {
  readonly packageName: string;
  readonly path: string;
  readonly span: SourceSpan;
}

const sourceRef = (packageName: string, path: string, span: SourceSpan): SourceRef =>
  Object.freeze({
    packageName,
    path,
    start: Object.freeze({ ...span.start }),
    end: Object.freeze({ ...span.end }),
  });

export const failWithDiagnostics = (
  diagnostics: readonly WorkspaceDiagnostic[],
): CompileAssetWorkspaceFailure =>
  deepFreeze({
    ok: false as const,
    diagnostics: sortWorkspaceDiagnostics(diagnostics),
  });

export const mapWorkspaceDiagnostics = (
  diagnostics: readonly AssetDiagnostic[],
  files: readonly Readonly<{
    readonly identity: Readonly<{
      readonly packageName: string;
      readonly path: string;
    }>;
  }>[],
  fallbackPackage: string,
): readonly WorkspaceDiagnostic[] =>
  diagnostics.map((item) =>
    Object.freeze({
      severity: 'error' as const,
      ...diagnosticDetails(item),
      code: item.code,
      message: item.message,
      ...(item.hint !== undefined ? { hint: item.hint } : {}),
      source: sourceRef(
        files.find((file) => file.identity.path === item.path)?.identity.packageName ??
          fallbackPackage,
        item.path,
        item.span,
      ),
    }),
  );

export const rootDiagnostic = (
  location: RootLocation,
  code: string,
  message: string,
): WorkspaceDiagnostic =>
  errorDiagnostic(code, message, sourceRef(location.packageName, location.path, location.span));

export const rootLocationOf = (closure: WorkspaceEntryCompilation['closure']): RootLocation => ({
  packageName: closure.root.identity.packageName,
  path: closure.root.identity.path,
  span: closure.root.unit.span,
});

export const geometryFailureDiagnostic = (location: RootLocation): AssetDiagnostic =>
  Object.freeze({
    severity: 'error',
    path: location.path,
    span: location.span,
    code: 'asset.canonical-geometry',
    message: 'Canonical geometry lowering failed closed.',
  });

// ── Typed HIR & Instantiated IR contracts ────────────────────────────────────────────────────

export type AssetSymbolKind = AssetDeclaration['kind'];

export interface AssetSymbolId {
  readonly socketRole?: SocketRole;
  readonly modulePath: string;
  readonly name: string;
  readonly kind: AssetSymbolKind;
  readonly key: string;
}

type AssetTypedNumberValue<T extends AssetValueType> = AssetNumberValue & {
  readonly type: T;
};
type AssetTypedVectorValue<T extends AssetValueType> = AssetVectorValue & {
  readonly type: T;
};
export type AssetUnitVectorValue = AssetTypedVectorValue<'vec3<unit>'>;
export type AssetDegreeVectorValue = AssetTypedVectorValue<'vec3<degree>'>;
export type AssetRatioVectorValue = AssetTypedVectorValue<'vec3<ratio>'>;
export type AssetIntegerValue = AssetTypedNumberValue<'integer'>;
export type AssetTexelValue = AssetTypedNumberValue<'texel'>;
export type TypedFrame = AssetExactFrame;

interface TypedJoint extends JointBinding {
  readonly id: string;
  readonly parent: string | null;
  readonly frame: TypedFrame;
  readonly channels: readonly AssetMotionChannel[];
  readonly mirror: string | null;
  readonly limits: JointLimits | null;
  readonly span: SourceSpan;
}

export interface TypedRigChain {
  readonly id: string;
  readonly joints: readonly string[];
  readonly span: SourceSpan;
}

export interface TypedRigIkLimb {
  readonly id: string;
  readonly chain: readonly [string, string];
  readonly endEffector: string;
  readonly pole: readonly [number, number, number];
  readonly ground: number | null;
  readonly mirror: string | null;
  readonly span: SourceSpan;
}

export interface TypedRigAnchor {
  readonly role?: 'seat';
  readonly id: string;
  readonly joint: string;
  readonly offset: readonly [number, number, number];
  readonly span: SourceSpan;
}

export interface TypedSocketContract {
  readonly symbol: AssetSymbolId;
  readonly handedness: 'right' | 'left';
  readonly frame: TypedFrame;
  readonly span: SourceSpan;
}

export interface TypedRigSocket {
  readonly contract: AssetSymbolId;
  readonly joint: string;
  readonly capacity: 'one' | 'many';
  readonly frame: TypedFrame;
  readonly span: SourceSpan;
}

export interface TypedRigContract {
  readonly symbol: AssetSymbolId;
  readonly frame: TypedFrame;
  readonly handedness: 'right' | 'left';
  readonly joints: Readonly<Record<string, TypedJoint>>;
  readonly sockets: Readonly<Record<string, TypedRigSocket>>;
  readonly chains: Readonly<Record<string, TypedRigChain>>;
  readonly ikLimbs: Readonly<Record<string, TypedRigIkLimb>>;
  readonly anchors: Readonly<Record<string, TypedRigAnchor>>;
  readonly span: SourceSpan;
}

export interface TypedSkeleton {
  readonly symbol: AssetSymbolId;
  readonly rig: AssetSymbolId;
  readonly binds: Readonly<Record<string, TypedFrame>>;
  readonly span: SourceSpan;
}

export interface TypedChartAbi {
  readonly id: string;
  readonly layout: 'box' | 'flat';
  readonly width: AssetTexelValue | null;
  readonly height: AssetTexelValue | null;
  readonly coverage: 'opaque' | 'binary' | 'optional';
  readonly span: SourceSpan;
}

export interface TypedSurfaceContract {
  readonly symbol: AssetSymbolId;
  readonly charts: Readonly<Record<string, TypedChartAbi>>;
  readonly material: 'opaque' | 'cutout' | 'double';
  readonly span: SourceSpan;
}

export interface AssetUnloweredTextureSource {
  readonly kind: 'unlowered-texture-source';
  readonly stylePath: (span: SourceSpan) => string | undefined;
  readonly payload: ProgramTextureDecl;
  readonly span: SourceSpan;
}

export const withStyleSources = <
  T extends (path: string, span: SourceSpan, ...rest: never[]) => void,
>(
  source: AssetUnloweredTextureSource | null,
  issue: T,
): T =>
  ((path: string, span: SourceSpan, ...rest: never[]) =>
    issue(source?.stylePath(span) ?? path, span, ...rest)) as T;

export interface TypedSurface {
  readonly symbol: AssetSymbolId;
  readonly contract: AssetSymbolId;
  readonly textureSource: AssetUnloweredTextureSource | null;
  readonly material: 'opaque' | 'cutout' | 'double';
  readonly materialProperties?: readonly ProgramProperty[];
  readonly span: SourceSpan;
}

export interface TypedPort {
  readonly direction: AssetPortDecl['direction'];
  readonly domain: AssetPortDecl['domain'];
  readonly id: string;
  readonly type: AssetSymbolId;
  readonly capacity: 'one' | 'many' | null;
  readonly span: SourceSpan;
}

export interface TypedJointBinding {
  readonly geometryBone: string;
  readonly rigJoint: string;
  readonly span: SourceSpan;
}

export interface TypedSocketBinding {
  readonly port: string;
  readonly geometryBone: string;
  readonly frame: TypedFrame;
  readonly span: SourceSpan;
}

export interface TypedGeometryProperty {
  readonly kind: 'typed-geometry-property';
  readonly name: string;
  readonly type: AssetExpectedType;
  readonly expression: AssetTypedExpression;
  readonly span: SourceSpan;
}

export interface TypedGeometrySurfaceBind {
  readonly kind: 'typed-geometry-surface-bind';
  readonly surfacePort: string;
  readonly chart: string;
  readonly span: SourceSpan;
}

export interface TypedGeometryMirrorBind {
  readonly kind: 'typed-geometry-mirror';
  readonly targetId: string;
  readonly span: SourceSpan;
}

interface TypedGeometryOptionBind {
  readonly kind: 'typed-geometry-option';
  readonly name: 'axis' | 'slope' | 'placement';
  readonly value: string;
  readonly span: SourceSpan;
}

interface TypedGeometryExprVariantBind {
  readonly kind: 'typed-geometry-expr-variant';
  readonly variant: string;
  readonly surfacePort: string;
  readonly chart: string;
  readonly span: SourceSpan;
}

export interface TypedGeometryBlock {
  readonly kind: 'typed-geometry-block';
  readonly keyword:
    | 'bone'
    | 'cube'
    | 'plane'
    | 'taper'
    | 'wedge'
    | 'cylinder'
    | 'expression_slot'
    | 'locator'
    | 'face';
  readonly id: string;
  readonly statements: readonly TypedGeometryStatement[];
  readonly span: SourceSpan;
}

export type TypedGeometryStatement =
  | TypedGeometryProperty
  | TypedGeometrySurfaceBind
  | TypedGeometryMirrorBind
  | TypedGeometryOptionBind
  | TypedGeometryExprVariantBind
  | TypedGeometryBlock;

export interface TypedGeometryPayload {
  readonly kind: 'typed-geometry';
  readonly statements: readonly TypedGeometryStatement[];
  readonly span: SourceSpan;
}

export interface TypedComponent {
  readonly symbol: AssetSymbolId;
  readonly parameters: Readonly<Record<string, AssetValueType>>;
  readonly parameterDefaults?: Readonly<Record<string, AssetValue>>;
  readonly ports: readonly TypedPort[];
  readonly jointBindings: readonly TypedJointBinding[];
  readonly socketBindings: readonly TypedSocketBinding[];
  readonly geometry: TypedGeometryPayload;
  readonly span: SourceSpan;
}

export interface TypedAssetUse {
  readonly component: AssetSymbolId;
  readonly id: string;
  readonly parameters: Readonly<Record<string, AssetValue>>;
  readonly portBindings: Readonly<Record<string, AssetSymbolId>>;
  readonly span: SourceSpan;
}

export interface TypedMotionKey {
  readonly time: AssetTypedNumberValue<'second'>;
  readonly value: AssetUnitVectorValue | AssetDegreeVectorValue | AssetRatioVectorValue;
  readonly interpolation: 'linear' | 'step' | 'catmullrom';
  readonly curve: CurveSpec;
  readonly span: SourceSpan;
}

export interface TypedMotionTrack {
  readonly target: string;
  readonly property: AssetMotionChannel;
  readonly keyframes: readonly TypedMotionKey[];
  readonly span: SourceSpan;
}

export interface TypedWaveBinding {
  readonly target: string;
  readonly property: AssetMotionChannel;
  readonly axis: 'x' | 'y' | 'z';
  readonly spec: WaveSpec;
  readonly scale: number;
  readonly span: SourceSpan;
}

export interface TypedPoseEntry {
  readonly target: string;
  readonly property: AssetMotionChannel;
  readonly value: AssetUnitVectorValue | AssetDegreeVectorValue | AssetRatioVectorValue;
  readonly span: SourceSpan;
}

export interface TypedPose {
  readonly id: string;
  readonly entries: readonly TypedPoseEntry[];
  readonly span: SourceSpan;
}

export interface TypedPoseKey {
  readonly time: AssetTypedNumberValue<'second'>;
  readonly poseId: string;
  readonly curve: CurveSpec;
  readonly span: SourceSpan;
}

export interface TypedMotionLayer {
  readonly id: string;
  readonly mode: LayerBlendMode;
  readonly weight: number;
  readonly mask: readonly string[] | null;
  readonly mirrorMode: 'antiphase' | 'sync' | null;
  readonly gait: GaitSpec | null;
  readonly tracks: readonly TypedMotionTrack[];
  readonly waves: readonly TypedWaveBinding[];
  readonly poseKeys: readonly TypedPoseKey[];
  readonly span: SourceSpan;
}

export interface TypedMotionIk {
  readonly limb: string;
  readonly footLocks: readonly {
    readonly start: number;
    readonly end: number;
  }[];
  readonly span: SourceSpan;
}

export interface TypedExpressionEntry {
  readonly aperture: Readonly<{
    stages: readonly string[];
    close: AssetTypedNumberValue<'second'>;
    reopen: AssetTypedNumberValue<'second'>;
    stagger: AssetTypedNumberValue<'second'>;
  }> | null;
  readonly startTime: AssetTypedNumberValue<'second'>;
  readonly endTime: AssetTypedNumberValue<'second'> | null;
  readonly variant: string;
  readonly span: SourceSpan;
}

export interface TypedMotionExpression {
  readonly slot: string;
  readonly entries: readonly TypedExpressionEntry[];
  readonly span: SourceSpan;
}

export interface TypedMotion {
  readonly symbol: AssetSymbolId;
  readonly rig: AssetSymbolId;
  readonly duration: AssetTypedNumberValue<'second'>;
  readonly fps: AssetIntegerValue;
  readonly purpose?: MotionPurpose;
  readonly loop: 'once' | 'loop' | 'hold_on_last_frame';
  readonly restRelative: AssetBooleanValue;
  readonly tracks: readonly TypedMotionTrack[];
  readonly layers: readonly TypedMotionLayer[];
  readonly waves: readonly TypedWaveBinding[];
  readonly poses: readonly TypedPose[];
  readonly poseKeys: readonly TypedPoseKey[];
  readonly iks: readonly TypedMotionIk[];
  readonly secondaries: readonly SecondarySpec[];
  readonly combat: CombatOps;
  readonly cues: readonly CueEvent[];
  readonly expressions?: readonly TypedMotionExpression[];
  readonly span: SourceSpan;
}

export interface TypedAssemblyConnection {
  readonly fromInstance: string;
  readonly fromPort: string;
  readonly toInstance: string;
  readonly toPort: string;
  readonly span: SourceSpan;
}

export interface TypedHitZone {
  readonly id: string;
  readonly bone: string;
  readonly shape: HitZoneShape;
  readonly multiplier: number;
  readonly tag: string;
  readonly span: SourceSpan;
}

export interface TypedAssetAssembly {
  readonly symbol: AssetSymbolId;
  readonly settings: Readonly<{
    readonly density: AssetIntegerValue;
    readonly forward: 'north' | 'south' | 'east' | 'west' | null;
    readonly profile?: AssetQualityProfile | null;
    readonly crowd?: boolean;
    readonly crowdFps?: number;
  }>;
  readonly skeleton: AssetSymbolId;
  readonly motions: readonly AssetSymbolId[];
  readonly uses: readonly TypedAssetUse[];
  readonly connections: readonly TypedAssemblyConnection[];
  readonly hitzones?: readonly TypedHitZone[];
  readonly span: SourceSpan;
}

export interface TypedAssetModule {
  readonly path: string;
  readonly id: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly exports: Readonly<Record<string, AssetSymbolId>>;
  readonly declarations: readonly AssetSymbolId[];
}

export interface TypedAssetHir {
  readonly rootPath: string;
  readonly modules: Readonly<Record<string, TypedAssetModule>>;
  readonly symbols: Readonly<Record<string, AssetSymbolId>>;
  readonly socketContracts: Readonly<Record<string, TypedSocketContract>>;
  readonly rigs: Readonly<Record<string, TypedRigContract>>;
  readonly skeletons: Readonly<Record<string, TypedSkeleton>>;
  readonly surfaceContracts: Readonly<Record<string, TypedSurfaceContract>>;
  readonly surfaces: Readonly<Record<string, TypedSurface>>;
  readonly components: Readonly<Record<string, TypedComponent>>;
  readonly motions: Readonly<Record<string, TypedMotion>>;
  readonly assets: Readonly<Record<string, TypedAssetAssembly>>;
}

export type AssetHirResult =
  | Readonly<{ readonly ok: true; readonly hir: TypedAssetHir }>
  | Readonly<{
      readonly ok: false;
      readonly diagnostics: readonly AssetDiagnostic[];
    }>;

export interface InstantiatedBone extends JointBinding {
  readonly id: string;
  readonly semanticJoint: string;
  readonly parentId: string | null;
  readonly parentRestFrame: AssetExactFrame;
  readonly channels?: readonly AssetMotionChannel[];
  readonly mirror?: string | null;
  readonly limits?: JointLimits | null;
  readonly sourcePath: string;
  readonly span: SourceSpan;
}

export interface InstantiatedGeometryProperty {
  readonly name: string;
  readonly value: AssetValue;
  readonly span: SourceSpan;
}

export interface InstantiatedGeometrySurface {
  readonly port: string;
  readonly chart: string;
  readonly surface: AssetSymbolId;
  readonly span: SourceSpan;
}

export interface InstantiatedExpressionVariant {
  readonly variant: string;
  readonly surface: InstantiatedGeometrySurface;
  readonly span: SourceSpan;
}

export interface InstantiatedGeometryNode {
  readonly kind:
    | 'bone'
    | 'cube'
    | 'plane'
    | 'taper'
    | 'wedge'
    | 'cylinder'
    | 'expression_slot'
    | 'locator'
    | 'face';
  readonly id: string;
  readonly attachmentBoneId: string | null;
  readonly properties: readonly InstantiatedGeometryProperty[];
  readonly surface: InstantiatedGeometrySurface | null;
  readonly children: readonly InstantiatedGeometryNode[];
  readonly uvMirrorX?: boolean;
  readonly axis?: 'x' | 'y' | 'z';
  readonly slope?: 'north' | 'south' | 'east' | 'west';
  readonly placement?: 'front' | 'lateral_pair' | 'corner_wrap';
  readonly expressionVariants?: readonly InstantiatedExpressionVariant[];
  readonly sourcePath: string;
  readonly span: SourceSpan;
}

export interface InstantiatedSocketEndpoint {
  readonly port: string;
  readonly geometryBoneId: string;
  readonly frame: AssetExactFrame;
  readonly contract: AssetSymbolId;
  readonly sourcePath: string;
  readonly span: SourceSpan;
}

export interface InstantiatedComponentInstance {
  readonly id: string;
  readonly component: AssetSymbolId;
  readonly placementAuthority: 'rig' | 'socket';
  readonly placement: AssetExactFrame;
  readonly parameters: Readonly<Record<string, AssetValue>>;
  readonly socketEndpoints: readonly InstantiatedSocketEndpoint[];
  readonly geometry: readonly InstantiatedGeometryNode[];
  readonly sourcePath: string;
  readonly span: SourceSpan;
}

export interface InstantiatedSurfaceBinding {
  readonly surface: AssetSymbolId;
  readonly contract: AssetSymbolId;
  readonly material: 'opaque' | 'cutout' | 'double';
  readonly charts: readonly string[];
  readonly span: SourceSpan;
}

export interface InstantiatedSocketConnection {
  readonly role?: SocketRole;
  readonly id: string;
  readonly fromInstance: string;
  readonly fromPort: string;
  readonly toInstance: string;
  readonly toPort: string;
  readonly targetBoneId: string;
  readonly parentBoneId: string;
  readonly parentPlacement: AssetExactFrame;
  readonly span: SourceSpan;
}

export type AssetBudgetDimension =
  'instances' | 'bones' | 'nodes' | 'faces' | 'motionKeys' | 'diagnostics';

export interface AssetBudgetLedger {
  readonly limits: Readonly<Record<AssetBudgetDimension, number>>;
  readonly used: Readonly<Record<AssetBudgetDimension, number>>;
}

interface InstantiatedRigSocket {
  readonly role?: SocketRole;
  readonly id: string;
  readonly contract: string;
  readonly joint: string;
  readonly origin: readonly [number, number, number];
  readonly xAxis: readonly [number, number, number];
  readonly upAxis: readonly [number, number, number];
  readonly zAxis: readonly [number, number, number];
}

export interface InstantiatedAssetIr {
  readonly asset: AssetSymbolId;
  readonly settings: Readonly<{
    readonly density: AssetNumberValue;
    readonly forward: 'north' | 'south' | 'east' | 'west';
    readonly profile?: AssetQualityProfile | null;
    readonly crowd?: boolean;
    readonly crowdFps?: number;
  }>;
  readonly rig: AssetSymbolId;
  readonly skeleton: AssetSymbolId;
  readonly bones: readonly InstantiatedBone[];
  readonly chains?: Readonly<Record<string, TypedRigChain>>;
  readonly ikLimbs?: Readonly<Record<string, TypedRigIkLimb>>;
  readonly anchors?: Readonly<Record<string, TypedRigAnchor>>;
  readonly rigSockets?: readonly InstantiatedRigSocket[];
  readonly instances: readonly InstantiatedComponentInstance[];
  readonly surfaces: readonly InstantiatedSurfaceBinding[];
  readonly connections: readonly InstantiatedSocketConnection[];
  readonly motions: readonly (TypedMotion & { readonly sourcePath: string })[];
  readonly hitzones?: readonly TypedHitZone[];
  readonly budget: AssetBudgetLedger;
}

export type AssetInstantiationResult =
  | Readonly<{ readonly ok: true; readonly ir: InstantiatedAssetIr }>
  | Readonly<{
      readonly ok: false;
      readonly diagnostics: readonly AssetDiagnostic[];
    }>;

// ── Shared HIR evaluation & assembly context ─────────────────────────────────────────────────

export type HirIssue = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;

export interface AssemblyEntry {
  readonly symbol: AssetSymbolId;
  readonly declaration: AssetDeclaration;
  readonly path: string;
}

export interface AssemblyState {
  readonly path: string;
  readonly imports: ReadonlyMap<string, string>;
  readonly symbols: ReadonlyMap<string, AssemblyEntry>;
  readonly exports: ReadonlyMap<string, AssemblyEntry>;
}

export interface AssemblyContext {
  readonly issue: HirIssue;
  readonly resolve: (
    state: AssemblyState,
    name: AssetQualifiedName,
    expected?: AssetSymbolKind,
  ) => AssemblyEntry | null;
  readonly chargeTree: (path: string, span: SourceSpan, count: number) => void;
}

export const directNames = (file: WorkspaceCompilationFile): Set<string> =>
  new Set(file.unit.imports.filter((i) => i.binding === 'direct').map((i) => i.alias));

const reportValueDiagnostics = (
  path: string,
  diagnostics: readonly AssetValueDiagnostic[],
  issue: HirIssue,
): void => {
  for (const item of diagnostics) issue(path, item.span, item.code, item.message);
};

export const compileHirExpression = (
  expression: ProgramExpr,
  expected: AssetExpectedType,
  environment: AssetExpressionTypeEnvironment,
  path: string,
  issue: HirIssue,
): AssetTypedExpression | null => {
  const result = compileAssetExpression(expression, environment, expected);
  if (!result.ok) {
    reportValueDiagnostics(path, result.diagnostics, issue);
    return null;
  }
  return result.value;
};

export const evaluateHirExpression = (
  expression: AssetTypedExpression,
  environment: AssetExpressionValueEnvironment,
  path: string,
  issue: HirIssue,
): AssetValue | null => {
  const result = evaluateAssetExpression(expression, environment);
  if (!result.ok) {
    reportValueDiagnostics(path, result.diagnostics, issue);
    return null;
  }
  return result.value;
};

export const compileAndEvaluateHirExpression = (
  expression: ProgramExpr,
  expected: AssetValueType,
  types: AssetExpressionTypeEnvironment,
  values: AssetExpressionValueEnvironment,
  path: string,
  issue: HirIssue,
): AssetValue | null => {
  const typed = compileHirExpression(expression, expected, types, path, issue);
  return typed === null ? null : evaluateHirExpression(typed, values, path, issue);
};

export type Fraction = Pick<AssetNumberValue['value'], 'numerator' | 'denominator'>;
const EMPTY_ENV: ReadonlyMap<string, never> = new Map<string, never>();

export const fractionToFloat = (value: Fraction): number =>
  Number(value.numerator) / Number(value.denominator);

export const toFloat = (value: AssetNumberValue): number => fractionToFloat(value.value);

export const evalNumber = (
  context: { readonly issue: HirIssue },
  state: { readonly path: string },
  expr: ProgramExpr,
  expectedType: AssetValueType,
): AssetNumberValue | null => {
  const val = compileAndEvaluateHirExpression(
    expr,
    expectedType,
    EMPTY_ENV,
    EMPTY_ENV,
    state.path,
    context.issue,
  );
  return val?.kind === 'number' ? val : null;
};

export const evalScalar = (
  context: { readonly issue: HirIssue },
  state: { readonly path: string },
  expr: ProgramExpr,
  expectedType: AssetValueType,
): number | null => {
  const value = evalNumber(context, state, expr, expectedType);
  return value ? toFloat(value) : null;
};

export type ScalarCandidates = readonly [AssetScalarValueType, ...AssetScalarValueType[]];

export const evalOptionalScalar = (
  context: { readonly issue: HirIssue },
  state: { readonly path: string },
  prop: AssetPropertyDecl | undefined,
  types: ScalarCandidates,
): number | undefined => {
  if (!prop) return undefined;
  let firstFailure: Parameters<HirIssue> | undefined;
  const local = {
    issue: (...args: Parameters<HirIssue>) => {
      firstFailure ??= args;
    },
  };
  for (const type of types) {
    const value = evalScalar(local, state, prop.value, type);
    if (value !== null) return value;
  }
  if (firstFailure) context.issue(...firstFailure);
  return undefined;
};

export const exactUnitVector = (value: AssetValue): AssetExactUnitVector | null => {
  if (value.kind !== 'vector' || value.type !== 'vec3<unit>' || value.values.length !== 3)
    return null;
  if (value.values.some((entry) => entry.type !== 'unit')) return null;
  return freeze([
    value.values[0]!.value,
    value.values[1]!.value,
    value.values[2]!.value,
  ]) as AssetExactUnitVector;
};

export const exactZeroUnitVector = (): AssetExactUnitVector => identityTypedFrame().origin;
