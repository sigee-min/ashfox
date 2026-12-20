import { compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../../canonicalJson';
import { sha256Digest } from '../../../provenance/digest';

import {
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  type AuthoredAssetWorkspace,
  type Sha256Digest,
  type WorkspaceFile,
} from '../contract';
import {
  errorDiagnostic,
  errorMessage,
  type SourceRef,
  type WorkspaceReadResult,
} from '../diagnostic';
import {
  computeEntryBuildKey,
  computeModuleInterfaceHash,
  computeSourceContentHash,
} from '../hash';
import {
  checkTraversalLimits,
  type ImportTraversal,
  orderedImports,
  resolveTraversalEdge,
  traversalSource,
  type ParsedState,
  keyFor,
  parseWorkspaceSource,
  qualified,
  sourceKey,
  type WorkspaceSourceParseCache,
} from '../graphSource';
import { createWorkspaceCompilationClosure, type WorkspaceCompilationClosure } from '../closure';
import {
  indexWorkspacePbrAssets,
  projectPbrAssetDigests,
  type WorkspacePbrAsset,
} from '../pbrAssets';
import { resolveAssetRef } from './resolve';
import type {
  NodeRef,
  PackageIndex,
  WorkspaceEntryBuild,
  WorkspaceEntrySelector,
  WorkspaceGraphEdge,
  WorkspaceGraphNode,
} from './contract';
import type { WorkspaceLimits } from '../limits';

export interface WorkspaceCompilationSnapshot {
  readonly workspace: AuthoredAssetWorkspace;
  readonly workspaceHash: Sha256Digest;
  readonly limits: WorkspaceLimits;
  readonly indexes: ReadonlyMap<string, PackageIndex>;
  readonly cache: WorkspaceSourceParseCache;
}

/** Internal graph result consumed by the semantic compiler boundary. */
export interface WorkspaceEntryCompilation {
  readonly build: WorkspaceEntryBuild;
  readonly closure: WorkspaceCompilationClosure;
}

export interface EntryGraphContext extends ImportTraversal {
  readonly importEdges: WorkspaceGraphEdge[];
  readonly nodes: WorkspaceGraphNode[];
  readonly visited: Map<string, WorkspaceGraphNode>;
}

const closureProjection = (
  entry: NodeRef,
  nodes: readonly WorkspaceGraphNode[],
  edges: readonly WorkspaceGraphEdge[],
  assets?: readonly WorkspacePbrAsset[],
): unknown => ({
  format: 'ashfox-entry-closure',
  version: 1,
  entry: {
    packageName: entry.packageName,
    name: entry.name,
    path: entry.path,
    contentHash: nodes.find(
      (node) => node.packageName === entry.packageName && node.path === entry.path,
    )?.contentHash,
  },
  nodes: [...nodes]
    .sort((a, b) => compareText(a.packageName, b.packageName) || compareText(a.path, b.path))
    .map((node) => ({
      kind: node.kind,
      packageName: node.packageName,
      name: node.name,
      path: node.path,
      contentHash: node.contentHash,
      interfaceHash: node.interfaceHash,
    })),
  edges: [...edges]
    .sort(
      (a, b) =>
        compareText(a.from, b.from) ||
        compareText(a.to, b.to) ||
        compareText(a.specifier, b.specifier),
    )
    .map((edge) => ({
      from: edge.from,
      to: edge.to,
      packageName: edge.packageName,
      specifier: edge.specifier,
      alias: edge.alias,
    })),
  ...(assets?.length ? { assets: projectPbrAssetDigests(assets) } : {}),
});

const buildVisitedNode = (
  ref: NodeRef,
  source: WorkspaceFile,
  abi: ParsedState['abi'],
  localEdges: readonly WorkspaceGraphEdge[],
  visited: ReadonlyMap<string, WorkspaceGraphNode>,
): WorkspaceGraphNode => {
  const depHashes = localEdges
    .map(
      (edge) =>
        visited.get(keyFor(edge.packageName, edge.to.slice(edge.packageName.length + 1)))
          ?.interfaceHash,
    )
    .filter((hash): hash is Sha256Digest => hash !== null && hash !== undefined);
  const interfaceHash =
    ref.kind === 'entry'
      ? null
      : computeModuleInterfaceHash(ref.packageName, ref.name, abi, depHashes);
  return Object.freeze({
    kind: ref.kind,
    packageName: ref.packageName,
    name: ref.name,
    path: ref.path,
    contentHash: computeSourceContentHash(source.source),
    interfaceHash,
    imports: Object.freeze(localEdges),
  });
};

/** Traverses and validates one entry closure graph in deterministic import order. */
export const visitEntryNode = (
  context: EntryGraphContext,
  ref: NodeRef,
  offendingSource?: SourceRef,
): boolean => {
  const key = sourceKey(ref);
  const { diagnostics, nodes, visited, visiting, limits, indexes, cache } = context;
  if (visited.has(key)) return true;
  if (!checkTraversalLimits(context, ref, key, offendingSource)) return false;
  const pkg = indexes.get(ref.packageName);
  const source = traversalSource(context, ref, pkg);
  if (!pkg || !source) return false;
  const state = parseWorkspaceSource(indexes, ref, cache, diagnostics, limits);
  if (!state) return false;
  const from = qualified(ref.packageName, ref.path);
  visiting.set(key, from);
  const localEdges: WorkspaceGraphEdge[] = [];
  const aliases = new Set<string>();
  try {
    for (const record of orderedImports(ref, state, indexes)) {
      const target = resolveTraversalEdge(context, ref, pkg, record, aliases);
      if (!target) return false;
      const edge = Object.freeze({
        from,
        to: qualified(target.packageName, target.path),
        packageName: target.packageName,
        specifier: record.specifier,
        alias: record.alias,
        source: record.source,
      });
      localEdges.push(edge);
      context.importEdges.push(edge);
      if (!visitEntryNode(context, target, record.source)) return false;
    }
  } finally {
    visiting.delete(key);
  }
  const node = buildVisitedNode(ref, source, state.abi, localEdges, visited);
  visited.set(key, node);
  nodes.push(node);
  return true;
};

/** Seals closure hash, build key, and semantic compilation closure for a traversed entry. */
export const finalizeEntryCompilation = (
  snapshot: WorkspaceCompilationSnapshot,
  selector: WorkspaceEntrySelector,
  root: NodeRef,
  entryPath: string,
  nodes: readonly WorkspaceGraphNode[],
  importEdges: readonly WorkspaceGraphEdge[],
): WorkspaceReadResult<WorkspaceEntryCompilation> => {
  const assetsByPath = indexWorkspacePbrAssets(snapshot.workspace.assets);
  const referencedMap = new Map<string, WorkspacePbrAsset>();
  for (const node of nodes) {
    const state = snapshot.cache.states.get(keyFor(node.packageName, node.path));
    if (!state?.assetRefs.length) continue;
    const pkgRoot = snapshot.indexes.get(node.packageName)?.view.root ?? '';
    for (const refItem of state.assetRefs) {
      const resolved = resolveAssetRef(
        node.path,
        refItem.path,
        pkgRoot,
        assetsByPath,
        refItem.source,
      );
      if ('severity' in resolved) {
        return { ok: false, diagnostics: Object.freeze([resolved]) };
      }
      referencedMap.set(resolved.path, resolved);
    }
  }
  const referencedAssets = [...referencedMap.values()].sort((a, b) => compareText(a.path, b.path));
  const closureHash = sha256Digest(
    canonicalJsonString(closureProjection(root, nodes, importEdges, referencedAssets)),
  ) as Sha256Digest;
  const buildKey = computeEntryBuildKey(closureHash);
  const build = Object.freeze({
    packageName: selector.packageName,
    entryName: selector.entryName,
    entryPath,
    closureHash,
    buildKey,
    compilerFingerprint: ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
    nodes: Object.freeze(nodes),
    edges: Object.freeze(importEdges),
  });
  try {
    const closure = createWorkspaceCompilationClosure(
      root,
      // Implicit dependency edges attest the build, but introduce no lexical symbols.
      { ...build, edges: build.edges.filter((edge) => edge.alias !== null) },
      snapshot.cache.states,
      snapshot.indexes,
      referencedAssets,
    );
    return { ok: true, value: Object.freeze({ build, closure }) };
  } catch (error) {
    return {
      ok: false,
      diagnostics: Object.freeze([
        errorDiagnostic(
          'workspace.closure.invalid',
          errorMessage(error, 'Selected workspace closure is invalid.'),
        ),
      ]),
    };
  }
};
