import { compareText, declFailure } from '@ashfox/internal-contracts';
import { pinDeathAnimationsToGround } from '../../../animation/deathPin';
import { canonicalJsonString } from '../../../canonicalJson';
import { isArmorPieceMetaSchema, validateArmorClearance } from '../../../hooks/armor/contract';
import { parseHooksSource } from '../../../hooks/parse';
import type { PlacedVolumes } from '../../../hooks/contract';
import { collectUsedHookAliases } from '../../../hooks/resolve';
import { deepFreeze } from '../../../immutable';
import type { CompiledModel } from '../../../model/compiled';
import { isWeaponMeta } from '../../../model/joint';
import { indexExpressionSlots } from '../../../model/expression';
import type { AssetAuthoringTelemetry, TextureAuthoringTelemetry } from '../../../model/telemetry';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { RawDeclaredOutput } from '../../../project/directory/declarations';
import { defaultLookBlock, type LookBlockSpec } from '../../../project/directory/lookDecl';
import {
  previewCameraAliases,
  type RawDeclaredPreview,
} from '../../../project/directory/previewDecl';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { DEFAULT_TRAITS, type AssetTraits } from '../../../project/program/syntax/schemas';
import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorkspaceCompilationClosure,
  WorkspaceCompilationFile,
} from '../../../project/workspace/closure';
import type { AuthoredAssetWorkspace, Sha256Digest } from '../../../project/workspace/contract';
import { errorDiagnostic, type WorkspaceDiagnostic } from '../../../project/workspace/diagnostic';
import {
  prepareCompilationSnapshot,
  resolveCompilationEntries,
  resolveWorkspaceEntryCompilationFromSnapshot,
  type ResolveWorkspaceEntryOptions,
} from '../../../project/workspace/graph';
import type { AssetSourceReader } from '../../../project/workspace/graphSource';
import type { WorkspaceEntrySelector } from '../../../project/workspace/graph/contract';
import type {
  WorkspaceCompilationSnapshot,
  WorkspaceEntryCompilation,
} from '../../../project/workspace/graph/visit';
import { joinLogicalPath } from '../../../project/workspace/path';
import { sha256Digest } from '../../../provenance/digest';
import { placeComponentVolumes, type HookedFile } from './componentVolumes';
import { socketMetadata, spaceIssue } from './spaces';
import { finalizeCompiledModel, lowerIndexedAssetGeometry } from './geometry';
import { buildAssetHir } from './hir';
import { instantiateAsset } from './instantiate';
import {
  declarationKey,
  failWithDiagnostics,
  rootDiagnostic,
  geometryFailureDiagnostic,
  mapWorkspaceDiagnostics,
  rootLocationOf,
  type CompileAssetWorkspaceFailure,
  type HirReferences,
  type InstantiatedAssetIr,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedRigContract,
} from './ir';
import { lowerAssetRigAndMotions } from './rig';
import { planMotionExpressions, validateMotionExpressionRefs } from './rigExpression';
import { lowerAssetTextures } from './texturePlan';

// ── Hook metadata ────────────────────────────────────────────────────────────────────────────

const collectEquipment = (
  file: WorkspaceCompilationFile,
  meta: ReturnType<typeof parseHooksSource>['unit']['meta'],
  armorMetas: ParsedArmorPieceMeta[],
  twoHanded: Map<string, SourceSpan>,
) => {
  for (const decl of meta) {
    if (isWeaponMeta(decl.schema)) {
      const hands = decl.props.find((p) => p.name === 'hands')?.value;
      if (hands?.kind === 'number' && hands.value === 2)
        twoHanded.set(file.identity.key, decl.span);
    }
    if (!isArmorPieceMetaSchema(decl.schema)) continue;
    const strProp = (name: string) => {
      const p = decl.props.find((x) => x.name === name);
      return p?.value.kind === 'string' ? p.value.value : undefined;
    };
    const clearProp = decl.props.find((x) => x.name === 'clearance_u');
    const [rig, slot] = [strProp('rig'), strProp('slot')];
    const clearanceU = clearProp?.value.kind === 'number' ? clearProp.value.value : undefined;
    armorMetas.push({
      fileKey: file.identity.key,
      filePath: file.identity.path,
      ...(decl.target !== undefined ? { target: decl.target } : {}),
      ...(rig !== undefined ? { rig } : {}),
      ...(slot !== undefined ? { slot } : {}),
      ...(clearanceU !== undefined ? { clearanceU } : {}),
      span: { start: decl.span.start, end: decl.span.end },
    });
  }
};

// ── Armor contract validation ────────────────────────────────────────────────────────────────

interface ParsedArmorPieceMeta {
  readonly fileKey: string;
  readonly filePath: string;
  readonly target?: string;
  readonly rig?: string;
  readonly slot?: string;
  readonly clearanceU?: number;
  readonly span: SourceSpan;
}

interface ArmorChecks {
  readonly metas: readonly ParsedArmorPieceMeta[];
  readonly pending: Set<ParsedArmorPieceMeta>;
  readonly out: AssetDiagnostic[];
}

const errorDiag = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
): AssetDiagnostic => ({ severity: 'error', path, span, code, message });

const validateArmorSlot = (
  meta: ParsedArmorPieceMeta,
  rig: TypedRigContract,
  out: AssetDiagnostic[],
): void => {
  if (
    meta.slot !== undefined &&
    meta.rig === rig.symbol.name &&
    rig.sockets[meta.slot]?.contract.socketRole !== 'armor'
  )
    out.push(
      errorDiag(
        meta.filePath,
        meta.span,
        'armor.unsupported-slot',
        `Armor slot "${meta.slot}" is not declared on rig contract "${meta.rig}".`,
      ),
    );
};

const checkArmorHostRig = (
  meta: ParsedArmorPieceMeta,
  path: string,
  span: SourceSpan,
  subject: string,
  hostRig: TypedRigContract,
  checks: ArmorChecks,
): void => {
  if (checks.pending.delete(meta)) validateArmorSlot(meta, hostRig, checks.out);
  if (meta.rig !== undefined && meta.rig !== hostRig.symbol.name)
    checks.out.push(
      errorDiag(
        path,
        span,
        'armor.rig-mismatch',
        `${subject} targets rig "${meta.rig}" but host model uses rig "${hostRig.symbol.name}".`,
      ),
    );
};

const checkAssemblyArmor = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
  asset: TypedAssetAssembly,
  hostRig: TypedRigContract,
  checks: ArmorChecks,
): void => {
  const { key: rootKey, path: rootPath } = closure.root.identity;
  if (
    !hostRig.anchors.mount ||
    Object.values(hostRig.sockets).some(({ contract }) => contract.socketRole === 'armor')
  )
    for (const meta of checks.metas)
      if (meta.fileKey === rootKey && meta.target === undefined)
        checkArmorHostRig(meta, meta.filePath, meta.span, 'ArmorPieceMeta', hostRig, checks);
  const useByInstance = new Map(asset.uses.map((u) => [u.id, u]));
  for (const conn of asset.connections) {
    if (conn.fromInstance !== 'skeleton') continue;
    const use = useByInstance.get(conn.toInstance);
    const comp = use === undefined ? undefined : hir.components[use.component.key];
    if (!comp) continue;
    for (const meta of checks.metas) {
      const matched =
        (meta.fileKey === rootKey &&
          (meta.target === conn.toInstance || meta.target === comp.symbol.name)) ||
        (meta.fileKey === comp.symbol.modulePath &&
          (meta.target === undefined || meta.target === comp.symbol.name));
      if (!matched) continue;
      checkArmorHostRig(
        meta,
        rootPath,
        conn.span,
        `Armor component "${comp.symbol.name}"`,
        hostRig,
        checks,
      );
      if (meta.slot !== undefined && meta.slot !== conn.fromPort)
        checks.out.push(
          errorDiag(
            rootPath,
            conn.span,
            'armor.unsupported-slot',
            `Armor component "${comp.symbol.name}" targets slot "${meta.slot}" but is connected to socket "${conn.fromPort}".`,
          ),
        );
    }
  }
};

const checkArmorContracts = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
  metas: readonly ParsedArmorPieceMeta[],
  out: AssetDiagnostic[],
  reference: (file: string, rig: TypedRigContract) => void,
): void => {
  if (metas.length === 0) return;
  const pending = new Set<ParsedArmorPieceMeta>();
  for (const meta of metas) {
    const issue = meta.clearanceU !== undefined ? validateArmorClearance(meta.clearanceU) : null;
    if (issue) out.push(errorDiag(meta.filePath, meta.span, issue.code, issue.message));
    if (meta.rig !== undefined && meta.slot !== undefined) pending.add(meta);
  }
  const checks: ArmorChecks = { metas, pending, out };
  for (const asset of Object.values(hir.assets)) {
    const skeleton = hir.skeletons[asset.skeleton.key];
    const hostRig = skeleton?.rig;
    if (hostRig) checkAssemblyArmor(closure, hir, asset, hostRig, checks);
  }
  if (pending.size === 0) return;
  const unique = new Map<string, TypedRigContract | null>();
  for (const rig of Object.values(hir.rigs))
    unique.set(rig.symbol.name, unique.has(rig.symbol.name) ? null : rig);
  for (const meta of pending) {
    if (meta.rig === undefined) continue;
    const rig = unique.get(meta.rig);
    if (rig) {
      reference(meta.fileKey, rig);
      validateArmorSlot(meta, rig, out);
      continue;
    }
    out.push(
      errorDiag(
        meta.filePath,
        meta.span,
        'armor.unsupported-slot',
        `ArmorPieceMeta references ${rig === null ? 'ambiguous' : 'unknown'} rig contract "${meta.rig}" for slot "${meta.slot}".`,
      ),
    );
  }
};

// ── Hygiene checks ───────────────────────────────────────────────────────────────────────────

const readHooks = ({ source, identity }: WorkspaceCompilationFile) =>
  parseHooksSource(source, identity.path, { allowHostStatements: true }).unit;

const indexHygieneReferences = (
  files: readonly HookedFile[],
  hir: TypedAssetHir,
  { aliases }: HirReferences,
) => {
  const roots = new Set<string>();
  const armorMetas: ParsedArmorPieceMeta[] = [];
  const twoHanded = new Map<string, SourceSpan>();
  for (const file of files) {
    const { unit, identity, hooks } = file;
    const used = aliases.get(identity.key)!;
    const imports = hir.modules[identity.key]!.imports;
    for (const decl of unit.declarations)
      if (
        (unit.kind === 'module' && decl.exported) ||
        (decl.kind === 'design' && decl.checks.length)
      )
        roots.add(declarationKey(identity.key, decl.kind, decl.id));
    if (unit.kind === 'asset') {
      for (const alias of previewCameraAliases(unit.previews)) used.add(alias);
      const { preset } = unit.look;
      if (preset.kind === 'design') {
        used.add(preset.alias);
        const target = imports[preset.alias];
        if (target) roots.add(declarationKey(target, 'design', preset.design));
      }
    }
    for (const alias of collectUsedHookAliases(hooks)) used.add(alias);
    collectEquipment(file, hooks.meta, armorMetas, twoHanded);
  }
  return { roots, armorMetas, twoHanded };
};

const collectReachableSymbols = (
  hir: TypedAssetHir,
  roots: ReadonlySet<string>,
  { dependencies }: HirReferences,
): ReadonlySet<string> => {
  const seen = new Set([...roots, ...Object.keys(hir.assets)]);
  // A set visits the members added while it is walked.
  for (const key of seen) dependencies.get(key)?.forEach((target) => seen.add(target));
  return seen;
};

const reportUnusedInFile = (
  file: WorkspaceCompilationFile,
  isRoot: boolean,
  usedAliases: ReadonlySet<string>,
  reachable: ReadonlySet<string>,
  out: AssetDiagnostic[],
): void => {
  for (const imp of file.unit.imports) {
    if (!usedAliases.has(imp.alias))
      out.push(
        errorDiag(
          file.identity.path,
          imp.span,
          'asset.unused-import',
          `Import alias "${imp.alias}" ("${imp.path}") is unused; remove it or reference an exported declaration.`,
        ),
      );
  }
  for (const decl of file.unit.declarations) {
    if (reachable.has(declarationKey(file.identity.key, decl.kind, decl.id))) continue;
    if (isRoot && decl.kind !== 'asset')
      out.push(
        errorDiag(
          file.identity.path,
          decl.span,
          'asset.unused-declaration',
          `Declaration "${decl.id}" in asset entry "${file.identity.path}" is unused; remove it or move reusable declarations into a module.`,
        ),
      );
    else if (!isRoot && !decl.exported)
      out.push(
        errorDiag(
          file.identity.path,
          decl.span,
          'asset.unused-declaration',
          `Private declaration "${decl.id}" in module "${file.identity.path}" is unused; remove it or reference it from an exported declaration.`,
        ),
      );
  }
};

const checkAssetHygiene = (
  closure: WorkspaceCompilationClosure,
  files: readonly HookedFile[],
  hir: TypedAssetHir,
  references: HirReferences,
): readonly AssetDiagnostic[] => {
  const out: AssetDiagnostic[] = [];
  const index = indexHygieneReferences(files, hir, references);
  for (const asset of Object.values(hir.assets)) {
    const span = index.twoHanded.get(asset.symbol.modulePath);
    if (!span) continue;
    const rig = hir.skeletons[asset.skeleton.key]!.rig;
    if (!Object.values(rig.sockets).some((s) => s.contract.socketRole === 'support'))
      out.push(
        errorDiag(
          hir.modules[asset.symbol.modulePath]!.path,
          span,
          'asset.missing-support-target',
          'A two-handed weapon requires a support socket.',
        ),
      );
  }
  checkArmorContracts(closure, hir, index.armorMetas, out, (file, { symbol }) => {
    index.roots.add(symbol.key);
    const edge = closure.imports.find(
      (e) => e.importer.key === file && e.target.key === symbol.modulePath,
    );
    if (edge) references.aliases.get(file)?.add(edge.alias);
  });
  const reachable = collectReachableSymbols(hir, index.roots, references);
  for (const file of closure.files) {
    reportUnusedInFile(
      file,
      file.identity.key === closure.root.identity.key,
      references.aliases.get(file.identity.key)!,
      reachable,
      out,
    );
  }
  return out;
};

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
      readonly volumes: readonly PlacedVolumes[];
    }>
  | CompileAssetWorkspaceFailure;

type LoweringResult =
  | Readonly<{
      readonly ok: true;
      readonly model: CompiledModel;
      readonly telemetry: AssetAuthoringTelemetry;
      readonly volumes: readonly PlacedVolumes[];
    }>
  | Readonly<{ readonly ok: false; readonly result: CompileAssetWorkspaceFailure }>;

const collectAuthoringTelemetry = (
  plans: Parameters<typeof lowerIndexedAssetGeometry>[1],
  ir: InstantiatedAssetIr,
  rig: TypedRigContract,
  unit: WorkspaceEntryCompilation['closure']['root']['unit'],
  rigSockets: AssetAuthoringTelemetry['rigSockets'],
): AssetAuthoringTelemetry => {
  const textureTelemetry: Record<string, TextureAuthoringTelemetry> = Object.create(null);
  for (const plan of plans)
    if (plan.telemetry !== undefined) textureTelemetry[plan.texture.id] = plan.telemetry;
  return {
    ...(unit.kind === 'asset' && unit.waivers && { waivers: unit.waivers }),
    textures: textureTelemetry,
    rigContract: rig.symbol.name,
    sockets: ir.connections.map((c) => ({
      role: c.role,
      boneId: c.targetBoneId,
      fromPort: c.fromPort,
      toPort: c.toPort,
    })),
    anchors: Object.values(rig.anchors)
      .sort((a, b) => compareText(a.id, b.id))
      .map((a) => ({
        id: a.id,
        ...(a.role && { role: a.role }),
        jointId: a.joint,
        offset: a.offset,
      })),
    rigSockets,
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
  const files = closure.files.map((file) => ({ ...file, hooks: readHooks(file) }));
  const hygiene = checkAssetHygiene(closure, files, hir.hir, hir.references);
  if (hygiene.length > 0) return failWith(hygiene);
  const instantiated = instantiateAsset(hir.hir);
  if (!instantiated.ok) return failWith(instantiated.diagnostics);
  const volumes = placeComponentVolumes(files, hir.hir, instantiated.ir);
  if (volumes.issues.length > 0) return failWith(volumes.issues);
  const textures = lowerAssetTextures(hir.hir, instantiated.ir);
  if (!textures.ok) return failWith(textures.diagnostics);
  const rig = lowerAssetRigAndMotions(hir.hir, instantiated.ir);
  if (!rig.ok) return failWith(rig.diagnostics);
  const geometryIssues: AssetDiagnostic[] = [];
  const geometry = lowerIndexedAssetGeometry(
    instantiated.ir,
    textures.plans,
    hir.hir.skeletons[instantiated.ir.skeleton.key]!.rig,
    (path, span, code, message, hint, details) =>
      geometryIssues.push({
        ...declFailure(code, message, span, details),
        path,
        ...(hint && { hint }),
      }),
  );
  if (geometryIssues.length > 0) return failWith(geometryIssues);
  if (geometry === null) return failWith([geometryFailureDiagnostic(location)]);
  const slots = indexExpressionSlots(geometry.nodes);
  const exprDiagnostics = validateMotionExpressionRefs(instantiated.ir, slots);
  if (exprDiagnostics.length > 0) return failWith(exprDiagnostics);
  const expressions = planMotionExpressions(
    instantiated.ir.motionKeysUsed,
    slots,
    rig.animations,
    rig.expressionSpecsByClipId,
  );
  if (!expressions.ok) return failWith(expressions.diagnostics);
  const animations = pinDeathAnimationsToGround(rig.bones, geometry.nodes, rig.animations);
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
  const sockets = socketMetadata(
    finalized.model.scene,
    instantiated.ir,
    hir.hir.socketContracts,
    hir.hir.skeletons[instantiated.ir.skeleton.key]!.rig,
  );
  if (typeof sockets === 'string')
    return {
      ok: false,
      result: failWithDiagnostics([rootDiagnostic(location, 'asset.invalid-socket', sockets)]),
    };
  const { states } = instantiated.ir;
  const issue = spaceIssue(finalized.model.scene, animations, geometry.spaces, states);
  if (issue)
    return {
      ok: false,
      result: failWithDiagnostics([rootDiagnostic(location, 'asset.invalid-space', issue)]),
    };
  return {
    ok: true,
    model: states ? { ...finalized.model, states } : finalized.model,
    volumes: volumes.placed,
    telemetry: {
      ...(geometry.spaces.length ? { spaces: geometry.spaces } : {}),
      ...collectAuthoringTelemetry(
        textures.plans,
        instantiated.ir,
        hir.hir.skeletons[instantiated.ir.skeleton.key]!.rig,
        closure.root.unit,
        sockets,
      ),
    },
  };
};

const failClosed = <T>(
  code: string,
  message: string,
  run: () => T | CompileAssetWorkspaceFailure,
): T | CompileAssetWorkspaceFailure => {
  try {
    return run();
  } catch {
    return failWithDiagnostics([errorDiagnostic(code, message)]);
  }
};

const compileResolvedAssetWorkspaceEntryDetailed = (
  workspaceHash: Sha256Digest,
  resolved: WorkspaceEntryCompilation,
): CompileAssetWorkspaceDetailedResult =>
  failClosed('asset.compiler-failure', 'Asset compilation failed closed.', () => {
    const lowered = lowerClosure(resolved.closure);
    if (!lowered.ok) return lowered.result;
    return deepFreeze({
      ok: true as const,
      model: lowered.model,
      build: deepFreeze({
        packageName: resolved.build.packageName,
        entryName: resolved.build.entryName,
        path: resolved.build.entryPath,
        workspaceHash,
        closureHash: resolved.build.closureHash,
        buildKey: resolved.build.buildKey,
        compilerFingerprint: resolved.build.compilerFingerprint,
        productHash: sha256Digest(canonicalJsonString(lowered.model)) as Sha256Digest,
      }),
      telemetry: lowered.telemetry,
      volumes: lowered.volumes,
    });
  });

/** Internal compilation of one entry from an already validated, invocation-owned snapshot. */
export const compileAssetWorkspaceEntryFromSnapshot = (
  snapshot: WorkspaceCompilationSnapshot,
  selector: WorkspaceEntrySelector,
): CompileAssetWorkspaceEntryResult =>
  failClosed('asset.compiler-failure', 'Asset compilation failed closed.', () => {
    const resolved = resolveWorkspaceEntryCompilationFromSnapshot(snapshot, selector);
    if (!resolved.ok) return failWithDiagnostics(resolved.diagnostics);
    const result = compileResolvedAssetWorkspaceEntryDetailed(
      snapshot.workspaceHash,
      resolved.value,
    );
    return result.ok
      ? deepFreeze({ ok: true as const, model: result.model, build: result.build })
      : result;
  });

/** Compile one selected workspace entry through the complete hermetic pipeline. */
export const compileAssetWorkspaceEntry = (
  workspace: AuthoredAssetWorkspace,
  selector: WorkspaceEntrySelector,
  options: ResolveWorkspaceEntryOptions = {},
): CompileAssetWorkspaceEntryResult =>
  failClosed('asset.compiler-failure', 'Asset compilation failed closed.', () => {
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
      for (const item of values) {
        const key = [
          item.code,
          item.source?.packageName ?? '',
          item.source?.path ?? '',
          item.source?.start.offset ?? -1,
          item.source?.end.offset ?? -1,
          item.message,
        ].join('\u0000');
        if (emitted.has(key)) continue;
        emitted.add(key);
        diagnostics.push(item);
        if (diagnostics.length >= maxDiagnostics) return false;
      }
      return true;
    },
  };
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
  readAsset?: AssetSourceReader,
):
  | Readonly<{
      readonly ok: true;
      readonly workspace: AuthoredAssetWorkspace;
      readonly workspaceHash: Sha256Digest;
      readonly products: readonly CandidateProduct[];
    }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly WorkspaceDiagnostic[] }> =>
  failClosed('workspace.change.failure', 'Workspace change validation failed closed.', () => {
    const prepared = prepareCompilationSnapshot(input, {}, readAsset);
    if (!prepared.ok) return failWithDiagnostics(prepared.diagnostics);
    const snapshot = prepared.value;
    const sink = createDiagnosticSink(snapshot.limits.maxDiagnostics);
    const entries = resolveCompilationEntries(snapshot);
    if (!entries.ok) return failWithDiagnostics(entries.diagnostics);
    const products: CandidateProduct[] = [];
    const reachableModules = new Set<string>();
    for (const resolved of entries.value) {
      for (const node of resolved.build.nodes)
        if (node.kind === 'module') reachableModules.add(`${node.packageName}\u0000${node.path}`);
      const compiled = compileResolvedAssetWorkspaceEntryDetailed(snapshot.workspaceHash, resolved);
      if (!compiled.ok) {
        if (!sink.push(compiled.diagnostics)) break;
        continue;
      }
      const { packageName, entryName } = resolved.build;
      const rootUnit = resolved.closure.root.unit;
      const meta =
        rootUnit.kind === 'asset'
          ? {
              outputs: rootUnit.outputs,
              previews: rootUnit.previews,
              traits: rootUnit.traits,
              look: rootUnit.look,
            }
          : {
              outputs: [],
              previews: [],
              traits: DEFAULT_TRAITS,
              look: defaultLookBlock(rootUnit.span),
            };
      products.push({
        entry: { packageName, entryName },
        ...compiled,
        imports: rootUnit.imports,
        ...meta,
      });
    }
    if (sink.diagnostics.length < snapshot.limits.maxDiagnostics)
      reportOrphanModules(snapshot.workspace, reachableModules, sink);
    if (sink.diagnostics.length > 0) return failWithDiagnostics(sink.diagnostics);
    return deepFreeze({
      ok: true as const,
      workspace: snapshot.workspace,
      workspaceHash: snapshot.workspaceHash,
      products,
    });
  });
