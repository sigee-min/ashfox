import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_CASES, runBrowserCase } from './browser/runner.mjs';
import { createTestServer } from './browser/server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');

const CASE_ORDER = (testCase) => (testCase[0].startsWith('studio') ? 0 : 1);

const runWorker = async (queue) => {
  const { server, state } = createTestServer(root);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    while (queue.length > 0) {
      await runBrowserCase({ server, state }, queue.shift());
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
};

const main = async () => {
  const cpus = typeof availableParallelism === 'function' ? availableParallelism() : 2;
  const requested = Number(process.env.ASHFOX_BROWSER_JOBS);
  const jobs = Math.max(1, Math.min(3, requested || cpus, BROWSER_CASES.length));
  const queue = [...BROWSER_CASES].sort((left, right) => CASE_ORDER(left) - CASE_ORDER(right));
  await Promise.all(Array.from({ length: jobs }, () => runWorker(queue)));
};

await main();
