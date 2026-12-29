import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../../../scripts/tests/tsRegister.js').register();
const { ChromeRenderer } = require('../../../apps/cli/src/observe/chrome.ts');

const chrome = new ChromeRenderer({ observerBundle: null });
globalThis.__ashfoxSiteChrome = chrome;
try {
  await Promise.all([
    import('../../../scripts/landing/parity.test.mjs'),
    (async () => {
      await import('../../../scripts/landing/viewerWorld.test.mjs');
      await import('../../../scripts/landing/viewer.test.mjs');
    })(),
  ]);
} finally {
  delete globalThis.__ashfoxSiteChrome;
  await chrome.close();
}
