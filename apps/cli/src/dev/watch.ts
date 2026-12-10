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

const toRootRelativePath = (dirRel: string, filename: string | null): string | null => {
  if (!filename) return null;
  const normalized = filename.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized) return null;
  return dirRel ? `${dirRel}/${normalized}` : normalized;
};

const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;

const isVanishedDirectory = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
};

const isWatchLimitError = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === 'EMFILE' || code === 'ENFILE' || code === 'ENOSPC';
};

const readWatchDir = (dir: string): fs.Dirent[] | undefined => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isVanishedDirectory(error)) return undefined;
    throw error;
  }
};

const collectWatchDirs = (
  rootDir: string,
  exclusions: WorkspaceExclusions,
): Map<string, string> => {
  const dirs = new Map<string, string>();
  const stack: { dir: string; rel: string }[] = [{ dir: rootDir, rel: '' }];
  while (stack.length > 0) {
    const { dir, rel } = stack.pop()!;
    const entries = readWatchDir(dir);
    if (!entries) continue;
    dirs.set(dir, rel);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isExcludedWorkspaceSubtree(childRel, exclusions)) continue;
      stack.push({ dir: path.join(dir, entry.name), rel: childRel });
    }
  }
  return dirs;
};

interface DevSession {
  readonly url: string;
  readonly stats: () => DevCompileStats;
  readonly close: () => Promise<void>;
}

const createDebouncedRunner = (signal: AbortSignal, onRebuild: () => Promise<void>) => {
  let rebuilding = false;
  let queued = false;
  const runNext = async (): Promise<void> => {
    if (signal.aborted) return;
    if (rebuilding) {
      queued = true;
      return;
    }
    rebuilding = true;
    try {
      await onRebuild();
    } finally {
      rebuilding = false;
      if (queued) {
        queued = false;
        void runNext();
      }
    }
  };
  return runNext;
};

const attachDirWatcher = (
  dir: string,
  dirRel: string,
  watchers: Map<string, fs.FSWatcher>,
  onFsEvent: (relPath: string | null) => void,
  strict: boolean,
): void => {
  try {
    const watcher = fs.watch(dir, (_event, filename) =>
      onFsEvent(toRootRelativePath(dirRel, filename)),
    );
    watcher.on('error', (error: NodeJS.ErrnoException) => {
      watchers.delete(dir);
      watcher.close();
      if (error.code !== 'ENOENT' && error.code !== 'EPERM') onFsEvent(null);
    });
    watchers.set(dir, watcher);
  } catch (error) {
    if (isVanishedDirectory(error)) return;
    if (!strict && isWatchLimitError(error)) return;
    throw error;
  }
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
    if (!watchers.has(dir)) attachDirWatcher(dir, dirRel, watchers, onFsEvent, strict);
  }
};

const reconcileWatchers = (
  watchRoot: string,
  exclusions: WorkspaceExclusions,
  watchers: Map<string, fs.FSWatcher>,
  onFsEvent: (relPath: string | null) => void,
): void => {
  try {
    syncDirectoryWatchers(watchRoot, exclusions, watchers, onFsEvent, false);
  } catch (error) {
    if (!isWatchLimitError(error)) throw error;
  }
};

const findWorkspaceConfigInDir = (dir: string): string | undefined =>
  WORKSPACE_CONFIG_FILES.map((name) => path.join(dir, name)).find((candidate) =>
    fs.existsSync(candidate),
  );

const findAncestorWorkspaceConfig = (startDir: string): string | undefined => {
  let dir = startDir;
  while (true) {
    const configFile = findWorkspaceConfigInDir(dir);
    if (configFile) return configFile;
    const parent = path.dirname(dir);
    if (fs.existsSync(path.join(dir, '.git')) || parent === dir) return undefined;
    dir = parent;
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
    const base = path.basename(resolvedInput);
    const configFile = isWorkspaceConfigFile(base)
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

const resolveWatchScope = (resolvedInput: string): WatchScope => {
  const resolved = tryResolveWatchScope(resolvedInput);
  if (resolved) return resolved;
  const root = fs.statSync(resolvedInput).isDirectory()
    ? resolvedInput
    : path.dirname(findAncestorWorkspaceConfig(path.dirname(resolvedInput)) ?? resolvedInput);
  return { root, exclusions: DEFAULT_WORKSPACE_EXCLUSIONS };
};

const isDirectoryEvent = (
  watchRoot: string,
  relPath: string,
  watchers: ReadonlyMap<string, fs.FSWatcher>,
): boolean => {
  const absPath = path.join(watchRoot, relPath);
  if (watchers.has(absPath)) return true;
  try {
    return fs.lstatSync(absPath).isDirectory();
  } catch {
    return false;
  }
};

const attachDirectoryWatchers = (
  resolvedInput: string,
  scope: WatchScope,
  runNext: () => Promise<void>,
): (() => void) => {
  const watchers = new Map<string, fs.FSWatcher>();
  let exclusions = scope.exclusions;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onFsEvent = (relPath: string | null): void => {
    if (
      relPath !== null &&
      isIgnoredWorkspaceEvent(relPath, exclusions, isDirectoryEvent(scope.root, relPath, watchers))
    ) {
      return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      exclusions = tryResolveWatchScope(resolvedInput)?.exclusions ?? exclusions;
      reconcileWatchers(scope.root, exclusions, watchers, onFsEvent);
      void runNext();
    }, DEBOUNCE_MS);
  };
  const stop = (): void => {
    if (timer) clearTimeout(timer);
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };
  try {
    syncDirectoryWatchers(scope.root, exclusions, watchers, onFsEvent, true);
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
};

export const startDevSession = async (
  input: string,
  port: number,
  signal: AbortSignal,
  executable: string,
): Promise<DevSession> => {
  const resolvedInput = path.resolve(input);
  if (!fs.existsSync(resolvedInput)) {
    throw new BuildFailure('dev.input', `Input path not found: ${input}`, 2);
  }
  const evaluator = createDevEvaluator(resolvedInput, executable, signal);
  const scope = resolveWatchScope(resolvedInput);
  let rebuild: () => Promise<void> = async () => {};
  const server: DevServerHandle = await startDevServer(
    port,
    await evaluator.evaluate(),
    path.join(scope.root, 'dist'),
    (id) => {
      if (!evaluator.select(id)) return false;
      void rebuild();
      return true;
    },
  );
  rebuild = createDebouncedRunner(signal, async () => server.setState(await evaluator.evaluate()));
  try {
    const stopWatching = attachDirectoryWatchers(resolvedInput, scope, rebuild);
    return {
      url: server.url,
      stats: evaluator.stats,
      close: async () => {
        stopWatching();
        await server.close();
      },
    };
  } catch (error) {
    await server.close();
    throw error;
  }
};
