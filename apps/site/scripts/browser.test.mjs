import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_CASES, isFastLayoutCase, runBrowserCase } from './browser/runner.mjs';
import { createTestServer } from './browser/server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');

const resolveConcurrency = () => {
  const raw = process.env.ASHFOX_BROWSER_CONCURRENCY;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`Invalid ASHFOX_BROWSER_CONCURRENCY "${raw}"; expected positive integer.`);
    }
    return Math.min(BROWSER_CASES.length, parsed);
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 2;
  return Math.min(BROWSER_CASES.length, Math.max(1, Math.min(4, cpus)));
};

const runWorker = async (nextCase) => {
  const { server, state } = createTestServer(root);
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'ashfox-site-worker-'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (let item = nextCase(); item !== null; item = nextCase()) {
      await runBrowserCase({ server, state }, item.testCase, item.index, profileDir);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
};

const isHeavyCase = (testCase) => !isFastLayoutCase(testCase) && !testCase[0].startsWith('docs');

const createQueue = (items, isAborted) => {
  let cursor = 0;
  return () => {
    if (isAborted() || cursor >= items.length) return null;
    const item = items[cursor];
    cursor += 1;
    return item;
  };
};

const buildWorkerQueues = (indexed, concurrency, isAborted) => {
  const ordered = [
    ...indexed.filter((item) => isHeavyCase(item.testCase)),
    ...indexed.filter((item) => !isHeavyCase(item.testCase)),
  ];
  const sharedQueue = createQueue(ordered, isAborted);
  return Array.from({ length: concurrency }, () => sharedQueue);
};

const main = async () => {
  let failed = false;
  const indexed = BROWSER_CASES.map((testCase, index) => ({ index, testCase }));
  const queues = buildWorkerQueues(indexed, resolveConcurrency(), () => failed);
  const settled = await Promise.allSettled(
    queues.map((nextCase) =>
      runWorker(nextCase).catch((error) => {
        failed = true;
        throw error;
      }),
    ),
  );
  const failure = settled.find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
};

await main();
