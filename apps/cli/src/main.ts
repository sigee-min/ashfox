import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isMainThread, parentPort } from 'node:worker_threads';
import { startPoolWorker } from '@ashfox/asset-build';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { dispatchCliCommand } from './commands/registry';
import { handleCliFailure } from './diagnostics';
import { executeWorker, isPoolWorker } from './workerEntry';

export { describeLanguage, type LanguageDescription } from '@ashfox/engine-core';

const resolveWorkerEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined => {
  if (env.NODE_COMPILE_CACHE || env.NODE_DISABLE_COMPILE_CACHE || env.NODE_V8_COVERAGE) {
    return undefined;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const dir = path.join(
    os.tmpdir(),
    uid === undefined ? 'ashfox-compile-cache' : `ashfox-compile-cache-${uid}`,
  );
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (
      !stat.isDirectory() ||
      (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o022) !== 0))
    ) {
      return undefined;
    }
    return { ...env, NODE_COMPILE_CACHE: dir };
  } catch {
    return undefined;
  }
};

const run = (): void => {
  const controller = new AbortController();
  const cancel = (): void => controller.abort();

  process.stdout.on('error', (error) => {
    if ('code' in error && error.code === 'EPIPE') {
      controller.abort();
      process.exitCode = 130;
    }
  });

  if (isMainThread) {
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    const args = process.argv.slice(2);
    const command = args[0] ?? 'help';
    const workerEnv = resolveWorkerEnv(process.env);
    void waitForMeshoptEncoder()
      .then(() =>
        dispatchCliCommand({
          command,
          args,
          executable: __filename,
          signal: controller.signal,
          ...(workerEnv ? { workerEnv } : {}),
        }),
      )
      .catch((error) => handleCliFailure(command, args, error))
      .finally(() => {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
      });
  } else if (isPoolWorker()) {
    startPoolWorker();
  } else {
    parentPort!.on('message', (message) => {
      if (message === 'cancel') controller.abort();
    });
    void executeWorker(controller.signal);
  }
};

if (require.main === module) run();
