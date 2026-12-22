'use strict';
const { landingLookDefines } = require('./build/inspect');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build } = require('esbuild');
const { ASSET_CATALOG } = require('./catalog.js');
const { SDK_TEXT_LOADERS } = require('../../scripts/shared/sdkLibrary');
const {
  applyRenderedThumbnails,
  attachWorldStructures,
  buildEntryRecord,
} = require('./build/catalog');
const { compileAllAssets } = require('./build/compile');
const { renderBuildTimeThumbs } = require('./build/thumbs');

const root = path.resolve(__dirname, '../..');
const out = path.join(root, 'dist/landing');
const basisTranscoderFiles = ['basis_transcoder.js', 'basis_transcoder.wasm'];

const copyBasisTranscoder = () => {
  const srcDir = path.join(root, 'node_modules/three/examples/jsm/libs/basis');
  for (const name of basisTranscoderFiles) {
    fs.copyFileSync(path.join(srcDir, name), path.join(out, name));
  }
};

const bundleScript = async (entryFile, outfile) => {
  if (!fs.existsSync(entryFile)) return false;
  await build({
    entryPoints: [entryFile],
    outfile,
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    loader: SDK_TEXT_LOADERS,
    define: landingLookDefines(),
  });
  return true;
};

const main = async () => {
  const prebuilt =
    process.env.ASHFOX_USE_PREBUILT_LANDING === '1' &&
    fs.existsSync(path.join(out, 'catalog.json'));
  if (prebuilt) {
    fs.mkdirSync(out, { recursive: true });
    copyBasisTranscoder();
    await Promise.all([
      bundleScript(path.join(root, 'scripts/landing/viewer.js'), path.join(out, 'viewer.js')),
      bundleScript(path.join(root, 'apps/site/src/studio/index.js'), path.join(out, 'studio.js')),
    ]);
    console.log(`Reused prebuilt landing catalog (rebuilt viewer/studio bundles) -> ${out}`);
    return;
  }
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-landing-'));
  const tStart = performance.now();
  let compiled;
  try {
    compiled = await compileAllAssets(root, temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  const tCompiled = performance.now();

  const catalog = ASSET_CATALOG.map((entry) => buildEntryRecord(entry, compiled, { outDir: out }));
  attachWorldStructures(catalog, compiled);
  const tPackaged = performance.now();
  const thumbResult = await renderBuildTimeThumbs({ root, outDir: out, catalog });
  if (thumbResult.rendered > 0) applyRenderedThumbnails(catalog, out);
  fs.writeFileSync(path.join(out, 'catalog.json'), JSON.stringify(catalog, null, 2));
  const tThumbs = performance.now();

  copyBasisTranscoder();
  await Promise.all([
    bundleScript(path.join(root, 'scripts/landing/viewer.js'), path.join(out, 'viewer.js')),
    bundleScript(path.join(root, 'apps/site/src/studio/index.js'), path.join(out, 'studio.js')),
  ]);
  const tBundled = performance.now();
  console.log(
    `Built landing catalog (${catalog.length} assets) -> ${out} ` +
      `(compile=${((tCompiled - tStart) / 1000).toFixed(2)}s, ` +
      `package=${((tPackaged - tCompiled) / 1000).toFixed(2)}s, ` +
      `thumbs=${((tThumbs - tPackaged) / 1000).toFixed(2)}s, ` +
      `bundle=${((tBundled - tThumbs) / 1000).toFixed(2)}s)`,
  );
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
