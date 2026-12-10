import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildFailure, readSnapshot } from '@ashfox/asset-build';
import { createDevEvaluator, type DevCompileStats } from './evaluate';
import { startDevServer, type DevServerHandle } from './server';
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.ashfox-cache', 'dist', 'build']);
const DEBOUNCE_MS = 80;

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

const collectWatchDirs = (rootDir: string): Set<string> => {
  const dirs = new Set<string>();
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = readWatchDir(current);
    if (!entries) continue;
    dirs.add(current);
    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
      stack.push(path.join(current, entry.name));
    }
  }
  return dirs;
};

const shouldIgnoreFilename = (filename: string | null): boolean => {
  if (!filename) return false;
  const normalized = filename.replaceAll('\\', '/');
  return normalized.split('/').some((seg) => IGNORED_DIRS.has(seg));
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
  watchers: Map<string, fs.FSWatcher>,
  onFsEvent: (filename: string | null) => void,
  strict: boolean,
): void => {
  try {
    const watcher = fs.watch(dir, (_event, filename) => onFsEvent(filename));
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
  watchers: Map<string, fs.FSWatcher>,
  onFsEvent: (filename: string | null) => void,
  strict: boolean,
): void => {
  const activeDirs = collectWatchDirs(watchRoot);
  for (const [dir, watcher] of watchers) {
    if (activeDirs.has(dir)) continue;
    watcher.close();
    watchers.delete(dir);
  }
  for (const dir of activeDirs) {
    if (!watchers.has(dir)) attachDirWatcher(dir, watchers, onFsEvent, strict);
  }
};

const reconcileWatchers = (
  watchRoot: string,
  watchers: Map<string, fs.FSWatcher>,
  onFsEvent: (filename: string | null) => void,
): void => {
  try {
    syncDirectoryWatchers(watchRoot, watchers, onFsEvent, false);
  } catch (error) {
    if (!isWatchLimitError(error)) throw error;
  }
};

const attachDirectoryWatchers = (watchRoot: string, runNext: () => Promise<void>): (() => void) => {
  const watchers = new Map<string, fs.FSWatcher>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onFsEvent = (filename: string | null): void => {
    if (shouldIgnoreFilename(filename)) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      reconcileWatchers(watchRoot, watchers, onFsEvent);
      void runNext();
    }, DEBOUNCE_MS);
  };
  const stop = (): void => {
    if (timer) clearTimeout(timer);
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };
  try {
    syncDirectoryWatchers(watchRoot, watchers, onFsEvent, true);
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
};

const resolveWatchRoot = (resolvedInput: string): string => {
  if (fs.statSync(resolvedInput).isDirectory()) return resolvedInput;
  try {
    return readSnapshot(resolvedInput).root;
  } catch {
    let dir = path.dirname(resolvedInput);
    while (true) {
      if (
        fs.existsSync(path.join(dir, '.ashfoxworkspace')) ||
        fs.existsSync(path.join(dir, '.ashfoxworkspace.mjs'))
      ) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) return path.dirname(resolvedInput);
      dir = parent;
    }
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
  const watchRoot = resolveWatchRoot(resolvedInput);
  let rebuild: () => Promise<void> = async () => {};
  const server: DevServerHandle = await startDevServer(
    port,
    await evaluator.evaluate(),
    path.join(watchRoot, 'dist'),
    (id) => {
      if (!evaluator.select(id)) return false;
      void rebuild();
      return true;
    },
  );
  rebuild = createDebouncedRunner(signal, async () => server.setState(await evaluator.evaluate()));
  try {
    const stopWatching = attachDirectoryWatchers(watchRoot, rebuild);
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
