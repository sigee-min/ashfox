import {
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  type AuthoredAssetWorkspace,
  type WorkspaceFile,
  type WorkspacePackage,
} from '../../../src/project/workspace';
import type { WorkspaceDiagnostic } from '../../../src/project/workspace/diagnostic';
import {
  prepareCompilationSnapshot,
  resolveCompilationEntries,
  type ResolveWorkspaceEntryOptions,
} from '../../../src/project/workspace/graph';

/** Validates every declared entry of a workspace and returns its sorted diagnostics. */
export const validateWorkspaceEntries = (
  workspace: AuthoredAssetWorkspace,
  options: ResolveWorkspaceEntryOptions = {},
): readonly WorkspaceDiagnostic[] => {
  const prepared = prepareCompilationSnapshot(workspace, options);
  if (!prepared.ok) return prepared.diagnostics;
  const entries = resolveCompilationEntries(prepared.value);
  return entries.ok ? [] : entries.diagnostics;
};

export const assetSource = (name: string, imports: readonly string[] = []): string =>
  `ashfox 1\nmodel ${name} {${imports
    .map((item) => ` import "${item}" as ${item.replace(/[^A-Za-z0-9_]/gu, '_')};`)
    .join('')}}`;

export const moduleSource = (
  name: string,
  imports: readonly string[] = [],
  exported = false,
): string =>
  `ashfox 1\nmodule ${name} {${imports
    .map((item) => ` import "${item}" as ${item.replace(/[^A-Za-z0-9_]/gu, '_')};`)
    .join('')}${exported ? ` export component ${name}_component {}` : ''}}`;

export const workspaceFixture = (
  files: readonly WorkspaceFile[],
  options: {
    readonly entries?: readonly { readonly name: string; readonly path: string }[];
    readonly modules?: readonly { readonly subpath: string; readonly path: string }[];
    readonly root?: string;
    readonly packageName?: string;
  } = {},
): AuthoredAssetWorkspace => {
  const root = options.root ?? 'dragon';
  const packageName = options.packageName ?? 'dragon';
  const pkg: WorkspacePackage = {
    name: packageName,
    root,
    manifest: {
      format: ASHFOX_PACKAGE_FORMAT,
      version: ASHFOX_PACKAGE_VERSION,
      entries: options.entries ?? [{ name: 'main', path: 'main.ashfox' }],
      modules: options.modules ?? [],
      dependencies: [],
    },
  };
  return Object.freeze({
    files: Object.freeze([...files]),
    manifest: {
      format: ASHFOX_WORKSPACE_FORMAT,
      version: ASHFOX_WORKSPACE_VERSION,
      packages: [pkg],
    },
  });
};

export const packagesFixture = (
  specs: readonly {
    readonly name: string;
    readonly root: string;
    readonly entries: readonly { readonly name: string; readonly path: string }[];
    readonly modules: readonly { readonly subpath: string; readonly path: string }[];
    readonly dependencies?: readonly string[];
    readonly files: readonly WorkspaceFile[];
  }[],
): AuthoredAssetWorkspace => {
  const packages: WorkspacePackage[] = specs.map((spec) => ({
    name: spec.name,
    root: spec.root,
    manifest: {
      format: ASHFOX_PACKAGE_FORMAT,
      version: ASHFOX_PACKAGE_VERSION,
      entries: spec.entries,
      modules: spec.modules,
      dependencies: (spec.dependencies ?? []).map((name) => ({ name })),
    },
  }));
  return Object.freeze({
    files: Object.freeze(specs.flatMap((spec) => spec.files)),
    manifest: { format: ASHFOX_WORKSPACE_FORMAT, version: ASHFOX_WORKSPACE_VERSION, packages },
  });
};
