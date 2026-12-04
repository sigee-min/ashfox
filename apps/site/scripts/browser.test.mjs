import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_CASES, runBrowserCase } from './browser/runner.mjs';
import { createTestServer } from './browser/server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');

const runWorker = async (queue) => {
  const { server, state } = createTestServer(root);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const testCase of queue) {
      await runBrowserCase({ server, state }, testCase);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
};

const main = async () => {
  if (Number(process.env.ASHFOX_BROWSER_JOBS) === 1) {
    await runWorker(BROWSER_CASES);
    return;
  }
  const studioCases = BROWSER_CASES.filter(([mode]) => mode.startsWith('studio'));
  const pageCases = BROWSER_CASES.filter(([mode]) => !mode.startsWith('studio'));
  await Promise.all([studioCases, pageCases].filter((q) => q.length > 0).map(runWorker));
};

await main();
