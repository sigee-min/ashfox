import type { AssetSourceUnit } from '../program/asset/contract';

import type { SourceRef } from './diagnostic';
import { keyFor, qualified, type ParsedState } from './graphSource';
import type { NodeRef, PackageIndex, WorkspaceEntryBuild } from './graph/contract';

interface WorkspaceSourceIdentity {
  readonly key: string;
  readonly packageName: string;
  readonly path: string;
}

export interface WorkspaceCompilationFile {
  readonly identity: WorkspaceSourceIdentity;
  readonly source: string;
  readonly unit: AssetSourceUnit;
}

interface WorkspaceCompilationImportEdge {
  readonly importer: WorkspaceSourceIdentity;
  readonly alias: string;
  readonly target: WorkspaceSourceIdentity;
  readonly source: SourceRef;
}

export interface WorkspaceCompilationClosure {
  readonly root: WorkspaceCompilationFile;
  readonly files: readonly WorkspaceCompilationFile[];
  readonly imports: readonly WorkspaceCompilationImportEdge[];
  readonly build: WorkspaceEntryBuild;
}

/** The parsed sources and lexical imports of a traversed entry; the traversal has checked both. */
export const createWorkspaceCompilationClosure = (
  root: NodeRef,
  build: WorkspaceEntryBuild,
  states: ReadonlyMap<string, ParsedState>,
  indexes: ReadonlyMap<string, PackageIndex>,
): WorkspaceCompilationClosure => {
  const files = new Map(
    build.nodes.map(({ packageName, path }) => {
      const { instanceKey, filesByPath } = indexes.get(packageName)!;
      const key = [packageName, instanceKey, path].join('\u0000');
      const file: WorkspaceCompilationFile = {
        identity: { key, packageName, path },
        source: filesByPath.get(path)!.source,
        unit: states.get(keyFor(packageName, path))!.unit,
      };
      return [qualified(packageName, path), file] as const;
    }),
  );
  return {
    root: files.get(qualified(root.packageName, root.path))!,
    files: [...files.values()],
    // Implicit dependency edges attest the build, but introduce no lexical symbols.
    imports: build.edges.flatMap(({ from, to, alias, source }) =>
      alias === null
        ? []
        : [{ importer: files.get(from)!.identity, alias, target: files.get(to)!.identity, source }],
    ),
    build,
  };
};
