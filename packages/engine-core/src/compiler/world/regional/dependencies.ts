/**
 * What a world entry reaches, from sources only; no layout runs. Every file follows its imports,
 * and a pack file also the sources of all its exports, unplaced ones included. A change inside
 * changes the digest; a change anywhere else, or to a preview of the entry, does not.
 */
import { compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../../canonicalJson';
import { resolveWorkspaceImport } from '../../../project/directory/closure';
import type { DirectoryWorkspace } from '../../../project/directory/contract';
import { extractSourceImports } from '../../../project/stdlib/resolve';
import { worldGeometrySource, type WorldIntent } from '../../../project/world/intent';
import { sha256Digest } from '../../../provenance/digest';
import { RegionalFailure, type RegionalPack } from './types';

interface DependencyInput {
  readonly intent: WorldIntent;
  readonly packs: readonly RegionalPack[];
  readonly packages: DirectoryWorkspace['packages'];
  readonly readSource: (path: string) => string | undefined;
}

export const collectWorldDependencies = (
  input: DependencyInput,
  /** `sources`: sorted logical paths. */
): { readonly sources: readonly string[]; readonly digest: string } => {
  const { intent, packs, packages, readSource } = input;
  const hashes = new Map<string, string>();
  const queue: [path: string, owner: string][] = [[intent.sourcePath, intent.sourcePath]];
  // The queue grows while it is walked.
  for (const [path, owner] of queue) {
    if (hashes.has(path)) continue;
    const source = readSource(path);
    if (source === undefined) {
      const message = `"${owner}" needs "${path}", which is missing.`;
      const span = path === intent.water?.path ? intent.water.span : intent.span;
      throw new RegionalFailure({ code: 'world.missing-source', message, span });
    }
    const entry = path === intent.sourcePath;
    hashes.set(path, sha256Digest(entry ? worldGeometrySource(source) : source));
    // Read from the tokens: every kind of file declares its imports the same way.
    for (const specifier of extractSourceImports(source)) {
      const next = resolveWorkspaceImport(packages, path, specifier);
      queue.push([next ?? specifier, path]);
    }
    const pack = packs.find((entry) => entry.module.path === path);
    for (const content of Object.values(pack?.content ?? {})) {
      for (const next of content.sources) queue.push([next, path]);
    }
  }
  const sources = [...hashes.keys()].sort(compareText);
  const digest = sha256Digest(
    canonicalJsonString(sources.map((path) => [path, hashes.get(path)!])),
  );
  return { sources, digest };
};
