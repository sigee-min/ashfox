import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// The demo runtime the viewer embeds is gated by `npm run test:demo` (a site-e2e step).
for (const test of ['viewer.test.mjs', 'lighting.test.mjs', 'parity.test.mjs']) {
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/landing', test)], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
}
