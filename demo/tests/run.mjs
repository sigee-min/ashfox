import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Demo game runtime suites: platform, kit, then the per-game gates (games.test.mjs is the
// conformance gate every game under demo/games must pass).
const SUITES = [
  'demo/tests/platform.test.mjs',
  'demo/tests/platcore.test.mjs',
  'demo/tests/platui.test.mjs',
  'demo/tests/kitcore.test.mjs',
  'demo/tests/kitbody.test.mjs',
  'demo/tests/kitai.test.mjs',
  'demo/tests/kitmeta.test.mjs',
  'demo/tests/game.test.mjs',
  'demo/tests/games.test.mjs',
  'demo/games/sellswords/tables.test.mjs',
];

for (const suite of SUITES) {
  execFileSync(process.execPath, [path.join(repoRoot, suite)], { cwd: repoRoot, stdio: 'inherit' });
}
