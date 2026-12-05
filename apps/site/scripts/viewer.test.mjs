import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
for (const test of [
  'viewer.test.mjs',
  'viewerWorld.test.mjs',
  'lighting.test.mjs',
  'parity.test.mjs',
]) {
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/landing', test)], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
}
