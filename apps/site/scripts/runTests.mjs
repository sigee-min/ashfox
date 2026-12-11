import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const tests = [
  'docs.test.mjs',
  'docsRender.test.mjs',
  'docsFences.test.mjs',
  'locales.test.mjs',
  'viewer.test.mjs',
  'studio.test.mjs',
  'studioSound.test.mjs',
  'stage3d.test.mjs',
  'stageAudio.test.mjs',
  'thumbSpec.test.mjs',
  'check.mjs',
];

const runScript = (file) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(scriptsDir, file)], {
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

await Promise.all(tests.map(runScript));
