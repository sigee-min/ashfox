import { compareText } from '@ashfox/internal-contracts';
import type { AssetSourceUnit } from '../program/asset/contract';

import type { Sha256Digest, WorkspaceFile } from './contract';
import type { SourceRef } from './diagnostic';
import { indexWorkspacePbrAssets, type WorkspacePbrAsset } from './pbrAssets';
import { canonicalJsonString } from '../../canonicalJson';
import { sha256Digest } from '../../provenance/digest';
import { keyFor, qualified, sourceKey, type ParsedState } from './graphSource';
import type {
  NodeRef,
  PackageIndex,
  WorkspaceEntryBuild,
  WorkspaceGraphEdge,
  WorkspaceGraphNode,
} from './graph/contract';

interface WorkspaceSourceIdentity {
  readonly key: string;
  readonly packageName: string;
  readonly packageInstanceKey: Sha256Digest;
  readonly path: string;
  readonly unitName: string;
}

export interface WorkspaceCompilationFile {
  readonly identity: WorkspaceSourceIdentity;
  readonly source: string;
  readonly unit: AssetSourceUnit;
  readonly exportedNames: readonly string[];
}

interface WorkspaceCompilationImportEdge {
  readonly key: string;
  readonly importer: WorkspaceSourceIdentity;
  readonly alias: string;
  readonly target: WorkspaceSourceIdentity;
  readonly specifier: string;
  readonly source: SourceRef;
}

interface WorkspaceSelectedEntryBuildIdentity {
  readonly packageName: string;
  readonly entryName: string;
  readonly path: string;
  readonly closureHash: Sha256Digest;
  readonly buildKey: Sha256Digest;
  readonly compilerFingerprint: string;
}

export interface WorkspaceCompilationClosure {
  readonly root: WorkspaceCompilationFile;
  readonly files: readonly WorkspaceCompilationFile[];
  readonly imports: readonly WorkspaceCompilationImportEdge[];
  readonly build: WorkspaceSelectedEntryBuildIdentity;
  readonly assets?: readonly WorkspacePbrAsset[];
}

const sourceForNode = (
  node: WorkspaceGraphNode,
  states: ReadonlyMap<string, ParsedState>,
  indexes: ReadonlyMap<string, PackageIndex>,
  pkgKeys: Map<string, Sha256Digest>,
): WorkspaceCompilationFile => {
  const pkg = indexes.get(node.packageName);
  const state = states.get(keyFor(node.packageName, node.path));
  const source: WorkspaceFile | undefined = pkg?.filesByPath.get(node.path);
  if (pkg === undefined || state === undefined || source === undefined) {
    throw new TypeError(
      `Workspace closure source is unavailable: ${qualified(node.packageName, node.path)}.`,
    );
  }
  let instanceKey = pkgKeys.get(node.packageName);
  if (instanceKey === undefined) {
    instanceKey = sha256Digest(
      canonicalJsonString({
        format: 'ashfox-workspace-package-instance',
        version: 1,
        name: pkg.view.name,
      }),
    ) as Sha256Digest;
    pkgKeys.set(node.packageName, instanceKey);
  }
  const identity: WorkspaceSourceIdentity = Object.freeze({
    key: [node.packageName, instanceKey, node.path].join('\u0000'),
    packageName: node.packageName,
    packageInstanceKey: instanceKey,
    path: node.path,
    unitName: state.unit.id,
  });
  return Object.freeze({
    identity,
    source: source.source,
    unit: state.unit,
    exportedNames: Object.freeze(
      state.unit.declarations
        .filter((d) => d.exported)
        .map((d) => d.id)
        .sort(compareText),
    ),
  });
};

/** Builds closure records from the already resolved graph and parsed states. */
export const createWorkspaceCompilationClosure = (
  root: NodeRef,
  build: WorkspaceEntryBuild,
  states: ReadonlyMap<string, ParsedState>,
  indexes: ReadonlyMap<string, PackageIndex>,
  workspaceAssets?: readonly WorkspacePbrAsset[],
): WorkspaceCompilationClosure => {
  const pkgKeys = new Map<string, Sha256Digest>();
  const files = Object.freeze(
    build.nodes.map((node) => sourceForNode(node, states, indexes, pkgKeys)),
  );
  const filesByQualified = new Map(
    files.map((file) => [qualified(file.identity.packageName, file.identity.path), file]),
  );
  const rootFile = filesByQualified.get(qualified(root.packageName, root.path));
  if (
    rootFile === undefined ||
    root.kind !== 'entry' ||
    sourceKey(root) !== keyFor(rootFile.identity.packageName, rootFile.identity.path)
  ) {
    throw new TypeError('Workspace closure root is not the selected entry source.');
  }
  const edgeKeys = new Set<string>();
  const imports = Object.freeze(
    build.edges.map((edge: WorkspaceGraphEdge) => {
      const importer = filesByQualified.get(edge.from);
      const target = filesByQualified.get(edge.to);
      if (importer === undefined || target === undefined || edge.alias === null) {
        throw new TypeError('Workspace closure contains an unresolved import edge.');
      }
      const key = `${importer.identity.key}\u0000${edge.alias}`;
      if (edgeKeys.has(key))
        throw new TypeError(`Workspace closure repeats import edge key: ${key}.`);
      edgeKeys.add(key);
      return Object.freeze({
        key,
        importer: importer.identity,
        alias: edge.alias,
        target: target.identity,
        specifier: edge.specifier,
        source: edge.source,
      });
    }),
  );
  const assets = workspaceAssets?.length
    ? Object.freeze(
        [...indexWorkspacePbrAssets(workspaceAssets).values()].sort((a, b) =>
          compareText(a.path, b.path),
        ),
      )
    : undefined;
  return Object.freeze({
    root: rootFile,
    files,
    imports,
    build: Object.freeze({
      packageName: build.packageName,
      entryName: build.entryName,
      path: build.entryPath,
      closureHash: build.closureHash,
      buildKey: build.buildKey,
      compilerFingerprint: build.compilerFingerprint,
    }),
    ...(assets ? { assets } : {}),
  });
};
