'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const { ASSET_CATALOG } = require('./catalog.js');
const {
  attachGames,
  attachWorldStructures,
  buildEntryRecord,
  withVersion,
} = require('./build/catalog');
const { compileAllAssets, copyThumbnails } = require('./build/compile');

const root = path.resolve(__dirname, '../..');
const out = path.join(root, 'dist/landing');
const thumbsSourceDir = path.join(root, 'assets/catalog/thumbs');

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

/**
 * Bundles the Rapier physics runtime on its own (it inlines ~2 MB of WASM) so the
 * viewer only fetches it when a game starts. Returns the content-hashed href.
 */
const bundlePhysics = () => {
  const outfile = path.join(out, 'physics.js');
  const entry = path.join(root, 'showcase/demo/platform/rapierEntry.js');
  if (!bundleScript(entry, outfile)) {
    throw new Error(`Physics entry missing: ${path.relative(root, entry)}`);
  }
  return withVersion('/media/catalog/physics.js', fs.readFileSync(outfile));
};

const main = async () => {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  copyThumbnails(out, thumbsSourceDir);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-landing-'));
  let compiled;
  try {
    compiled = await compileAllAssets(root, temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }

  const catalog = ASSET_CATALOG.map((entry) =>
    buildEntryRecord(entry, compiled, { outDir: out, thumbsSourceDir }),
  );
  attachGames(catalog, bundlePhysics());
  attachWorldStructures(catalog, compiled);
  fs.writeFileSync(path.join(out, 'catalog.json'), JSON.stringify(catalog, null, 2));

  bundleScript(path.join(root, 'scripts/landing/viewer.js'), path.join(out, 'viewer.js'));
  bundleScript(path.join(root, 'apps/site/src/studio/index.js'), path.join(out, 'studio.js'));
  console.log(`Built landing catalog (${catalog.length} assets) -> ${out}`);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
