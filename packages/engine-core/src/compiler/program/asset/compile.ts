import { declFailure } from '@ashfox/internal-contracts';
import { decimateQuatSamples, decimateVec3Samples } from '../../../animation/bake';
import { pinDeathAnimationsToGround } from '../../../animation/deathPin';
import { canonicalJsonString } from '../../../canonicalJson';
import { deepFreeze } from '../../../immutable';
import type { CompiledModel } from '../../../model/compiled';
import { indexExpressionSlots } from '../../../model/expression';
import { jointBinding } from '../../../model/joint';
import type { AssetAuthoringTelemetry, TextureAuthoringTelemetry } from '../../../model/telemetry';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { RawDeclaredOutput } from '../../../project/directory/declarations';
import { defaultLookBlock, type LookBlockSpec } from '../../../project/directory/lookDecl';
import { type RawDeclaredPreview } from '../../../project/directory/previewDecl';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { DEFAULT_TRAITS, type AssetTraits } from '../../../project/program/syntax/schemas';
import type { AuthoredAssetWorkspace, Sha256Digest } from '../../../project/workspace/contract';
import {
  errorDiagnostic,
  sortWorkspaceDiagnostics,
  type WorkspaceDiagnostic,
} from '../../../project/workspace/diagnostic';
import {
  prepareCompilationSnapshot,
  resolveCompilationEntries,
  resolveWorkspaceEntryCompilationFromSnapshot,
  type ResolveWorkspaceEntryOptions,
} from '../../../project/workspace/graph';
import type { WorkspaceEntrySelector } from '../../../project/workspace/graph/contract';
import type {
  WorkspaceCompilationSnapshot,
  WorkspaceEntryCompilation,
} from '../../../project/workspace/graph/visit';
import { joinLogicalPath } from '../../../project/workspace/path';
import { sha256Digest } from '../../../provenance/digest';
import { lowerIndexedAssetGeometry } from './geometry';
import { buildAssetHir } from './hir';
import { instantiateAsset } from './instantiate';
import {
  failWithDiagnostics,
  geometryFailureDiagnostic,
  mapWorkspaceDiagnostics,
  rootLocationOf,
  type CompileAssetWorkspaceFailure,
  type InstantiatedAssetIr,
  type RootLocation,
} from './ir';
import * as rigModule from './rig';
import { lowerAssetTextures } from './texture/plan';

const { freeze } = Object;

import { checkAssetHygiene } from './hygiene';
import { planMotionExpressions, validateMotionExpressionRefs, type BoneIndex } from './rigBones';
import { finalizeCompiledModel } from './sceneIndex';

// ── Single-entry & workspace compilation ─────────────────────────────────────────────────────

type CompileAssetWorkspaceEntryResult =
  | Readonly<{
      readonly ok: true;
      readonly model: CompiledModel;
      readonly build: AssetBuildIdentity;
    }>
  | CompileAssetWorkspaceFailure;

type CompileAssetWorkspaceDetailedResult =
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
  | Readonly<{
      readonly ok: false;
      readonly result: CompileAssetWorkspaceFailure;
    }>;

type GeometryNodes = NonNullable<ReturnType<typeof lowerIndexedAssetGeometry>>['nodes'];
type GeometryResult =
  | Readonly<{ readonly ok: true; readonly nodes: GeometryNodes }>
  | Readonly<{
      readonly ok: false;
      readonly diagnostics: readonly AssetDiagnostic[];
    }>;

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
        freeze({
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
  for (const plan of plans)
    if (plan.telemetry !== undefined) textureTelemetry[plan.texture.id] = plan.telemetry;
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
  const rig = rigModule.lowerAssetRigAndMotions(instantiated.ir);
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
  );
  if (!finalized.ok) return { ok: false, result: failWithDiagnostics(finalized.diagnostics) };
  return {
    ok: true,
    model: finalized.model,
    telemetry: collectAuthoringTelemetry(
      textures.plans,
      instantiated.ir,
      closure.root.unit,
      rig.motionPurposes,
    ),
  };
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

const guardAssetCompile = <T>(run: () => T): T | CompileAssetWorkspaceFailure => {
  try {
    return run();
  } catch {
    return failWithDiagnostics([
      errorDiagnostic('asset.compiler-failure', 'Asset compilation failed closed.'),
    ]);
  }
};

/** Internal lowering returning model, build identity, and pre-grain authoring telemetry. */
const compileResolvedAssetWorkspaceEntryDetailed = (
  workspaceHash: Sha256Digest,
  resolved: WorkspaceEntryCompilation,
): CompileAssetWorkspaceDetailedResult =>
  guardAssetCompile(() => {
    const lowered = lowerClosure(resolved.closure);
    if (!lowered.ok) return lowered.result;
    return deepFreeze({
      ok: true as const,
      model: lowered.model,
      build: buildIdentity(workspaceHash, resolved, lowered.model),
      telemetry: lowered.telemetry,
    });
  });

/** Internal compilation of one entry from an already validated, invocation-owned snapshot. */
export const compileAssetWorkspaceEntryFromSnapshot = (
  snapshot: WorkspaceCompilationSnapshot,
  selector: WorkspaceEntrySelector,
): CompileAssetWorkspaceEntryResult =>
  guardAssetCompile(() => {
    const resolved = resolveWorkspaceEntryCompilationFromSnapshot(snapshot, selector);
    if (!resolved.ok) return failWithDiagnostics(resolved.diagnostics);
    const result = compileResolvedAssetWorkspaceEntryDetailed(
      snapshot.workspaceHash,
      resolved.value,
    );
    return result.ok
      ? deepFreeze({
          ok: true as const,
          model: result.model,
          build: result.build,
        })
      : result;
  });

/** Compile one selected workspace entry through the complete hermetic pipeline. */
export const compileAssetWorkspaceEntry = (
  workspace: AuthoredAssetWorkspace,
  selector: WorkspaceEntrySelector,
  options: ResolveWorkspaceEntryOptions = {},
): CompileAssetWorkspaceEntryResult =>
  guardAssetCompile(() => {
    const prepared = prepareCompilationSnapshot(workspace, options);
    if (!prepared.ok) return failWithDiagnostics(prepared.diagnostics);
    return compileAssetWorkspaceEntryFromSnapshot(prepared.value, selector);
  });

// ── Workspace-wide candidate compilation ─────────────────────────────────────────────────────

type CandidateProduct = Extract<CompileAssetWorkspaceDetailedResult, { readonly ok: true }> & {
  readonly entry: WorkspaceEntrySelector;
  readonly outputs: readonly RawDeclaredOutput[];
  readonly imports: WorkspaceEntryCompilation['closure']['root']['unit']['imports'];
  readonly previews: readonly RawDeclaredPreview[];
  readonly traits: AssetTraits;
  readonly look: LookBlockSpec;
};

type CompileWorkspaceCandidateResult =
  | Readonly<{
      readonly ok: true;
      readonly workspace: AuthoredAssetWorkspace;
      readonly workspaceHash: Sha256Digest;
      readonly products: readonly CandidateProduct[];
    }>
  | Readonly<{
      readonly ok: false;
      readonly diagnostics: readonly WorkspaceDiagnostic[];
    }>;

const workspaceDiagnosticKey = (item: WorkspaceDiagnostic): string =>
  [
    item.code,
    item.source?.packageName ?? '',
    item.source?.path ?? '',
    item.source?.start.offset ?? -1,
    item.source?.end.offset ?? -1,
    item.message,
  ].join('\u0000');

const workspaceFailure = (
  diagnostics: readonly WorkspaceDiagnostic[],
): CompileWorkspaceCandidateResult =>
  deepFreeze({
    ok: false as const,
    diagnostics: sortWorkspaceDiagnostics(diagnostics),
  });

interface DiagnosticSink {
  readonly diagnostics: WorkspaceDiagnostic[];
  readonly push: (values: readonly WorkspaceDiagnostic[]) => boolean;
}

const createDiagnosticSink = (maxDiagnostics: number): DiagnosticSink => {
  const diagnostics: WorkspaceDiagnostic[] = [];
  const emitted = new Set<string>();
  return {
    diagnostics,
    push: (values) => {
      for (const value of values) {
        const key = workspaceDiagnosticKey(value);
        if (emitted.has(key)) continue;
        emitted.add(key);
        diagnostics.push(value);
        if (diagnostics.length >= maxDiagnostics) return false;
      }
      return true;
    },
  };
};

const buildCandidateProduct = (
  resolved: WorkspaceEntryCompilation,
  compiled: Extract<CompileAssetWorkspaceDetailedResult, { readonly ok: true }>,
): CandidateProduct => {
  const { packageName, entryName } = resolved.build;
  const rootUnit = resolved.closure.root.unit;
  return {
    entry: { packageName, entryName },
    ...compiled,
    outputs: rootUnit.kind === 'asset' ? rootUnit.outputs : [],
    imports: rootUnit.imports,
    previews: rootUnit.kind === 'asset' ? rootUnit.previews : [],
    traits: rootUnit.kind === 'asset' ? rootUnit.traits : DEFAULT_TRAITS,
    look: rootUnit.kind === 'asset' ? rootUnit.look : defaultLookBlock(rootUnit.span),
  };
};

const compileWorkspaceEntries = (
  entries: readonly WorkspaceEntryCompilation[],
  snapshot: WorkspaceCompilationSnapshot,
  sink: DiagnosticSink,
) => {
  const products: CandidateProduct[] = [];
  const reachableModules = new Set<string>();
  for (const resolved of entries) {
    for (const node of resolved.build.nodes)
      if (node.kind === 'module') reachableModules.add(`${node.packageName}\u0000${node.path}`);
    const compiled = compileResolvedAssetWorkspaceEntryDetailed(snapshot.workspaceHash, resolved);
    if (!compiled.ok && !sink.push(compiled.diagnostics)) break;
    if (compiled.ok) products.push(buildCandidateProduct(resolved, compiled));
  }
  return { reachableModules, products };
};

const reportOrphanModules = (
  workspace: AuthoredAssetWorkspace,
  reachableModules: ReadonlySet<string>,
  sink: DiagnosticSink,
): void => {
  for (const pkg of workspace.manifest.packages) {
    if (pkg.name === 'std') continue;
    for (const module of pkg.manifest.modules) {
      if (reachableModules.has(`${pkg.name}\u0000${joinLogicalPath(pkg.root, module.path)}`))
        continue;
      if (
        !sink.push([
          errorDiagnostic(
            'workspace.module.orphan',
            `Declared module "${pkg.name}:${module.subpath}" is unreachable from every asset entry.`,
          ),
        ])
      )
        return;
    }
  }
};

/** Validate every entry and module using one invocation-owned parser snapshot. */
export const compileWorkspaceCandidate = (
  input: AuthoredAssetWorkspace,
): CompileWorkspaceCandidateResult => {
  try {
    const prepared = prepareCompilationSnapshot(input);
    if (!prepared.ok) return workspaceFailure(prepared.diagnostics);
    const snapshot = prepared.value;
    const sink = createDiagnosticSink(snapshot.limits.maxDiagnostics);
    const entries = resolveCompilationEntries(snapshot);
    if (!entries.ok) return workspaceFailure(entries.diagnostics);
    const run = compileWorkspaceEntries(entries.value, snapshot, sink);
    if (sink.diagnostics.length < snapshot.limits.maxDiagnostics)
      reportOrphanModules(snapshot.workspace, run.reachableModules, sink);
    if (sink.diagnostics.length > 0) return workspaceFailure(sink.diagnostics);
    return deepFreeze({
      ok: true as const,
      workspace: snapshot.workspace,
      workspaceHash: snapshot.workspaceHash,
      products: run.products,
    });
  } catch {
    return workspaceFailure([
      errorDiagnostic('workspace.change.failure', 'Workspace change validation failed closed.'),
    ]);
  }
};
