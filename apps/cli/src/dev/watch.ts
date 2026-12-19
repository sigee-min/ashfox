import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  DEFAULT_WORKSPACE_EXCLUSIONS,
  WORKSPACE_CONFIG_FILES,
  isExcludedWorkspaceSubtree,
  isIgnoredWorkspaceEvent,
  isWorkspaceConfigFile,
  loadWorkspaceConfig,
  readSnapshot,
  workspaceExclusionsFromConfig,
  type WorkspaceExclusions,
} from '@ashfox/asset-build';
import { createDevEvaluator, type DevCompileStats } from './evaluate';
import { startDevServer, type DevServerHandle } from './server';

const DEBOUNCE_MS = 80;

interface WatchScope {
  readonly root: string;
  readonly exclusions: WorkspaceExclusions;
}

const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
const isVanished = (error: unknown): boolean => {
  const c = errorCode(error);
  return c === 'ENOENT' || c === 'ENOTDIR';
};
const isWatchLimit = (error: unknown): boolean => {
  const c = errorCode(error);
  return c === 'EMFILE' || c === 'ENFILE' || c === 'ENOSPC';
};

const collectWatchDirs = (
  watchRoot: string,
  exclusions: WorkspaceExclusions,
): Map<string, string> => {
  const activeDirs = new Map<string, string>();
  const stack: { dir: string; rel: string }[] = [{ dir: watchRoot, rel: '' }];
  while (stack.length > 0) {
    const { dir, rel } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (isVanished(error)) continue;
      throw error;
    }
    activeDirs.set(dir, rel);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (!isExcludedWorkspaceSubtree(childRel, exclusions))
        stack.push({ dir: path.join(dir, entry.name), rel: childRel });
    }
  }
  return activeDirs;
};

const syncDirectoryWatchers = (
  watchRoot: string,
  exclusions: WorkspaceExclusions,
  watchers: Map<string, fs.FSWatcher>,
  onFsEvent: (relPath: string | null) => void,
  strict: boolean,
): void => {
  const activeDirs = collectWatchDirs(watchRoot, exclusions);
  for (const [dir, watcher] of watchers) {
    if (activeDirs.has(dir)) continue;
    watcher.close();
    watchers.delete(dir);
  }
  for (const [dir, dirRel] of activeDirs) {
    if (watchers.has(dir)) continue;
    try {
      const watcher = fs.watch(dir, (_event, filename) => {
        const normalized = filename ? filename.replaceAll('\\', '/').replace(/^\.\//, '') : '';
        onFsEvent(normalized ? (dirRel ? `${dirRel}/${normalized}` : normalized) : null);
      });
      watcher.on('error', (error: NodeJS.ErrnoException) => {
        watchers.delete(dir);
        watcher.close();
        if (error.code !== 'ENOENT' && error.code !== 'EPERM') onFsEvent(null);
      });
      watchers.set(dir, watcher);
    } catch (error) {
      if (isVanished(error) || (!strict && isWatchLimit(error))) continue;
      throw error;
    }
  }
};

const findWorkspaceConfigInDir = (dir: string): string | undefined =>
  WORKSPACE_CONFIG_FILES.map((name) => path.join(dir, name)).find((candidate) =>
    fs.existsSync(candidate),
  );

const findAncestorWorkspaceConfig = (startDir: string): string | undefined => {
  for (let dir = startDir; ; dir = path.dirname(dir)) {
    const configFile = findWorkspaceConfigInDir(dir);
    if (configFile) return configFile;
    if (fs.existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) return undefined;
  }
};

const tryResolveWatchScope = (resolvedInput: string): WatchScope | undefined => {
  try {
    if (fs.statSync(resolvedInput).isDirectory()) {
      const configFile = findWorkspaceConfigInDir(resolvedInput);
      if (!configFile) return undefined;
      const { root, config } = loadWorkspaceConfig(configFile);
      return { root, exclusions: workspaceExclusionsFromConfig(config) };
    }
    const configFile = isWorkspaceConfigFile(path.basename(resolvedInput))
      ? resolvedInput
      : findAncestorWorkspaceConfig(path.dirname(resolvedInput));
    if (configFile) {
      const { root, config } = loadWorkspaceConfig(configFile);
      return { root, exclusions: workspaceExclusionsFromConfig(config) };
    }
    const snapshot = readSnapshot(resolvedInput);
    return { root: snapshot.root, exclusions: workspaceExclusionsFromConfig(snapshot.config) };
  } catch {
    return undefined;
  }
};

const isDirPath = (absPath: string, watchers: ReadonlyMap<string, fs.FSWatcher>): boolean => {
  if (watchers.has(absPath)) return true;
  try {
    return fs.lstatSync(absPath).isDirectory();
  } catch {
    return false;
  }
};

export const startDevSession = async (
  input: string,
  port: number,
  signal: AbortSignal,
  executable: string,
): Promise<{
  readonly url: string;
  readonly stats: () => DevCompileStats;
  readonly close: () => Promise<void>;
}> => {
  const resolvedInput = path.resolve(input);
  if (!fs.existsSync(resolvedInput))
    throw new BuildFailure('dev.input', `Input path not found: ${input}`, 2);
  const evaluator = createDevEvaluator(resolvedInput, executable, signal);
  const scope: WatchScope = tryResolveWatchScope(resolvedInput) ?? {
    root: fs.statSync(resolvedInput).isDirectory()
      ? resolvedInput
      : path.dirname(findAncestorWorkspaceConfig(path.dirname(resolvedInput)) ?? resolvedInput),
    exclusions: DEFAULT_WORKSPACE_EXCLUSIONS,
  };
  let rebuilding = false;
  let queued = false;
  let server: DevServerHandle;
  const rebuild = async (): Promise<void> => {
    if (signal.aborted) return;
    if (rebuilding) {
      queued = true;
      return;
    }
    rebuilding = true;
    try {
      server.setState(await evaluator.evaluate());
    } finally {
      rebuilding = false;
      if (queued) {
        queued = false;
        void rebuild();
      }
    }
  };
  server = await startDevServer(
    port,
    await evaluator.evaluate(),
    path.join(scope.root, 'dist'),
    (id) => {
      if (!evaluator.select(id)) return false;
      void rebuild();
      return true;
    },
  );
  const watchers = new Map<string, fs.FSWatcher>();
  let exclusions = scope.exclusions;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onFsEvent = (relPath: string | null): void => {
    if (
      relPath !== null &&
      isIgnoredWorkspaceEvent(
        relPath,
        exclusions,
        isDirPath(path.join(scope.root, relPath), watchers),
      )
    )
      return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      exclusions = tryResolveWatchScope(resolvedInput)?.exclusions ?? exclusions;
      try {
        syncDirectoryWatchers(scope.root, exclusions, watchers, onFsEvent, false);
      } catch (error) {
        if (!isWatchLimit(error)) throw error;
      }
      void rebuild();
    }, DEBOUNCE_MS);
  };
  const stopWatching = (): void => {
    if (timer) clearTimeout(timer);
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };
  try {
    syncDirectoryWatchers(scope.root, exclusions, watchers, onFsEvent, true);
    return {
      url: server.url,
      stats: evaluator.stats,
      close: async () => {
        stopWatching();
        await server.close();
      },
    };
  } catch (error) {
    stopWatching();
    await server.close();
    throw error;
  }
};
