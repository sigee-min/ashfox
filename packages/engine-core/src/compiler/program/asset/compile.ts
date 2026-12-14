import { jointBinding } from '../../../model/joint';
import { indexExpressionSlots } from '../../../model/expression';
import { declFailure } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../../canonicalJson';
import { deepFreeze } from '../../../immutable';
import type { CompiledModel } from '../../../model/compiled';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { AuthoredAssetWorkspace, Sha256Digest } from '../../../project/workspace/contract';
import { errorDiagnostic } from '../../../project/workspace/diagnostic';
import type { WorkspaceEntrySelector } from '../../../project/workspace/graph/contract';
import {
  prepareCompilationSnapshot,
  resolveWorkspaceEntryCompilationFromSnapshot,
  type ResolveWorkspaceEntryOptions,
} from '../../../project/workspace/graph';
import type {
  WorkspaceCompilationSnapshot,
  WorkspaceEntryCompilation,
} from '../../../project/workspace/graph/visit';
import { computeWorkspaceHash } from '../../../project/workspace/hash';
import { sha256Digest } from '../../../provenance/digest';
import { decimateQuatSamples, decimateVec3Samples } from '../../../animation/bake';
import { pinDeathAnimationsToGround } from '../../../animation/deathPin';
import type { BoneIndex } from './boneIndex';
import { lowerIndexedAssetGeometry } from './canonicalGeometry';
import { planMotionExpressions, validateMotionExpressionRefs } from './canonicalExpr';
import { lowerAssetRigAndMotions } from './canonicalRig';
import {
  failWithDiagnostics,
  geometryFailureDiagnostic,
  mapWorkspaceDiagnostics,
  rootLocationOf,
  type CompileAssetWorkspaceFailure,
  type RootLocation,
} from './diagnosticMap';
import { buildAssetHir } from './hir';
import { checkAssetHygiene } from './hygiene';
import { instantiateAsset } from './instantiate';
import type { InstantiatedAssetIr } from './ir';
import { finalizeCompiledModel } from './sceneIndex';
import type { AssetAuthoringTelemetry, TextureAuthoringTelemetry } from '../../../model/telemetry';
import { lowerAssetTextures } from './textureBinding';

type CompileAssetWorkspaceEntryResult =
  | Readonly<{
      readonly ok: true;
      readonly model: CompiledModel;
      readonly build: AssetBuildIdentity;
    }>
  | CompileAssetWorkspaceFailure;

export type CompileAssetWorkspaceDetailedResult =
  | Readonly<{
      readonly ok: true;
      readonly model: CompiledModel;
      readonly build: AssetBuildIdentity;
      readonly telemetry: AssetAuthoringTelemetry;
    }>
  | CompileAssetWorkspaceFailure;

type LoweringResult =
  | Readonly<{
      readonly ok: true;
      readonly model: CompiledModel;
      readonly telemetry: AssetAuthoringTelemetry;
    }>
  | Readonly<{ readonly ok: false; readonly result: CompileAssetWorkspaceFailure }>;

type GeometryNodes = NonNullable<ReturnType<typeof lowerIndexedAssetGeometry>>['nodes'];

type GeometryResult =
  | Readonly<{ readonly ok: true; readonly nodes: GeometryNodes }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly AssetDiagnostic[] }>;

const lowerGeometryStage = (
  bones: BoneIndex,
  ir: InstantiatedAssetIr,
  plans: Parameters<typeof lowerIndexedAssetGeometry>[1],
  location: RootLocation,
): GeometryResult => {
  const geometryIssues: AssetDiagnostic[] = [];
  const geometry = lowerIndexedAssetGeometry(
    ir,
    plans,
    bones,
    (path, span, code, message, hint, details) =>
      geometryIssues.push(
        Object.freeze({
          ...declFailure(code, message, span, details),
          path,
          ...(hint && { hint }),
        }),
      ),
  );
  if (geometryIssues.length > 0) return { ok: false, diagnostics: geometryIssues };
  if (geometry === null) return { ok: false, diagnostics: [geometryFailureDiagnostic(location)] };
  return { ok: true, nodes: geometry.nodes };
};

const collectAuthoringTelemetry = (
  plans: Parameters<typeof lowerIndexedAssetGeometry>[1],
  ir: InstantiatedAssetIr,
  unit: WorkspaceEntryCompilation['closure']['root']['unit'],
  motionPurposes: AssetAuthoringTelemetry['motionPurposes'],
): AssetAuthoringTelemetry => {
  const textureTelemetry: Record<string, TextureAuthoringTelemetry> = Object.create(null);
  for (const plan of plans) {
    if (plan.telemetry !== undefined) textureTelemetry[plan.texture.id] = plan.telemetry;
  }
  const anchors = Object.values(ir.anchors ?? {})
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((a) => ({
      id: a.id,
      ...(a.role && { role: a.role }),
      jointId: a.joint,
      offset: a.offset,
    }));
  const rigSockets = (ir.rigSockets ?? []).map((s) => ({
    id: s.id,
    contract: s.contract,
    role: s.role,
    jointId: s.joint,
    origin: s.origin,
    xAxis: s.xAxis,
    upAxis: s.upAxis,
    zAxis: s.zAxis,
  }));
  const boneRoles = ir.bones.map((b) => ({
    boneId: b.id,
    semanticJoint: b.semanticJoint,
    ...jointBinding(b),
  }));
  return {
    ...(unit.kind === 'asset' && unit.waivers && { waivers: unit.waivers }),
    motionPurposes,
    textures: textureTelemetry,
    rigContract: ir.rig.name,
    sockets: ir.connections.map((c) => ({
      role: c.role,
      boneId: c.targetBoneId,
      fromPort: c.fromPort,
      toPort: c.toPort,
    })),
    anchors,
    rigSockets,
    boneRoles,
  };
};

/** Runs every lowering stage, stopping at the first stage that reports diagnostics. */
const lowerClosure = (closure: WorkspaceEntryCompilation['closure']): LoweringResult => {
  const location = rootLocationOf(closure);
  const failWith = (diagnostics: readonly AssetDiagnostic[]): LoweringResult => ({
    ok: false,
    result: failWithDiagnostics(
      mapWorkspaceDiagnostics(diagnostics, closure.files, location.packageName),
    ),
  });
  const hir = buildAssetHir(closure);
  if (!hir.ok) return failWith(hir.diagnostics);
  const hygiene = checkAssetHygiene(closure, hir.hir);
  if (hygiene.length > 0) return failWith(hygiene);
  const instantiated = instantiateAsset(hir.hir);
  if (!instantiated.ok) return failWith(instantiated.diagnostics);
  const textures = lowerAssetTextures(hir.hir, instantiated.ir);
  if (!textures.ok) return failWith(textures.diagnostics);
  const rig = lowerAssetRigAndMotions(instantiated.ir);
  if (!rig.ok) return failWith(rig.diagnostics);
  const geometry = lowerGeometryStage(rig.boneIndex, instantiated.ir, textures.plans, location);
  if (!geometry.ok) return failWith(geometry.diagnostics);
  const slots = indexExpressionSlots(geometry.nodes);
  const exprDiagnostics = validateMotionExpressionRefs(instantiated.ir, slots);
  if (exprDiagnostics.length > 0) return failWith(exprDiagnostics);
  const expressions = planMotionExpressions(
    instantiated.ir.budget,
    slots,
    rig.animations,
    rig.expressionSpecsByClipId,
  );
  if (!expressions.ok) return failWith(expressions.diagnostics);
  const animations = pinDeathAnimationsToGround(
    rig.solverBones,
    geometry.nodes,
    rig.animations,
    rig.motionPurposes,
    decimateVec3Samples,
    decimateQuatSamples,
  );
  const finalized = finalizeCompiledModel(
    instantiated.ir,
    rig.bones,
    geometry.nodes,
    rig.roots,
    animations,
    textures.plans,
    textures.resolution,
    location,
    expressions.plans,
    closure.root.unit.kind === 'asset' && closure.root.unit.traits.face === true,
  );
  if (!finalized.ok) return { ok: false, result: failWithDiagnostics(finalized.diagnostics) };
  const telemetry = collectAuthoringTelemetry(
    textures.plans,
    instantiated.ir,
    closure.root.unit,
    rig.motionPurposes,
  );
  return { ok: true, model: finalized.model, telemetry };
};

const buildIdentity = (
  workspaceHash: Sha256Digest,
  resolved: WorkspaceEntryCompilation,
  model: CompiledModel,
): AssetBuildIdentity =>
  deepFreeze({
    packageName: resolved.build.packageName,
    entryName: resolved.build.entryName,
    path: resolved.build.entryPath,
    workspaceHash,
    closureHash: resolved.build.closureHash,
    buildKey: resolved.build.buildKey,
    compilerFingerprint: resolved.build.compilerFingerprint,
    productHash: sha256Digest(canonicalJsonString(model)) as Sha256Digest,
  });

/** Internal lowering returning model, build identity, and pre-grain authoring telemetry. */
export const compileResolvedAssetWorkspaceEntryDetailed = (
  workspaceHash: Sha256Digest,
  resolved: WorkspaceEntryCompilation,
): CompileAssetWorkspaceDetailedResult => {
  try {
    const lowered = lowerClosure(resolved.closure);
    if (!lowered.ok) return lowered.result;
    const build = buildIdentity(workspaceHash, resolved, lowered.model);
    return deepFreeze({
      ok: true as const,
      model: lowered.model,
      build,
      telemetry: lowered.telemetry,
    });
  } catch {
    return failWithDiagnostics([
      errorDiagnostic('asset.compiler-failure', 'Asset compilation failed closed.'),
    ]);
  }
};

/** Internal compilation of one entry from an already validated, invocation-owned snapshot. */
export const compileAssetWorkspaceEntryFromSnapshot = (
  snapshot: WorkspaceCompilationSnapshot,
  selector: WorkspaceEntrySelector,
): CompileAssetWorkspaceEntryResult => {
  try {
    const resolved = resolveWorkspaceEntryCompilationFromSnapshot(snapshot, selector);
    if (!resolved.ok) return failWithDiagnostics(resolved.diagnostics);
    const result = compileResolvedAssetWorkspaceEntryDetailed(
      computeWorkspaceHash(snapshot.workspace),
      resolved.value,
    );
    if (!result.ok) return result;
    return deepFreeze({ ok: true as const, model: result.model, build: result.build });
  } catch {
    return failWithDiagnostics([
      errorDiagnostic('asset.compiler-failure', 'Asset compilation failed closed.'),
    ]);
  }
};

/** Compile one selected workspace entry through the complete hermetic pipeline. */
export const compileAssetWorkspaceEntry = (
  workspace: AuthoredAssetWorkspace,
  selector: WorkspaceEntrySelector,
  options: ResolveWorkspaceEntryOptions = {},
): CompileAssetWorkspaceEntryResult => {
  try {
    const prepared = prepareCompilationSnapshot(workspace, options);
    if (!prepared.ok) return failWithDiagnostics(prepared.diagnostics);
    return compileAssetWorkspaceEntryFromSnapshot(prepared.value, selector);
  } catch {
    return failWithDiagnostics([
      errorDiagnostic('asset.compiler-failure', 'Asset compilation failed closed.'),
    ]);
  }
};
