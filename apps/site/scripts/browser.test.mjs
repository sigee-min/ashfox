import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_CASES, runBrowserCase } from './browser/runner.mjs';
import { createTestServer } from './browser/server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');

const main = async () => {
  const { server, state } = createTestServer(root);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const testCase of BROWSER_CASES) {
      await runBrowserCase({ server, state }, testCase);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
};

await main();
