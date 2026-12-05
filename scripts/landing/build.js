'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const { ASSET_CATALOG } = require('./catalog.js');
const {
  applyRenderedThumbnails,
  attachWorldStructures,
  buildEntryRecord,
} = require('./build/catalog');
const { compileAllAssets } = require('./build/compile');
const { renderBuildTimeThumbs } = require('./build/thumbs');

const root = path.resolve(__dirname, '../..');
const out = path.join(root, 'dist/landing');

const bundleScript = (entryFile, outfile) => {
  if (!fs.existsSync(entryFile)) return false;
  buildSync({
    entryPoints: [entryFile],
    outfile,
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
  });
  return true;
};

const main = async () => {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-landing-'));
  let compiled;
  try {
    compiled = await compileAllAssets(root, temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }

  const catalog = ASSET_CATALOG.map((entry) => buildEntryRecord(entry, compiled, { outDir: out }));
  attachWorldStructures(catalog, compiled);
  const thumbResult = await renderBuildTimeThumbs({ root, outDir: out, catalog });
  if (thumbResult.rendered > 0) applyRenderedThumbnails(catalog, out);
  fs.writeFileSync(path.join(out, 'catalog.json'), JSON.stringify(catalog, null, 2));

  bundleScript(path.join(root, 'scripts/landing/viewer.js'), path.join(out, 'viewer.js'));
  bundleScript(path.join(root, 'apps/site/src/studio/index.js'), path.join(out, 'studio.js'));
  console.log(`Built landing catalog (${catalog.length} assets) -> ${out}`);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
