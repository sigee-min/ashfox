import {
  matchDirectoryPattern,
  type DirectoryWorkspace,
} from '@ashfox/engine-core/exports/nonWorld';

export const WORKSPACE_CONFIG_FILES = ['.ashfoxworkspace', '.ashfoxworkspace.mjs'] as const;

const BASE_EXCLUDED_PREFIXES = ['.git', 'node_modules', '.ashfox', '.ashfox-cache'] as const;

export interface WorkspaceExclusions {
  readonly prefixes: readonly string[];
  readonly ignore: readonly string[];
}

export const DEFAULT_WORKSPACE_EXCLUSIONS: WorkspaceExclusions = {
  prefixes: BASE_EXCLUDED_PREFIXES,
  ignore: [],
};

export const isWorkspaceConfigFile = (relPath: string): boolean =>
  WORKSPACE_CONFIG_FILES.some((file) => file === relPath);

export const workspaceExclusionsFromConfig = (config: DirectoryWorkspace): WorkspaceExclusions => ({
  prefixes: [
    ...BASE_EXCLUDED_PREFIXES,
    config.build.directory,
    ...config.exports.map((e) => e.directory),
    ...(config.packs ?? []).map((p) => p.directory),
  ],
  ignore: config.ignore,
});

const matchesPrefix = (relPath: string, prefixes: readonly string[]): boolean =>
  prefixes.some((prefix) => relPath === prefix || relPath.startsWith(prefix + '/'));

const matchesSubtreeIgnore = (relPath: string, ignore: readonly string[]): boolean =>
  ignore.some(
    (glob) =>
      glob.endsWith('/**') &&
      (matchDirectoryPattern(relPath, glob.slice(0, -3)) || matchDirectoryPattern(relPath, glob)),
  );

export const isExcludedWorkspaceSubtree = (
  relPath: string,
  exclusions: WorkspaceExclusions,
): boolean =>
  matchesPrefix(relPath, exclusions.prefixes) || matchesSubtreeIgnore(relPath, exclusions.ignore);

export const isIgnoredWorkspaceEvent = (
  relPath: string,
  exclusions: WorkspaceExclusions,
  isDirectory: boolean,
): boolean => {
  if (isWorkspaceConfigFile(relPath)) return false;
  if (isExcludedWorkspaceSubtree(relPath, exclusions)) return true;
  if (isDirectory) return false;
  return exclusions.ignore.some((glob) => matchDirectoryPattern(relPath, glob));
};
