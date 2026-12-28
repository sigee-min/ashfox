import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localeRegistry } from '../src/locales.mjs';
import { previewHref } from '../src/studio/previews.js';
import { renderAssetsPage } from '../src/templates/assets.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const { buildThumbItems } = require(path.join(repoRoot, 'scripts/landing/build/thumbs.js'));
const { galleryDomain } = require(path.join(repoRoot, 'scripts/landing/domains.js'));
const { thumbSpecKey } = require(path.join(repoRoot, 'scripts/landing/viewer/thumbSpec.js'));

const SITE_ASSETS = {
  css: '/style.css',
  js: '/site.js',
  viewerJs: '/viewer.js',
  studioJs: '/studio.js',
  social: { landing: '/social.png' },
};
const SITE_CONFIG = { siteOrigin: 'https://ashfox.io' };
for (const bad of ['all', 'unknown', '__proto__'])
  assert.throws(() => buildThumbItems([{ domain: bad }]), /Unknown gallery domain/u);

const structures = ['tidal_observatory', 'kiln_hall'].map((id) => ({
  id,
  domain: 'structure',
  outputHref: '/media/catalog/' + id.replaceAll('_', '-') + '.glb?v=abc',
}));
const items = buildThumbItems(structures);
assert.deepEqual(items, [
  { id: 'tidal_observatory', domain: 'structure', src: '/media/catalog/tidal-observatory.glb' },
  { id: 'kiln_hall', domain: 'structure', src: '/media/catalog/kiln-hall.glb' },
]);
assert.equal(thumbSpecKey(items[0]), thumbSpecKey({ ...items[0], peakTimeSec: '' }));
assert.notEqual(
  thumbSpecKey(items[0]),
  thumbSpecKey({ ...items[0], src: structures[0].outputHref }),
);
// Assets shows finished pictures only: every card has a local file of exactly the size it states.
const publicRoot = path.join(repoRoot, 'apps/site/public');
const readPicture = (href) => {
  const file = new URL(href, 'http://localhost').pathname;
  return readFileSync(
    file.startsWith('/media/catalog/')
      ? path.join(repoRoot, 'dist/landing', file.slice('/media/catalog/'.length))
      : path.join(publicRoot, file),
  );
};
const pictureSize = (bytes) => {
  if (bytes.toString('latin1', 1, 4) === 'PNG')
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (bytes.toString('latin1', 8, 16) === 'WEBPVP8X')
    return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  const [, width, height] = bytes.toString('utf8').match(/^<svg [^>]*viewBox="0 0 (\d+) (\d+)"/u);
  return [Number(width), Number(height)];
};
const catalog = JSON.parse(readFileSync(path.join(repoRoot, 'dist/landing/catalog.json'), 'utf8'));
for (const locale of localeRegistry.locales) {
  const html = renderAssetsPage({
    assets: SITE_ASSETS,
    catalog,
    config: SITE_CONFIG,
    locale,
  });
  assert.doesNotMatch(html, /data-thumb-/u);
  const cards = [...html.matchAll(/<a [^>]*data-gallery-card="([^"]+)"[\s\S]*?<\/a>/gu)];
  assert.deepEqual(
    cards.map(([, id]) => id),
    catalog.map(({ id }) => id),
  );
  assert.ok(cards.length > 0);
  for (const [card, id] of cards) {
    const [, src, ...size] = card.match(/<img src="([^"]+)" width="(\d+)" height="(\d+)"/u) ?? [];
    assert.deepEqual(size.map(Number), pictureSize(readPicture(src)), `${locale.code} ${id}`);
  }
}

// A catalog world without its own camera must fail before invoking the renderer.
const missingView = spawnSync(
  process.execPath,
  [
    '--eval',
    `const { ASSET_CATALOG } = require("./scripts/landing/catalog.js");
     ASSET_CATALOG.push({
       id: "beacon_cove",
       sourcePath: "apps/cli/tests/integration/support/fixtures/harbor/assets/worlds/beacon_cove.ashfox"
     });
     process.argv.push("previews.mjs", "beacon_cove");
     import("./apps/site/scripts/previews.mjs");`,
  ],
  { cwd: repoRoot, encoding: 'utf8' },
);
assert.equal(missingView.status, 1);
assert.match(missingView.stderr, /Missing still view for beacon_cove/u);

// The committed stills belong to today's sources; the previews script renders them again.
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const { stills } = JSON.parse(readPicture('/assets-previews/previews.json').toString('utf8'));
const recorded = Object.values(stills).flatMap(({ files }) => Object.entries(files));
for (const [file, digest] of recorded) assert.equal(sha256(readPicture(file)), digest, file);
assert.deepEqual(
  readdirSync(path.join(publicRoot, 'assets-previews')).sort(),
  [...recorded.map(([file]) => path.basename(file)), 'previews.json'].sort(),
);
for (const { id, domain, sourcePath } of catalog) {
  if (galleryDomain(domain).preview !== '3d') continue;
  assert.ok(previewHref({ sourcePath }, 'poster') in stills[id].files, id);
  const source = readFileSync(path.join(repoRoot, sourcePath));
  assert.equal(sha256(source), stills[id].sourceDigest, `Run the previews script for ${id}`);
}
console.log('thumbnail spec parity and cache key tests passed');
