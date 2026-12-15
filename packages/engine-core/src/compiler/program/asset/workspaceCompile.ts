import { DEFAULT_TRAITS, type AssetTraits } from '../../../project/program/syntax/schemas';
import { deepFreeze } from '../../../immutable';
import type { RawDeclaredOutput } from '../../../project/directory/declarations';
import { defaultLookBlock, type LookBlockSpec } from '../../../project/directory/lookDecl';
import type { RawDeclaredPreview } from '../../../project/directory/previewDecl';
import type { AuthoredAssetWorkspace, Sha256Digest } from '../../../project/workspace/contract';
import {
  errorDiagnostic,
  sortWorkspaceDiagnostics,
  type WorkspaceDiagnostic,
} from '../../../project/workspace/diagnostic';
import {
  prepareCompilationSnapshot,
  resolveCompilationEntries,
} from '../../../project/workspace/graph';
import type {
  WorkspaceEntryCompilation,
  WorkspaceCompilationSnapshot,
} from '../../../project/workspace/graph/visit';
import type { WorkspaceEntrySelector } from '../../../project/workspace/graph/contract';
import { joinLogicalPath } from '../../../project/workspace/path';
import {
  compileResolvedAssetWorkspaceEntryDetailed,
  type CompileAssetWorkspaceDetailedResult,
} from './compile';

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
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly WorkspaceDiagnostic[] }>;

const diagnosticKey = (item: WorkspaceDiagnostic): string =>
  [
    item.code,
    item.source?.packageName ?? '',
    item.source?.path ?? '',
    item.source?.start.offset ?? -1,
    item.source?.end.offset ?? -1,
    item.message,
  ].join('\u0000');

const failure = (diagnostics: readonly WorkspaceDiagnostic[]): CompileWorkspaceCandidateResult =>
  deepFreeze({
    ok: false as const,
    diagnostics: sortWorkspaceDiagnostics(diagnostics),
  });

/** Deduplicating diagnostic collector bounded by the workspace diagnostic budget. */
interface DiagnosticSink {
  readonly diagnostics: WorkspaceDiagnostic[];
  /** Adds unseen diagnostics; returns false once the budget is reached. */
  readonly push: (values: readonly WorkspaceDiagnostic[]) => boolean;
}

const createSink = (maxDiagnostics: number): DiagnosticSink => {
  const diagnostics: WorkspaceDiagnostic[] = [];
  const emitted = new Set<string>();
  const push = (values: readonly WorkspaceDiagnostic[]): boolean => {
    for (const value of values) {
      const key = diagnosticKey(value);
      if (emitted.has(key)) continue;
      emitted.add(key);
      diagnostics.push(value);
      if (diagnostics.length >= maxDiagnostics) return false;
    }
    return true;
  };
  return { diagnostics, push };
};

const recordReachableModules = (
  resolved: WorkspaceEntryCompilation,
  reachableModules: Set<string>,
): void => {
  for (const node of resolved.build.nodes)
    if (node.kind === 'module') reachableModules.add(`${node.packageName}\u0000${node.path}`);
};

interface EntryRun {
  readonly reachableModules: ReadonlySet<string>;
  readonly products: CandidateProduct[];
}

const compiledProduct = (
  selector: WorkspaceEntrySelector,
  resolved: WorkspaceEntryCompilation,
  compiled: Extract<CompileAssetWorkspaceDetailedResult, { readonly ok: true }>,
): CandidateProduct => {
  const rootUnit = resolved.closure.root.unit;
  return {
    entry: selector,
    ...compiled,
    outputs: rootUnit.kind === 'asset' ? rootUnit.outputs : [],
    imports: rootUnit.imports,
    previews: rootUnit.kind === 'asset' ? rootUnit.previews : [],
    traits: rootUnit.kind === 'asset' ? rootUnit.traits : DEFAULT_TRAITS,
    look: rootUnit.kind === 'asset' ? rootUnit.look : defaultLookBlock(rootUnit.span),
  };
};

/** Compiles every entry in stable order, stopping once the diagnostic budget is reached. */
const compileEntries = (
  entries: readonly WorkspaceEntryCompilation[],
  snapshot: WorkspaceCompilationSnapshot,
  sink: DiagnosticSink,
): EntryRun => {
  const products: CandidateProduct[] = [];
  const reachableModules = new Set<string>();
  for (const resolved of entries) {
    const { packageName, entryName } = resolved.build;
    recordReachableModules(resolved, reachableModules);
    const compiled = compileResolvedAssetWorkspaceEntryDetailed(snapshot.workspaceHash, resolved);
    if (!compiled.ok && !sink.push(compiled.diagnostics)) break;
    if (compiled.ok) {
      products.push(compiledProduct({ packageName, entryName }, resolved, compiled));
    }
  }
  return { reachableModules, products };
};

/** Reports declared modules no entry reaches, stopping once the budget is reached. */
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
      const orphan = errorDiagnostic(
        'workspace.module.orphan',
        `Declared module "${pkg.name}:${module.subpath}" is unreachable from every asset entry.`,
      );
      if (!sink.push([orphan])) return;
    }
  }
};

const compileSnapshot = (
  snapshot: WorkspaceCompilationSnapshot,
): CompileWorkspaceCandidateResult => {
  const {
    workspace,
    workspaceHash,
    limits: { maxDiagnostics },
  } = snapshot;
  const sink = createSink(maxDiagnostics);
  const entries = resolveCompilationEntries(snapshot);
  if (!entries.ok) return failure(entries.diagnostics);
  const run = compileEntries(entries.value, snapshot, sink);
  if (sink.diagnostics.length < maxDiagnostics)
    reportOrphanModules(workspace, run.reachableModules, sink);
  if (sink.diagnostics.length > 0) return failure(sink.diagnostics);
  return deepFreeze({ ok: true as const, workspace, workspaceHash, products: run.products });
};

/** Validate every entry and module using one invocation-owned parser snapshot. */
export const compileWorkspaceCandidate = (
  input: AuthoredAssetWorkspace,
): CompileWorkspaceCandidateResult => {
  try {
    const prepared = prepareCompilationSnapshot(input);
    if (!prepared.ok) return failure(prepared.diagnostics);
    return compileSnapshot(prepared.value);
  } catch {
    return failure([
      errorDiagnostic('workspace.change.failure', 'Workspace change validation failed closed.'),
    ]);
  }
};
