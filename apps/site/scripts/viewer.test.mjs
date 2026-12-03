import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// The landing viewer embeds the demo game runtime, so its suites gate the site too.
for (const suite of ['scripts/landing/viewer.test.mjs', 'demo/tests/run.mjs']) {
  execFileSync(process.execPath, [path.join(repoRoot, suite)], { cwd: repoRoot, stdio: 'inherit' });
}
