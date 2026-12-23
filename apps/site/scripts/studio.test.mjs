import { unzipSync } from 'fflate';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(siteRoot, '../..');
const require = createRequire(import.meta.url);
const importRepo = (rel) => import(pathToFileURL(path.join(repoRoot, rel)).href);

const { buildUseSnippets } = await importRepo('apps/site/src/studio/snippets.js');
const { buildCliSnippet, catalogFilePath } = await importRepo(
  'apps/site/src/studio/artifactPaths.js',
);
const { is3dDomain } = await importRepo('apps/site/src/studio/state.js');
const { highlightAshfox } = await importRepo('apps/site/src/studio/highlight.js');
const { ARTICLE_ASSETS, GUIDE_ROUTES } = await importRepo('apps/site/src/studio/guides.js');
const { ASHFOX_LANGUAGE_KEYWORDS, renderWaveformSvg } = require('@ashfox/internal-contracts');
const { ASSET_CATALOG } = require(path.join(repoRoot, 'scripts/landing/catalog.js'));
const { DOMAIN_IDS } = require(path.join(repoRoot, 'scripts/landing/domains.js'));
const { applyRenderedThumbnails } = require(
  path.join(repoRoot, 'scripts/landing/build/catalog.js'),
);
const { buildThumbItems } = require(path.join(repoRoot, 'scripts/landing/build/thumbs.js'));
require(path.join(repoRoot, 'scripts/tests/tsRegister.js'));
const { validateWorldDelivery } = require(
  path.join(repoRoot, 'packages/library/sdk/spec/worldDelivery.ts'),
);
const { assembleWorldZip } = require(
  path.join(repoRoot, 'packages/library/sdk/three/core/worldDelivery.ts'),
);
const catalogDisk = (u) =>
  path.join(repoRoot, 'dist/landing', new URL(u, 'https://t.local').pathname.slice(15));

const snippetsFor = (entry) =>
  Object.fromEntries(
    buildUseSnippets(entry, 'en', {}, 'https://example.test/agent.md').map((s) => [s.id, s.code]),
  );
const builtCatalog = JSON.parse(
  readFileSync(path.join(repoRoot, 'dist/landing/catalog.json'), 'utf8'),
);

// 1. CLI snippets validate across all 7 domains; SDK snippets & world zip downloads match catalog.
const cli = path.join(repoRoot, 'apps/cli/dist/ashfox.cjs');
if (process.env.ASHFOX_CLI_PREBUILT !== '1' || !existsSync(cli)) {
  execFileSync(process.execPath, [path.join(repoRoot, 'apps/cli/build.js')], { stdio: 'pipe' });
}
const missing = path.join(repoRoot, '.ashfox-missing-studio-source/asset.ashfox');
const domains = new Set();
for (const entry of builtCatalog) {
  if (!domains.has(entry.domain)) {
    domains.add(entry.domain);
    for (const line of buildCliSnippet(entry).split('\n')) {
      const argv = line.split(' ');
      assert.deepEqual(argv.slice(0, 3), ['npx', '--no-install', 'ashfox']);
      const args = argv.slice(3).map((a) => (a === entry.sourcePath ? missing : a));
      const codes = JSON.parse(
        spawnSync(process.execPath, [cli, ...args], { cwd: repoRoot, encoding: 'utf8' }).stdout,
      ).diagnostics.map((d) => d.code);
      assert.ok(!codes.includes('cli.arguments'), line);
    }
  }
  const snippets = snippetsFor(entry);
  const file = catalogFilePath(entry);
  if (entry.domain === 'world') {
    assert.equal(entry.downloadHref, undefined);
    const inv = JSON.parse(readFileSync(catalogDisk(entry.deliveryHref), 'utf8'));
    assert.equal(validateWorldDelivery(inv, { expectedId: entry.id }).id, entry.id);
    const dir = path.posix.dirname(
      new URL(entry.deliveryHref, 'https://t.local').pathname.slice(15),
    );
    assert.equal(existsSync(path.join(repoRoot, 'dist/landing', `${dir}.zip`)), false);
    const fetchFn = async (u) => new Response(readFileSync(catalogDisk(u)));
    const { blob } = await assembleWorldZip(`https://t.local${entry.deliveryHref}`, {
      fetchFn,
      prefix: dir,
    });
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    assert.ok(!Object.keys(files).some((k) => k.includes('.part-')));
    assert.deepEqual(
      Buffer.from(files[file]),
      readFileSync(path.join(repoRoot, 'dist/landing', file)),
    );
    assert.ok(snippets.three.includes(`runtime.loadWorld('/${file}')`));
    assert.ok(snippets.bevy.includes(`asset_server.load::<AshfoxWorldManifest>("${file}")`));
  } else {
    assert.equal(entry.downloadHref, entry.outputHref);
  }
}
assert.deepEqual(
  [builtCatalog.map((e) => e.id).sort(), domains.size],
  [ASSET_CATALOG.map((e) => e.id).sort(), DOMAIN_IDS.length],
);

// 2. Thumbnails, waveform SVG, and syntax highlighting contracts.
const thumbItems = buildThumbItems(builtCatalog);
assert.equal(thumbItems.length, builtCatalog.filter((e) => is3dDomain(e.domain)).length);
for (const item of thumbItems) {
  assert.ok(
    existsSync(path.join(repoRoot, 'dist/landing', item.src.slice('/media/catalog/'.length))),
  );
}
assert.throws(
  () =>
    applyRenderedThumbnails(
      [builtCatalog.find((e) => is3dDomain(e.domain))],
      path.join(repoRoot, '.missing-thumbs'),
    ),
  /Missing rendered WebGL PNG thumbnail/,
);
assert.equal((renderWaveformSvg([0.5, 1], { color: '#e69a43' }).match(/<rect /g) || []).length, 2);
for (const kw of ['world', 'terrain', 'settlement', 'hooks', 'skeleton']) {
  assert.ok(
    ASHFOX_LANGUAGE_KEYWORDS.includes(kw) &&
      highlightAshfox(kw).includes(`<span class="tok-kw">${kw}</span>`),
  );
}

// 3. Every kind leads to a published guide, and every guide with a picture to an asset.
const guide = (route) => existsSync(path.join(siteRoot, 'dist/docs', route, 'index.html'));
for (const domain of domains) assert.ok(guide(GUIDE_ROUTES[domain]), domain);
for (const [route, id] of Object.entries(ARTICLE_ASSETS))
  assert.ok(guide(route) && builtCatalog.some((entry) => entry.id === id), `${route} ${id}`);

console.log('studio tests passed');
