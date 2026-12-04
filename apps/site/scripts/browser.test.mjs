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
  return Math.min(3, Math.max(2, availableParallelism() - 1), BROWSER_CASES.length);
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

const main = async () => {
  let cursor = 0;
  let failed = false;
  const nextCase = () => {
    if (failed || cursor >= BROWSER_CASES.length) return null;
    const index = cursor;
    cursor += 1;
    return { index, testCase: BROWSER_CASES[index] };
  };
  const concurrency = resolveConcurrency();
  const settled = await Promise.allSettled(
    Array.from({ length: concurrency }, () =>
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
