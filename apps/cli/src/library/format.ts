import type { VirtualLibrarySearchMatch, VirtualModuleDescription } from '@ashfox/engine-core';

export interface LibraryModuleSummary {
  readonly module: string;
  readonly specifier: string;
  readonly domain: string;
  readonly category: string;
  readonly unitId: string;
  readonly exports: readonly string[];
  readonly params: readonly string[];
}

export interface LibraryModuleDetail extends LibraryModuleSummary {
  readonly logicalPath: string;
  readonly imports: readonly string[];
  readonly detailedExports: VirtualModuleDescription['exports'];
  readonly detailedParams: VirtualModuleDescription['params'];
  readonly source: string;
}

export interface LibraryCatalogUsedBy {
  readonly workspace: string;
  readonly packageName: string;
  readonly entryName: string;
  readonly sourcePath: string;
}

export interface LibraryCatalogEntry extends LibraryModuleDetail {
  readonly usedBy: readonly LibraryCatalogUsedBy[];
}

interface LibrarySearchMatchSummary extends LibraryModuleSummary {
  readonly namespace: string;
  readonly score: number;
  readonly matchedExports: readonly string[];
  readonly matchedKeywords: readonly string[];
}

interface LibraryNamespaceSummary {
  readonly namespace: string;
  readonly moduleCount: number;
  readonly domains: readonly string[];
}

type ModuleSummarySource = Pick<
  VirtualModuleDescription,
  'id' | 'specifier' | 'domain' | 'category' | 'unitId' | 'exports' | 'params'
>;

export const toModuleSummary = (desc: ModuleSummarySource): LibraryModuleSummary => ({
  module: desc.id,
  specifier: desc.specifier,
  domain: desc.domain,
  category: desc.category,
  unitId: desc.unitId,
  exports: desc.exports.map((e) => e.name),
  params: desc.params.map((p) => p.name),
});

export const toModuleDetail = (desc: VirtualModuleDescription): LibraryModuleDetail => ({
  ...toModuleSummary(desc),
  logicalPath: desc.logicalPath,
  imports: desc.imports,
  detailedExports: desc.exports,
  detailedParams: desc.params,
  source: desc.source,
});

export const toSearchMatchSummary = (
  match: VirtualLibrarySearchMatch,
): LibrarySearchMatchSummary => {
  // Preserve the released search property order without projecting any field twice.
  const { module, specifier, exports, params, ...identity } = toModuleSummary(match);
  return {
    module,
    specifier,
    namespace: match.namespace,
    ...identity,
    score: match.score,
    exports,
    params,
    matchedExports: match.matchedExports,
    matchedKeywords: match.matchedKeywords,
  };
};

export const formatNamespacesText = (namespaces: readonly LibraryNamespaceSummary[]): string => {
  const lines = [
    'Ashfox Libraries:',
    '',
    ...namespaces.map(
      (ns) =>
        `  ${ns.namespace.padEnd(8)} ${String(ns.moduleCount).padStart(3)} modules  (${ns.domains.join(', ')})`,
    ),
    '',
    'Run: ashfox library <namespace> list [prefix] [--json]',
    '',
  ];
  return lines.join('\n');
};

export const formatModuleListText = (
  namespace: string,
  modules: readonly LibraryModuleSummary[],
): string => {
  if (modules.length === 0) {
    return `No modules found in namespace "${namespace}".\n`;
  }
  const width = Math.max(...modules.map((m) => m.module.length), 16);
  const lines = [
    `Ashfox Library "${namespace}" (${modules.length} modules):`,
    '',
    ...modules.map((m) => {
      const meta = m.exports.length > 0 ? `exports: ${m.exports.join(', ')}` : 'module';
      return `  ${m.module.padEnd(width + 2)}${meta}`;
    }),
    '',
    `Run: ashfox library ${namespace} show <module> | eject <module>`,
    '',
  ];
  return lines.join('\n');
};

/** Lists only the modules referenced by the requested workspaces. */
export const formatWorkspaceImports = (modules: readonly LibraryCatalogEntry[]): string => {
  const lines: string[] = [];
  for (const entry of modules) {
    if (!entry.usedBy.length) continue;
    lines.push(entry.specifier);
    for (const ref of entry.usedBy) {
      lines.push(`  ${ref.packageName}/${ref.entryName}  ${ref.sourcePath}  (${ref.workspace})`);
    }
  }
  return lines.length
    ? `\nWorkspace imports:\n${lines.join('\n')}\n`
    : '\nNo standard-library modules are used by the requested workspaces.\n';
};

export const formatSearchResultsText = (
  query: string,
  matches: readonly LibrarySearchMatchSummary[],
  totalMatches: number,
  namespace?: string,
): string => {
  if (matches.length === 0) {
    const scope = namespace ? ` in namespace "${namespace}"` : '';
    return `No modules matched "${query}"${scope}.\n`;
  }
  const width = Math.max(...matches.map((m) => m.module.length), 16);
  const nsLabel = namespace ?? matches[0]!.namespace;
  const countLabel =
    totalMatches > matches.length ? `${matches.length} of ${totalMatches}` : `${matches.length}`;
  const lines = [
    `Ashfox Library Search "${query}" (${countLabel} matches):`,
    '',
    ...matches.map((m) => {
      const expText =
        m.matchedExports.length > 0
          ? `matched exports: ${m.matchedExports.join(', ')}`
          : m.exports.length > 0
            ? `exports: ${m.exports.slice(0, 4).join(', ')}`
            : 'module';
      return `  ${m.module.padEnd(width + 2)}[${m.domain} · ${m.score}]  ${expText}`;
    }),
    '',
    `Run: ashfox library ${nsLabel} show <module> | eject <module>`,
    '',
  ];
  return lines.join('\n');
};
