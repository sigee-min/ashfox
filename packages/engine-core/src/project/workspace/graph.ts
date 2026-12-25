import { computeWorkspaceHash } from './hash';
import {
  localWorkspace,
  inputDiagnostic,
  isEntryIdentifier,
  type AuthoredAssetWorkspace,
} from './contract';
import { hasExactContractKeys, isClosedContractRecord } from '@ashfox/internal-contracts';

import {
  errorDiagnostic,
  errorMessage,
  sortWorkspaceDiagnostics,
  type WorkspaceDiagnostic,
  type WorkspaceReadResult,
} from './diagnostic';
import { withWorkspaceLimits, type WorkspaceLimits, type WorkspaceLimitsOverride } from './limits';
import {
  createWorkspaceSourceParseCache,
  type AssetSourceReader,
  makeIndexes,
  parseWorkspaceSource,
  parseWorkspaceSources,
  validateDeclaredModuleImports,
} from './graphSource';
import {
  finalizeEntryCompilation,
  visitEntryNode,
  type EntryGraphContext,
  type WorkspaceCompilationSnapshot,
  type WorkspaceEntryCompilation,
} from './graph/visit';
import type { NodeRef, WorkspaceEntrySelector, WorkspaceGraphNode } from './graph/contract';

export interface ResolveWorkspaceEntryOptions {
  readonly limits?: WorkspaceLimitsOverride;
}

const failure = <T>(diagnostics: readonly WorkspaceDiagnostic[]): WorkspaceReadResult<T> => ({
  ok: false,
  diagnostics: Object.freeze(sortWorkspaceDiagnostics([...diagnostics])),
});

export const prepareCompilationSnapshot = (
  input: unknown,
  options: ResolveWorkspaceEntryOptions = {},
  readAsset?: AssetSourceReader,
): WorkspaceReadResult<WorkspaceCompilationSnapshot> => {
  let limits: WorkspaceLimits;
  try {
    limits = withWorkspaceLimits(options.limits);
  } catch (error) {
    return failure([
      errorDiagnostic(
        'workspace.budget.invalid',
        errorMessage(error, 'Workspace limits are invalid.'),
      ),
    ]);
  }
  try {
    const workspace = localWorkspace(input, limits);
    const indexes = makeIndexes(workspace);
    const cache = createWorkspaceSourceParseCache(readAsset);
    const workspaceHash = computeWorkspaceHash(workspace);
    return { ok: true, value: Object.freeze({ workspace, workspaceHash, limits, indexes, cache }) };
  } catch (error) {
    return failure([inputDiagnostic(error)]);
  }
};

const diagnosticKey = (item: WorkspaceDiagnostic): string =>
  item.source === undefined
    ? [item.code, item.message].join('\u0000')
    : [
        item.code,
        item.source.packageName ?? '',
        item.source.path,
        item.source.start.offset,
        item.source.end.offset,
      ].join('\u0000');

const isValidSelector = (selector: WorkspaceEntrySelector): boolean =>
  isClosedContractRecord(selector) &&
  hasExactContractKeys(selector, new Set(['packageName', 'entryName'])) &&
  typeof selector.packageName === 'string' &&
  isEntryIdentifier(selector.entryName) &&
  selector.packageName.length > 0 &&
  selector.packageName.trim() === selector.packageName;

const resolveEntryRoot = (
  snapshot: WorkspaceCompilationSnapshot,
  selector: WorkspaceEntrySelector,
): WorkspaceReadResult<{ readonly root: NodeRef; readonly entryPath: string }> => {
  if (!isValidSelector(selector)) {
    return failure([
      errorDiagnostic(
        'workspace.entry.selector',
        'Entry selection must contain a packageName and ASCII entryName.',
      ),
    ]);
  }
  const rootPackage = snapshot.indexes.get(selector.packageName);
  if (rootPackage === undefined) {
    return failure([
      errorDiagnostic(
        'workspace.entry.package_missing',
        `Package is not present: ${selector.packageName}.`,
      ),
    ]);
  }
  const entryPath = rootPackage.entriesByName.get(selector.entryName);
  if (entryPath === undefined) {
    return failure([
      errorDiagnostic(
        'workspace.entry.missing',
        `Entry is not declared: ${selector.packageName}:${selector.entryName}.`,
      ),
    ]);
  }
  const root: NodeRef = {
    kind: 'entry',
    packageName: selector.packageName,
    name: selector.entryName,
    path: entryPath,
  };
  if (rootPackage.filesByPath.get(root.path) === undefined) {
    return failure([
      errorDiagnostic(
        'workspace.entry.source_missing',
        `Entry source is unavailable: ${entryPath}.`,
      ),
    ]);
  }
  return { ok: true, value: { root, entryPath } };
};

export const resolveWorkspaceEntryCompilationFromSnapshot = (
  snapshot: WorkspaceCompilationSnapshot,
  selector: WorkspaceEntrySelector,
): WorkspaceReadResult<WorkspaceEntryCompilation> => {
  const entry = resolveEntryRoot(snapshot, selector);
  if (!entry.ok) return entry;
  const { root, entryPath } = entry.value;
  const diagnostics: WorkspaceDiagnostic[] = [];
  const rootState = parseWorkspaceSource(
    snapshot.indexes,
    root,
    snapshot.cache,
    diagnostics,
    snapshot.limits,
  );
  if (rootState === undefined) return failure(diagnostics);
  if (rootState.unit.id !== selector.entryName) {
    return failure([
      errorDiagnostic(
        'workspace.entry.identity',
        `Manifest entry ${selector.entryName} does not match the root asset unit ${rootState.unit.id}.`,
      ),
    ]);
  }
  const context: EntryGraphContext = {
    ...snapshot,
    diagnostics,
    importEdges: [],
    nodes: [],
    visited: new Map<string, WorkspaceGraphNode>(),
    visiting: new Map(),
    edgeCount: 0,
  };
  if (!visitEntryNode(context, root) || diagnostics.length > 0) return failure(diagnostics);
  return finalizeEntryCompilation(
    snapshot,
    selector,
    root,
    entryPath,
    context.nodes,
    context.importEdges,
  );
};

export const resolveWorkspaceEntryCompilation = (
  input: AuthoredAssetWorkspace,
  selector: WorkspaceEntrySelector,
  options: ResolveWorkspaceEntryOptions = {},
): WorkspaceReadResult<WorkspaceEntryCompilation> => {
  const prepared = prepareCompilationSnapshot(input, options);
  if (!prepared.ok) return prepared;
  return resolveWorkspaceEntryCompilationFromSnapshot(prepared.value, selector);
};

// Preserve declaration order from ingress and reuse each resolved closure during lowering.
export const resolveCompilationEntries = (
  snapshot: WorkspaceCompilationSnapshot,
): WorkspaceReadResult<readonly WorkspaceEntryCompilation[]> => {
  const { limits, indexes, cache } = snapshot;
  const diagnostics: WorkspaceDiagnostic[] = [];
  if (!parseWorkspaceSources(indexes, diagnostics, limits, cache)) return failure(diagnostics);
  validateDeclaredModuleImports(indexes, cache, diagnostics, limits);
  if (diagnostics.length >= limits.maxDiagnostics) return failure(diagnostics);
  const emitted = new Set(diagnostics.map(diagnosticKey));
  const entries: WorkspaceEntryCompilation[] = [];
  const selectors = snapshot.workspace.manifest.packages.flatMap((pkg) =>
    pkg.manifest.entries.map((entry) => ({ packageName: pkg.name, entryName: entry.name })),
  );
  for (const selector of selectors) {
    const result = resolveWorkspaceEntryCompilationFromSnapshot(snapshot, selector);
    if (result.ok) {
      entries.push(result.value);
      continue;
    }
    for (const diagnostic of result.diagnostics) {
      const key = diagnosticKey(diagnostic);
      if (emitted.has(key)) continue;
      emitted.add(key);
      diagnostics.push(diagnostic);
      if (diagnostics.length >= limits.maxDiagnostics) return failure(diagnostics);
    }
  }
  return diagnostics.length ? failure(diagnostics) : { ok: true, value: entries };
};
