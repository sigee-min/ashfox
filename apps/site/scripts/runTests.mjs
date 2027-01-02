import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptsDir, '../../..');
const nodeTests = [
  'apps/site/scripts/docs.test.mjs',
  'apps/site/scripts/docsRender.test.mjs',
  'apps/site/scripts/docsFences.test.mjs',
  'apps/site/scripts/locales.test.mjs',
  'apps/site/scripts/studio.test.mjs',
  'apps/site/scripts/studioSound.test.mjs',
  'apps/site/scripts/thumbSpec.test.mjs',
  'apps/site/scripts/stdlib.test.mjs',
  'apps/site/scripts/check.mjs',
  'scripts/landing/parity.test.mjs',
];

const clock = () => `${(performance.now() / 1000).toFixed(1)} s`;
const timed = async (file, run) => {
  const start = clock();
  await run();
  console.log(`${file}: ${start} to ${clock()}`);
};
const load = (file) => timed(file, () => import(`../../../${file}`));

const activeChildren = new Set();
const runScript = (file) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(repoRoot, file)], {
      cwd: file.startsWith('scripts/landing/') ? repoRoot : path.resolve(scriptsDir, '..'),
      env: { ...process.env, ASHFOX_CLI_PREBUILT: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren.add(child);
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (err += chunk));
    child.on('error', (error) => {
      activeChildren.delete(child);
      reject(error);
    });
    child.on('close', (code) => {
      activeChildren.delete(child);
      if (out) process.stdout.write(out);
      if (err) process.stderr.write(err);
      if (code === 0) resolve();
      else reject(new Error(`${file} exited with ${code}`));
    });
  });

const runBounded = async (files, concurrency) => {
  const queue = [...files];
  let failed = false;
  const worker = async () => {
    for (let file; !failed && (file = queue.shift());) {
      try {
        await timed(file, () => runScript(file));
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
};

require('../../../scripts/tests/tsRegister.js').register();
const { ChromeRenderer } = require('../../../apps/cli/src/observe/chrome.ts');
const chrome = new ChromeRenderer({ observerBundle: null });
globalThis.__ashfoxSiteChrome = chrome;
try {
  // Overlap the 15s idle viewer-timeout handshake with non-WebGL checks and stage3d.
  await Promise.all([
    load('scripts/landing/startup.test.mjs'),
    (async () => {
      await runBounded(nodeTests, 2);
      await load('scripts/landing/viewerWorld.test.mjs');
      await load('apps/site/scripts/stageAudio.test.mjs');
      await load('apps/site/scripts/stage3d.test.mjs');
    })(),
  ]);
  await load('scripts/landing/viewer.test.mjs');
} finally {
  delete globalThis.__ashfoxSiteChrome;
  for (const child of activeChildren) child.kill('SIGTERM');
  await chrome.close();
}
