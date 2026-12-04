import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// Demo game runtime suites: platform, kit, then the per-game gates (games.test.mjs is the
// conformance gate every game under showcase/demo/games must pass).
const SUITES = [
  'showcase/demo/tests/platform.test.mjs',
  'showcase/demo/tests/platcore.test.mjs',
  'showcase/demo/tests/platui.test.mjs',
  'showcase/demo/tests/kitcore.test.mjs',
  'showcase/demo/tests/kitbody.test.mjs',
  'showcase/demo/tests/kitai.test.mjs',
  'showcase/demo/tests/kitmeta.test.mjs',
  'showcase/demo/tests/runtime.test.mjs',
  'showcase/demo/tests/game.test.mjs',
  'showcase/demo/tests/games.test.mjs',
  'showcase/demo/games/sellswords/tables.test.mjs',
];

// Suites are independent processes, so they run concurrently; output is printed per suite.
const runSuite = (suite) =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(repoRoot, suite)],
      { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ suite, error, output: stdout + stderr }),
    );
  });

const results = await Promise.all(SUITES.map(runSuite));
for (const { suite, error, output } of results) {
  process.stdout.write(output);
  if (error) {
    console.error(`demo suite failed: ${suite}`);
    process.exitCode = 1;
  }
}
