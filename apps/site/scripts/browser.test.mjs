import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_CASES, runBrowserCase } from './browser/runner.mjs';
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
  return Math.min(2, availableParallelism(), BROWSER_CASES.length);
};

const runWorker = async (nextCase) => {
  const { server, state } = createTestServer(root);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (let item = nextCase(); item !== null; item = nextCase()) {
      await runBrowserCase({ server, state }, item.testCase, item.index);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
};

const isHeavyCase = (testCase) => testCase[0] === 'studio';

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
  if (concurrency === 1) return [createQueue(indexed, isAborted)];
  const heavyQueue = createQueue(
    indexed.filter((item) => isHeavyCase(item.testCase)),
    isAborted,
  );
  const lightQueue = createQueue(
    indexed.filter((item) => !isHeavyCase(item.testCase)),
    isAborted,
  );
  return [heavyQueue, ...Array.from({ length: concurrency - 1 }, () => lightQueue)];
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
