import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { sources } from './pack.mjs';

const cli = resolve(process.argv[2]);
process.chdir(import.meta.dirname);
mkdirSync('dist/assets/sprites', { recursive: true });
for (const source of sources)
  copyFileSync(`../${source}.ashfox`, `dist/assets/sprites/${basename(source)}.ashfox`);
copyFileSync('pack.mjs', 'dist/.ashfoxworkspace.mjs');
copyFileSync('ui.json', 'dist/ui.json');
const { result } = JSON.parse(
  execFileSync(process.execPath, [cli, 'build', 'dist/.ashfoxworkspace.mjs', '--json'], {
    encoding: 'utf8',
  }),
);
const pack = result.exports.find((entry) => entry.id === 'skins');
process.stdout.write(pack.directory + '/game-assets\n');
