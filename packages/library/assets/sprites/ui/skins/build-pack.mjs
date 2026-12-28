import { buildSync } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import lines from '../../../../sdk/bevy/examples/skins.json' with { type: 'json' };
import ui from './ui.json' with { type: 'json' };
import { sources } from './pack.mjs';

const cli = resolve(process.argv[2]);
process.chdir(import.meta.dirname);
mkdirSync('dist/assets/sprites', { recursive: true });
for (const source of sources)
  copyFileSync(`../${source}.ashfox`, `dist/assets/sprites/${basename(source)}.ashfox`);
copyFileSync('../../../../sdk/bevy/examples/skins.json', 'dist/skins.json');
copyFileSync('pack.mjs', 'dist/.ashfoxworkspace.mjs');
for (const [font, text] of lines) (ui.fonts[font].samples ??= []).push(text);
writeFileSync('dist/ui.json', JSON.stringify(ui));
const { result } = JSON.parse(
  execFileSync(
    process.execPath,
    [cli, 'build', 'dist/.ashfoxworkspace.mjs', '--sdk', 'three', '--json'],
    {
      encoding: 'utf8',
    },
  ),
);
buildSync({
  stdin: {
    contents: `export {createAshfoxRuntime} from '#ashfox-three'; export {Scene,WebGLRenderer,OrthographicCamera,Mesh,MeshBasicMaterial,PlaneGeometry} from 'three';`,
    resolveDir: process.cwd(),
  },
  alias: { '#ashfox-three': resolve('dist/build/sdk/ashfox-three.ts') },
  bundle: true,
  format: 'esm',
  outfile: resolve('dist/sdk.js'),
});
const pack = result.exports.find((entry) => entry.id === 'skins');
process.stdout.write(pack.directory + '/game-assets\n');
