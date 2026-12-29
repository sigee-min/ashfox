import { compareText, diagnosticDetails, type DiagnosticDetails } from '@ashfox/internal-contracts';
import {
  MOTION_JOINT_SAMPLE_BUDGET,
  type CombatOps,
  type CueEvent,
  type CurveSpec,
  type GaitSpec,
  type JointLimits,
  type LayerBlendMode,
  type SecondarySpec,
  type WaveSpec,
} from '../../../animation/contract';
import { deepFreeze, freeze } from '../../../immutable';
import { cross3, dot3 } from '../../../math/vec3';
import { isSignedAxisVector } from '../../../model';
import type { AssetQualityProfile, RiggedProfile } from '../../../model/compiled';
import type { HitZoneShape } from '../../../model/hitzone';
import type { JointBinding, SocketRole } from '../../../model/joint';
import type { MotionPurpose } from '../../../model/motion';
import type { Transform } from '../../../model/scene';
import { canonicalQuaternionFromEuler } from '../../../model/transform';
import type {
  AssetFacePatch,
  AssetDeclaration,
  AssetDiagnostic,
  AssetMotionChannel,
  AssetPortDecl,
  AssetValueType,
} from '../../../project/program/asset/contract';
import { geometryKinds } from '../../../project/program/asset/geometryKinds';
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
  addExact,
  assetExactNumber,
  safeExactQuotient,
  type AssetBooleanValue,
  type AssetExactNumber,
  type AssetExpectedType,
  type AssetNumberValue,
  type AssetValue,
  type AssetVectorValue,
} from './value';

// ── Budgets, diagnostics & shared graph/exact helpers ────────────────────────────────────────

export const ASSET_BUDGET = Object.freeze({
  files: 128,
  declarations: 4096,
  diagnostics: 256,
  footprintWork: 4_194_304,
  treeNodes: 16384,
  motionFps: 240,
  motionFrames: 300,
  motionKeys: 65_536,
  motionJointSamples: MOTION_JOINT_SAMPLE_BUDGET,
});

export const withinFrameBudget = (duration: AssetExactNumber, fps: AssetExactNumber): boolean =>
  duration.unit === 'second' &&
  fps.unit === 'plain' &&
  duration.denominator > 0n &&
  fps.denominator > 0n &&
  duration.numerator * fps.numerator <=
    BigInt(ASSET_BUDGET.motionFrames) * duration.denominator * fps.denominator;

export type AssetIssue = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;

export const abortResult = (
  diagnostics: readonly AssetDiagnostic[],
): Readonly<{ ok: false; diagnostics: readonly AssetDiagnostic[] }> =>
  freeze({
    ok: false as const,
    diagnostics: freeze([...diagnostics].sort(compareDiagnostics)),
  });

export class AssetBudgetAbort extends Error {
  constructor() {
    super('asset budget exceeded');
    this.name = 'AssetBudgetAbort';
  }
}

export const nullRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

export const compareDiagnostics = (l: AssetDiagnostic, r: AssetDiagnostic): number =>
  compareText(l.path, r.path) ||
  l.span.start.offset - r.span.start.offset ||
  l.span.end.offset - r.span.end.offset ||
  compareText(l.code, r.code) ||
  compareText(l.message, r.message);

export type CompileAssetWorkspaceFailure = Readonly<{
  ok: false;
  diagnostics: readonly WorkspaceDiagnostic[];
}>;
export type RootLocation = Readonly<{
  packageName: string;
  path: string;
  span: SourceSpan;
}>;

const sourceRef = (packageName: string, path: string, span: SourceSpan): SourceRef =>
  freeze({
    packageName,
    path,
    start: freeze({ ...span.start }),
    end: freeze({ ...span.end }),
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
    identity: Readonly<{ packageName: string; path: string }>;
  }>[],
  fallbackPackage: string,
): readonly WorkspaceDiagnostic[] =>
  diagnostics.map((item) =>
    freeze({
      severity: 'error' as const,
      ...diagnosticDetails(item),
      code: item.code,
      message: item.message,
      ...(item.hint !== undefined ? { hint: item.hint } : {}),
      source: sourceRef(
        files.find((f) => f.identity.path === item.path)?.identity.packageName ?? fallbackPackage,
        item.path,
        item.span,
      ),
    }),
  );

export const rootDiagnostic = (loc: RootLocation, code: string, msg: string): WorkspaceDiagnostic =>
  errorDiagnostic(code, msg, sourceRef(loc.packageName, loc.path, loc.span));

export const rootLocationOf = (closure: WorkspaceEntryCompilation['closure']): RootLocation => ({
  packageName: closure.root.identity.packageName,
  path: closure.root.identity.path,
  span: closure.root.unit.span,
});

export const geometryFailureDiagnostic = (loc: RootLocation): AssetDiagnostic =>
  freeze({
    severity: 'error',
    path: loc.path,
    span: loc.span,
    code: 'asset.canonical-geometry',
    message: 'Canonical geometry lowering failed closed.',
  });

export const checkGraphAcyclic = (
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

export const resolveChain = <T>(
  start: string,
  cache: Map<string, T | null>,
  parentOf: (id: string) => string | null | undefined,
  rootValue: () => T,
  step: (id: string, parent: T) => T | null,
): T | null => {
  let cur = start;
  let value = cache.get(cur);
  if (value !== undefined) return value;
  const path: string[] = [];
  while (value === undefined) {
    cache.set(cur, null);
    path.push(cur);
    const parent = parentOf(cur);
    if (parent === undefined) return null;
    if (parent === null) {
      value = rootValue();
      break;
    }
    cur = parent;
    value = cache.get(cur);
  }
  while (path.length && value !== null) {
    const next = path.pop()!;
    value = step(next, value);
    cache.set(next, value);
  }
  return value;
};

export type Fraction = Pick<AssetNumberValue['value'], 'numerator' | 'denominator'>;
export const fractionToFloat = (v: Fraction): number => Number(v.numerator) / Number(v.denominator);
export const toFloat = (v: AssetNumberValue): number => fractionToFloat(v.value);
export const exactLess = (l: Fraction, r: Fraction): boolean =>
  l.numerator * r.denominator < r.numerator * l.denominator;
export const exactCompare = (l: AssetExactNumber, r: AssetExactNumber): -1 | 0 | 1 | null => {
  if (l.unit !== r.unit || l.denominator <= 0n || r.denominator <= 0n) return null;
  const d = l.numerator * r.denominator - r.numerator * l.denominator;
  return d < 0n ? -1 : d > 0n ? 1 : 0;
};

// ── Exact signed affine frames ───────────────────────────────────────────────────────────────

export type AssetSignedCoordinate = -1 | 0 | 1;
export type AssetSignedAxis = readonly [
  AssetSignedCoordinate,
  AssetSignedCoordinate,
  AssetSignedCoordinate,
];
export type AssetExactUnitVector = readonly [AssetExactNumber, AssetExactNumber, AssetExactNumber];

export interface AssetExactFrame {
  readonly origin: AssetExactUnitVector;
  readonly xAxis: AssetSignedAxis;
  readonly yAxis: AssetSignedAxis;
  readonly zAxis: AssetSignedAxis;
  readonly determinant: -1 | 1;
}

const scaleUnit = (v: AssetExactNumber, factor: AssetSignedCoordinate): AssetExactNumber =>
  assetExactNumber(v.numerator * BigInt(factor), v.denominator, 'unit');

const dotExactAxis = (
  a: AssetSignedCoordinate,
  b: AssetSignedCoordinate,
  c: AssetSignedCoordinate,
  v: AssetExactUnitVector,
): AssetExactNumber =>
  addExact(addExact(scaleUnit(v[0], a), scaleUnit(v[1], b)), scaleUnit(v[2], c));

const transformFrameAxis = (f: AssetExactFrame, axis: AssetSignedAxis): AssetSignedAxis | null => {
  const r = ([0, 1, 2] as const).map((i) => {
    const v = f.xAxis[i] * axis[0] + f.yAxis[i] * axis[1] + f.zAxis[i] * axis[2];
    return v === -1 || v === 0 || v === 1 ? v : null;
  });
  return r[0] === null || r[1] === null || r[2] === null ? null : freeze([r[0], r[1], r[2]]);
};

export const createExactFrame = (
  origin: AssetExactUnitVector,
  xAxis: AssetSignedAxis,
  yAxis: AssetSignedAxis,
  zAxis: AssetSignedAxis,
  expectedDet?: -1 | 1,
): AssetExactFrame | null => {
  if (
    !isSignedAxisVector(xAxis) ||
    !isSignedAxisVector(yAxis) ||
    !isSignedAxisVector(zAxis) ||
    dot3(xAxis, yAxis) !== 0 ||
    dot3(xAxis, zAxis) !== 0 ||
    dot3(yAxis, zAxis) !== 0
  )
    return null;
  const c = cross3(xAxis, yAxis);
  const det: -1 | 1 | null =
    c[0] === zAxis[0] && c[1] === zAxis[1] && c[2] === zAxis[2]
      ? 1
      : c[0] === -zAxis[0] && c[1] === -zAxis[1] && c[2] === -zAxis[2]
        ? -1
        : null;
  if (det === null || (expectedDet !== undefined && det !== expectedDet)) return null;
  return freeze({
    origin: freeze([...origin]) as AssetExactUnitVector,
    xAxis,
    yAxis,
    zAxis,
    determinant: det,
  });
};

const ZERO_UNIT = assetExactNumber(0n, 1n, 'unit');
const IDENTITY_FRAME: AssetExactFrame = freeze({
  origin: freeze([ZERO_UNIT, ZERO_UNIT, ZERO_UNIT]),
  xAxis: freeze([1, 0, 0]),
  yAxis: freeze([0, 1, 0]),
  zAxis: freeze([0, 0, 1]),
  determinant: 1,
});
export const identityTypedFrame = (): AssetExactFrame => IDENTITY_FRAME;

export const composeAssetFrames = (
  parent: AssetExactFrame,
  local: AssetExactFrame,
): AssetExactFrame | null => {
  try {
    const [xAxis, yAxis, zAxis] = [
      transformFrameAxis(parent, local.xAxis),
      transformFrameAxis(parent, local.yAxis),
      transformFrameAxis(parent, local.zAxis),
    ];
    if (!xAxis || !yAxis || !zAxis) return null;
    const coord = (i: 0 | 1 | 2) =>
      addExact(
        parent.origin[i],
        dotExactAxis(parent.xAxis[i], parent.yAxis[i], parent.zAxis[i], local.origin),
      );
    return createExactFrame(freeze([coord(0), coord(1), coord(2)]), xAxis, yAxis, zAxis);
  } catch {
    return null;
  }
};

export const invertAssetFrame = (f: AssetExactFrame): AssetExactFrame | null => {
  try {
    const row = (i: 0 | 1 | 2): AssetSignedAxis => freeze([f.xAxis[i], f.yAxis[i], f.zAxis[i]]);
    const negDot = (a: AssetSignedAxis) => scaleUnit(dotExactAxis(a[0], a[1], a[2], f.origin), -1);
    return createExactFrame(
      freeze([negDot(f.xAxis), negDot(f.yAxis), negDot(f.zAxis)]),
      row(0),
      row(1),
      row(2),
    );
  } catch {
    return null;
  }
};

type Matrix3 = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];

const degreesRounded = (radians: number): number => {
  const deg = (radians * 180) / Math.PI;
  const near = Math.round(deg);
  return Math.abs(deg - near) <= 1e-9 ? (near === 0 ? 0 : near) : Math.abs(deg) <= 1e-9 ? 0 : deg;
};

export const lowerAssetFrameToBoneTransform = (
  frame: AssetExactFrame,
): Readonly<Transform> | null => {
  try {
    const [x, y, z] = [
      safeExactQuotient(frame.origin[0]),
      safeExactQuotient(frame.origin[1]),
      safeExactQuotient(frame.origin[2]),
    ];
    if (x === null || y === null || z === null) return null;
    const s0 = frame.determinant === -1 ? -1 : 1;
    const m: Matrix3 = [
      [frame.xAxis[0] * s0, frame.yAxis[0], frame.zAxis[0]],
      [frame.xAxis[1] * s0, frame.yAxis[1], frame.zAxis[1]],
      [frame.xAxis[2] * s0, frame.yAxis[2], frame.zAxis[2]],
    ];
    const sinY = Math.max(-1, Math.min(1, m[0][2]));
    const ry = Math.asin(sinY);
    const rx =
      Math.abs(Math.cos(ry)) > 1e-7
        ? Math.atan2(-m[1][2], m[2][2])
        : Math.atan2(sinY >= 0 ? m[1][0] : -m[1][0], m[1][1]);
    const rz = Math.abs(Math.cos(ry)) > 1e-7 ? Math.atan2(-m[0][1], m[0][0]) : 0;
    const rotation = freeze([degreesRounded(rx), degreesRounded(ry), degreesRounded(rz)] as const);
    const [qx, qy, qz, qw] = canonicalQuaternionFromEuler(rotation);
    const actual: Matrix3 = [
      [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
      [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
      [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
    ];
    if (!actual.every((row, r) => row.every((v, c) => Math.abs(v - m[r]![c]!) <= 1e-7)))
      return null;
    return freeze({
      position: freeze([0, 0, 0] as const),
      rotation,
      scale: freeze([s0, 1, 1] as const),
      pivot: freeze([x, y, z] as const),
    });
  } catch {
    return null;
  }
};

// ── Typed HIR & Instantiated IR contracts ────────────────────────────────────────────────────

export type AssetSymbolKind = AssetDeclaration['kind'];
export type AssetSymbolId = Readonly<{
  socketRole?: SocketRole;
  modulePath: string;
  name: string;
  kind: AssetSymbolKind;
  key: string;
}>;
type TypedNum<T extends AssetValueType> = AssetNumberValue & {
  readonly type: T;
};
type TypedVec<T extends AssetValueType> = AssetVectorValue & {
  readonly type: T;
};
export type AssetIntegerValue = TypedNum<'integer'>;
export type AssetTexelValue = TypedNum<'texel'>;
export type TypedFrame = AssetExactFrame;
type MotionVec = TypedVec<'vec3<unit>'> | TypedVec<'vec3<degree>'> | TypedVec<'vec3<ratio>'>;

type TypedRigChain = Readonly<{
  id: string;
  minimum?: number;
  joints: readonly string[];
  span: SourceSpan;
}>;
export type TypedRigIkLimb = Readonly<{
  id: string;
  chain: readonly [string, string];
  endEffector: string;
  pole: readonly [number, number, number];
  ground: number | null;
  mirror: string | null;
  span: SourceSpan;
}>;
type TypedRigAnchor = Readonly<{
  role?: 'seat';
  id: string;
  joint: string;
  offset: readonly [number, number, number];
  span: SourceSpan;
}>;
export type TypedSocketContract = Readonly<{
  symbol: AssetSymbolId;
  handedness: 'right' | 'left';
  frame: TypedFrame;
  span: SourceSpan;
}>;
type TypedRigSocket = Readonly<{
  chain?: string;
  assist?: string;
  contract: AssetSymbolId;
  joint: string;
  capacity: 'one' | 'many';
  frame: TypedFrame;
  span: SourceSpan;
}>;
export type TypedRigContract = Readonly<{
  hitzones: readonly TypedHitZone[];
  profiles: Readonly<Record<string, GaitSpec['profile']>>;
  referenceLengths?: Readonly<Record<string, number>>;
  masks: NonNullable<JointBinding['masks']>;
  symbol: AssetSymbolId;
  frame: TypedFrame;
  handedness: 'right' | 'left';
  joints: Readonly<
    Record<
      string,
      JointBinding &
        Readonly<{
          id: string;
          optional?: boolean;
          parent: string | null;
          frame: TypedFrame;
          channels: readonly AssetMotionChannel[];
          mirror: string | null;
          limits: JointLimits | null;
          span: SourceSpan;
        }>
    >
  >;
  sockets: Readonly<Record<string, TypedRigSocket>>;
  chains: Readonly<Record<string, TypedRigChain>>;
  ikLimbs: Readonly<Record<string, TypedRigIkLimb>>;
  anchors: Readonly<Record<string, TypedRigAnchor>>;
  span: SourceSpan;
}>;
export type TypedSkeleton = Readonly<{
  reference?: AssetSymbolId;
  symbol: AssetSymbolId;
  rig: TypedRigContract;
  binds: Readonly<Record<string, TypedFrame>>;
  span: SourceSpan;
}>;
type TypedChartAbi = Readonly<{
  id: string;
  layout: 'box' | 'flat';
  width: AssetTexelValue | null;
  height: AssetTexelValue | null;
  coverage: 'opaque' | 'binary' | 'optional';
  span: SourceSpan;
}>;
export type TypedSurfaceContract = Readonly<{
  symbol: AssetSymbolId;
  charts: Readonly<Record<string, TypedChartAbi>>;
  material: 'opaque' | 'cutout' | 'double';
  span: SourceSpan;
}>;
export type AssetUnloweredTextureSource = Readonly<{
  kind: 'unlowered-texture-source';
  stylePath: (span: SourceSpan) => string | undefined;
  payload: ProgramTextureDecl;
  span: SourceSpan;
}>;
export const withStyleSources = <
  T extends (path: string, span: SourceSpan, ...rest: never[]) => void,
>(
  source: AssetUnloweredTextureSource | null,
  issue: T,
): T =>
  ((path: string, span: SourceSpan, ...rest: never[]) =>
    issue(source?.stylePath(span) ?? path, span, ...rest)) as T;

export type TypedSurface = Readonly<{
  symbol: AssetSymbolId;
  contract: AssetSymbolId;
  textureSource: AssetUnloweredTextureSource | null;
  material: 'opaque' | 'cutout' | 'double';
  materialProperties?: readonly ProgramProperty[];
  span: SourceSpan;
}>;
export type TypedPort = Readonly<{
  direction: AssetPortDecl['direction'];
  domain: AssetPortDecl['domain'];
  id: string;
  type: AssetSymbolId;
  capacity: 'one' | 'many' | null;
  span: SourceSpan;
}>;
export type TypedJointBinding = Readonly<{
  geometryBone: string;
  rigJoint: string;
  span: SourceSpan;
}>;
export type TypedSocketBinding = Readonly<{
  port: string;
  geometryBone: string;
  frame: TypedFrame;
  span: SourceSpan;
}>;
type GeometryNodeKind = keyof typeof geometryKinds;
const BOX_GEOMETRY_KINDS = new Set<GeometryNodeKind>(
  (Object.keys(geometryKinds) as GeometryNodeKind[]).filter(
    (k) => geometryKinds[k].fields.size === 'vec3<unit>',
  ),
);
export const isBoxGeometryKind = (kind: GeometryNodeKind): boolean => BOX_GEOMETRY_KINDS.has(kind);
export const isSurfaceGeometryKind = (kind: GeometryNodeKind): boolean =>
  geometryKinds[kind].role === 'primitive';
export const geometryProp = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
): AssetValue | undefined => props.find((p) => p.name === name)?.value;
export const positiveIntegral = (entries: readonly AssetExactNumber[]): boolean =>
  entries.every((e) => e.denominator === 1n && e.numerator > 0n && e.unit !== 'plain');
export const geometrySizeMessage = (kind: string): string =>
  `${kind.charAt(0).toUpperCase()}${kind.slice(1)} size must contain positive integral unit components.`;
export const readCylinderDimensions = (
  readDim: (name: 'radius' | 'height' | 'radius_top', min: number) => number | null,
  hasTop: boolean,
  onNonPositive: () => null,
): readonly [number, number, number] | null => {
  const radius = readDim('radius', 0);
  const height = readDim('height', 1e-4);
  if (radius === null || height === null) return null;
  const radiusTop = hasTop ? readDim('radius_top', 0) : radius;
  if (radiusTop === null) return null;
  return radius <= 0 && radiusTop <= 0 ? onNonPositive() : [radius, radiusTop, height];
};
export type TypedGeometryBlock = Readonly<{
  collision?: import('../../../model/identity').CollisionBoxes;
  patches?: readonly AssetFacePatch[];
  kind: 'typed-geometry-block';
  keyword: GeometryNodeKind;
  id: string;
  statements: readonly TypedGeometryStatement[];
  span: SourceSpan;
}>;
export type TypedGeometryStatement =
  | Readonly<{
      kind: 'typed-geometry-property';
      name: string;
      type: AssetExpectedType;
      expression: ProgramExpr;
      span: SourceSpan;
    }>
  | Readonly<{
      kind: 'typed-geometry-surface-bind';
      surfacePort: string;
      chart: string;
      span: SourceSpan;
    }>
  | Readonly<{
      kind: 'typed-geometry-mirror';
      targetId: string;
      span: SourceSpan;
    }>
  | Readonly<{
      kind: 'typed-geometry-option';
      name: 'axis' | 'slope';
      value: string;
      span: SourceSpan;
    }>
  | TypedGeometryBlock;
export type TypedGeometryPayload = Readonly<{
  kind: 'typed-geometry';
  statements: readonly TypedGeometryStatement[];
  span: SourceSpan;
}>;
export type TypedComponent = Readonly<{
  symbol: AssetSymbolId;
  parameters: Readonly<Record<string, AssetValueType>>;
  parameterDefaults?: Readonly<Record<string, AssetValue>>;
  ports: readonly TypedPort[];
  jointBindings: readonly TypedJointBinding[];
  socketBindings: readonly TypedSocketBinding[];
  geometry: TypedGeometryPayload;
  span: SourceSpan;
}>;
export type TypedAssetUse = Readonly<{
  component: AssetSymbolId;
  id: string;
  parameters: Readonly<Record<string, AssetValue>>;
  portBindings: Readonly<Record<string, AssetSymbolId>>;
  span: SourceSpan;
}>;
export type TypedMotionKey = Readonly<{
  time: TypedNum<'second'>;
  value: MotionVec;
  interpolation: 'linear' | 'step' | 'catmullrom';
  curve: CurveSpec;
  span: SourceSpan;
}>;
export type TypedMotionTrack = Readonly<{
  target: string;
  property: AssetMotionChannel;
  keyframes: readonly TypedMotionKey[];
  span: SourceSpan;
}>;
export type TypedWaveBinding = Readonly<{
  target: string;
  property: AssetMotionChannel;
  axis: 'x' | 'y' | 'z';
  spec: WaveSpec;
  scale: number;
  span: SourceSpan;
}>;
export type TypedPoseEntry = Readonly<{
  target: string;
  property: AssetMotionChannel;
  value: MotionVec;
  span: SourceSpan;
}>;
export type TypedPose = Readonly<{
  id: string;
  entries: readonly TypedPoseEntry[];
  span: SourceSpan;
}>;
export type TypedPoseKey = Readonly<{
  time: TypedNum<'second'>;
  poseId: string;
  curve: CurveSpec;
  span: SourceSpan;
}>;
export type TypedMotionLayer = Readonly<{
  id: string;
  mode: LayerBlendMode;
  weight: number;
  mask: readonly string[] | null;
  mirrorMode: 'antiphase' | 'sync' | null;
  gait: GaitSpec | null;
  tracks: readonly TypedMotionTrack[];
  waves: readonly TypedWaveBinding[];
  poseKeys: readonly TypedPoseKey[];
  span: SourceSpan;
}>;
export type TypedMotionIk = Readonly<{
  limb: string;
  footLocks: readonly { readonly start: number; readonly end: number }[];
  span: SourceSpan;
}>;
export type TypedExpressionEntry = Readonly<{
  aperture: Readonly<{
    stages: readonly string[];
    close: TypedNum<'second'>;
    reopen: TypedNum<'second'>;
    stagger: TypedNum<'second'>;
  }> | null;
  startTime: TypedNum<'second'>;
  endTime: TypedNum<'second'> | null;
  variant: string;
  span: SourceSpan;
}>;
export type TypedMotionExpression = Readonly<{
  slot: string;
  entries: readonly TypedExpressionEntry[];
  span: SourceSpan;
}>;
export type TypedMotion = Readonly<{
  requiredJoints?: readonly string[];
  source?: import('../../../animation/contract').MotionSource;
  symbol: AssetSymbolId;
  rig: AssetSymbolId;
  duration: TypedNum<'second'>;
  fps: AssetIntegerValue;
  purpose?: MotionPurpose;
  loop: 'once' | 'loop' | 'hold_on_last_frame';
  restRelative: AssetBooleanValue;
  tracks: readonly TypedMotionTrack[];
  layers: readonly TypedMotionLayer[];
  waves: readonly TypedWaveBinding[];
  poses: readonly TypedPose[];
  poseKeys: readonly TypedPoseKey[];
  iks: readonly TypedMotionIk[];
  secondaries: readonly SecondarySpec[];
  combat: CombatOps;
  cues: readonly CueEvent[];
  expressions?: readonly TypedMotionExpression[];
  span: SourceSpan;
}>;
export type TypedAssemblyConnection = Readonly<{
  fromInstance: string;
  fromPort: string;
  toInstance: string;
  toPort: string;
  span: SourceSpan;
}>;
export type TypedHitZone = Readonly<{
  inherited: boolean;
  id: string;
  bone: string;
  shape: HitZoneShape;
  multiplier: number;
  tag: string;
  span: SourceSpan;
}>;
export type TypedAssetAssembly = Readonly<{
  symbol: AssetSymbolId;
  settings: Readonly<{
    density: AssetIntegerValue;
    forward: 'north' | 'south' | 'east' | 'west' | null;
    profile?: AssetQualityProfile | null;
    readonly budgetProfile?: RiggedProfile;
    crowd?: boolean;
    crowdFps?: number;
  }>;
  skeleton: AssetSymbolId;
  actions: Readonly<Record<string, string>>;
  motions: readonly AssetSymbolId[];
  uses: readonly TypedAssetUse[];
  connections: readonly TypedAssemblyConnection[];
  states?: import('../../../model/compiled').CompiledModel['states'];
  hitzones?: readonly TypedHitZone[];
  span: SourceSpan;
}>;
export type TypedAssetModule = Readonly<{
  path: string;
  id: string;
  imports: Readonly<Record<string, string>>;
  exports: Readonly<Record<string, AssetSymbolId>>;
  declarations: readonly AssetSymbolId[];
}>;
export type TypedAssetHir = Readonly<{
  rootPath: string;
  modules: Readonly<Record<string, TypedAssetModule>>;
  symbols: Readonly<Record<string, AssetSymbolId>>;
  socketContracts: Readonly<Record<string, TypedSocketContract>>;
  rigs: Readonly<Record<string, TypedRigContract>>;
  skeletons: Readonly<Record<string, TypedSkeleton>>;
  surfaceContracts: Readonly<Record<string, TypedSurfaceContract>>;
  surfaces: Readonly<Record<string, TypedSurface>>;
  components: Readonly<Record<string, TypedComponent>>;
  motions: Readonly<Record<string, TypedMotion>>;
  assets: Readonly<Record<string, TypedAssetAssembly>>;
}>;
export type AssetHirResult =
  | Readonly<{ ok: true; hir: TypedAssetHir }>
  | Readonly<{ ok: false; diagnostics: readonly AssetDiagnostic[] }>;

export type InstantiatedGeometryProperty = Readonly<{
  name: string;
  value: AssetValue;
  span: SourceSpan;
}>;
export type InstantiatedGeometrySurface = Readonly<{
  port: string;
  chart: string;
  surface: AssetSymbolId;
  span: SourceSpan;
}>;
export type InstantiatedGeometryNode = Readonly<{
  collision?: import('../../../model/identity').CollisionBoxes;
  patches?: readonly AssetFacePatch[];
  kind: GeometryNodeKind;
  id: string;
  attachmentBoneId: string | null;
  properties: readonly InstantiatedGeometryProperty[];
  surface: InstantiatedGeometrySurface | null;
  children: readonly InstantiatedGeometryNode[];
  uvMirrorX?: boolean;
  axis?: 'x' | 'y' | 'z';
  slope?: 'north' | 'south' | 'east' | 'west';
  sourcePath: string;
  span: SourceSpan;
}>;
export type InstantiatedComponentInstance = Readonly<{
  id: string;
  component: AssetSymbolId;
  placementAuthority: 'rig' | 'socket';
  placement: AssetExactFrame;
  parameters: Readonly<Record<string, AssetValue>>;
  geometry: readonly InstantiatedGeometryNode[];
  sourcePath: string;
  span: SourceSpan;
}>;
export type InstantiatedSurfaceBinding = Readonly<{
  surface: AssetSymbolId;
  contract: AssetSymbolId;
  material: 'opaque' | 'cutout' | 'double';
  charts: readonly string[];
  span: SourceSpan;
}>;
export type InstantiatedSocketConnection = Readonly<{
  role?: SocketRole;
  id: string;
  fromInstance: string;
  fromPort: string;
  toInstance: string;
  toPort: string;
  targetBoneId: string;
  parentBoneId: string;
  parentPlacement: AssetExactFrame;
  span: SourceSpan;
}>;
export type InstantiatedAssetIr = Readonly<{
  asset: AssetSymbolId;
  settings: Readonly<{
    density: AssetNumberValue;
    forward: 'north' | 'south' | 'east' | 'west';
    profile?: AssetQualityProfile | null;
    readonly budgetProfile?: RiggedProfile;
    crowd?: boolean;
    crowdFps?: number;
  }>;
  rig: AssetSymbolId;
  skeleton: AssetSymbolId;
  boneLayouts: ReadonlyMap<string, AssetExactFrame>;
  instances: readonly InstantiatedComponentInstance[];
  surfaces: readonly InstantiatedSurfaceBinding[];
  connections: readonly InstantiatedSocketConnection[];
  actions: Readonly<Record<string, string>>;
  motions: readonly (TypedMotion & { readonly sourcePath: string })[];
  states?: import('../../../model/compiled').CompiledModel['states'];
  hitzones?: readonly TypedHitZone[];
  motionKeysUsed: number;
}>;
export type AssetInstantiationResult =
  | Readonly<{ ok: true; ir: InstantiatedAssetIr }>
  | Readonly<{ ok: false; diagnostics: readonly AssetDiagnostic[] }>;

export const directNames = (file: WorkspaceCompilationFile): Set<string> =>
  new Set(file.unit.imports.filter((i) => i.binding === 'direct').map((i) => i.alias));

export const exactUnitVector = (value: AssetValue): AssetExactUnitVector | null =>
  value.kind === 'vector' &&
  value.type === 'vec3<unit>' &&
  value.values.length === 3 &&
  value.values.every((e) => e.type === 'unit')
    ? (freeze([
        value.values[0]!.value,
        value.values[1]!.value,
        value.values[2]!.value,
      ]) as AssetExactUnitVector)
    : null;

export const exactZeroUnitVector = (): AssetExactUnitVector => IDENTITY_FRAME.origin;
