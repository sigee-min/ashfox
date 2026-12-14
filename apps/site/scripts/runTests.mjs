import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const tests = [
  'apps/site/scripts/docs.test.mjs',
  'apps/site/scripts/docsRender.test.mjs',
  'apps/site/scripts/docsFences.test.mjs',
  'apps/site/scripts/locales.test.mjs',
  'apps/site/scripts/viewer.test.mjs',
  'apps/site/scripts/studio.test.mjs',
  'apps/site/scripts/studioSound.test.mjs',
  'apps/site/scripts/stage3d.test.mjs',
  'apps/site/scripts/stageAudio.test.mjs',
  'apps/site/scripts/thumbSpec.test.mjs',
  'apps/site/scripts/stdlib.test.mjs',
  'apps/site/scripts/check.mjs',
];

const runScript = (file) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(scriptsDir, '../../..', file)], {
      cwd: path.resolve(scriptsDir, '..'),
      env: { ...process.env, ASHFOX_CLI_PREBUILT: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (err += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (out) process.stdout.write(out);
      if (err) process.stderr.write(err);
      if (code === 0) resolve();
      else reject(new Error(`${file} exited with ${code}`));
    });
  });

// Keep the real Chrome handshake outside the parallel viewer builds and fake timeline clock.
await runScript('scripts/landing/startup.test.mjs');
await Promise.all(tests.map(runScript));
