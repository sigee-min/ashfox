'use strict';

const fs = require('node:fs');
const path = require('node:path');
const prettier = require('prettier');

const ROOT = path.resolve(__dirname, '../..');
const OUT_FILE = path.join(ROOT, 'packages/engine-core/src/export/targets/gltf/world/stdTileSources.ts');
const PRETTIER_CFG = require(path.join(ROOT, 'config/prettier.config.js'));
const MODULES = Object.freeze([
  'earth',
  'ground',
  'turf',
  'snow',
  'foliage',
  'stone',
  'gravel',
  'cliff',
  'basalt',
  'cave',
  'wood',
]);

const buildSourceText = async () => {
  const entries = MODULES.map((name) => {
    const logicalPath = `library/std/sprite/tile/${name}.ashfox`;
    const body = fs.readFileSync(path.join(ROOT, logicalPath), 'utf8');
    return `  ${JSON.stringify(logicalPath)}: ${JSON.stringify(body)},`;
  });
  const raw = [
    '// AUTO-GENERATED from library/std/sprite/tile/*.ashfox by scripts/build/syncWorldTiles.js',
    'export const WORLD_STD_TILE_SOURCES: Readonly<Record<string, string>> = {',
    ...entries,
    '};',
    '',
  ].join('\n');
  return prettier.format(raw, { ...PRETTIER_CFG, filepath: OUT_FILE });
};

const checkSync = async () => {
  const expected = await buildSourceText();
  const actual = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : '';
  if (actual !== expected) {
    throw new Error('stdTileSources.ts is out of sync with library/std/sprite/tile/*.ashfox');
  }
};

const writeSync = async () => {
  const next = await buildSourceText();
  fs.writeFileSync(OUT_FILE, next, 'utf8');
  process.stdout.write(`Synced ${MODULES.length} std tile modules -> ${path.relative(ROOT, OUT_FILE)}\n`);
};

if (require.main === module) {
  (process.argv.includes('--check') ? checkSync() : writeSync()).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

module.exports = { buildSourceText, checkSync, writeSync };
