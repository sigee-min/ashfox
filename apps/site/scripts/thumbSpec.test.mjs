import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localeRegistry } from '../src/locales.mjs';
import { previewHref } from '../src/studio/previews.js';
import { renderAssetsPage } from '../src/templates/assets.mjs';
import { renderLandingPage } from '../src/templates/landing.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const { buildThumbItems } = require(path.join(repoRoot, 'scripts/landing/build/thumbs.js'));
const { galleryDomain } = require(path.join(repoRoot, 'scripts/landing/domains.js'));
const { parseThumbSpec, thumbSpecKey } = require(
  path.join(repoRoot, 'scripts/landing/viewer/thumbSpec.js'),
);

const SITE_ASSETS = {
  css: '/style.css',
  js: '/site.js',
  viewerJs: '/viewer.js',
  studioJs: '/studio.js',
  social: { landing: '/social.png' },
  worldWindows: {
    fantasy_harbor: '/media/catalog/worlds/fantasy-harbor/window.world.json?v=win1',
  },
};
const SITE_CONFIG = { siteOrigin: 'https://ashfox.io' };
const extractImgDataset = (imgTag) =>
  Object.fromEntries(
    [...imgTag.matchAll(/\sdata-([a-z0-9-]+)="([^"]*)"/gu)].map(([, k, v]) => [
      k.replace(/-([a-z0-9])/gu, (_, ch) => ch.toUpperCase()),
      v
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'")
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&'),
    ]),
  );
const findImgBySrc = (html, src) => {
  const m = html.match(
    new RegExp(
      `<img\\b[^>]*data-thumb-src="${src.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}"[^>]*>`,
      'u',
    ),
  );
  assert.ok(m, src);
  return m[0];
};
const makeWorld = (id, structures) => ({
  id,
  domain: 'world',
  name: { en: id, ko: id },
  specs: { en: 'World', ko: '월드' },
  sourcePath: 'docs/showcase/assets/worlds/fantasy_harbor.ashfox',
  sourceHref: '/docs/showcase/assets/worlds/fantasy_harbor.ashfox',
  outputHref: `/media/catalog/worlds/${id}/world.json?v=abc123`,
  ...(structures ? { structures } : {}),
});

for (const bad of ['all', 'unknown', '__proto__'])
  assert.throws(() => buildThumbItems([{ domain: bad }]), /Unknown gallery domain/u);

const settled = makeWorld('fantasy_harbor', {
  well: '/media/catalog/well.glb?v=2',
  tidal_observatory: '/media/catalog/obs.glb?v=1',
});
const bare = makeWorld('alpine_barrens');
const [buildSettled] = buildThumbItems([settled, bare]);
const landingHtml = renderLandingPage({
  assets: SITE_ASSETS,
  catalog: [settled],
  config: SITE_CONFIG,
  locale: localeRegistry.locales[0],
  stdlib: { total: 1 },
});
const domSpec = parseThumbSpec(extractImgDataset(findImgBySrc(landingHtml, settled.outputHref)));
assert.deepEqual(domSpec.structures, buildSettled.structures);
assert.deepEqual(Object.keys(domSpec.structures), ['tidal_observatory', 'well']);
const base = { src: '/w.json?v=1', domain: 'world' };
const withA = { ...base, structures: { a: '/a.glb?v=1', b: '/b.glb?v=2' } };
assert.equal(
  thumbSpecKey(withA),
  thumbSpecKey({ ...base, structures: { b: '/b.glb?v=2', a: '/a.glb?v=1' } }),
);
assert.notEqual(thumbSpecKey(base), thumbSpecKey(withA));
assert.equal(parseThumbSpec({}), null);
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
  const html = renderAssetsPage({ assets: SITE_ASSETS, catalog, config: SITE_CONFIG, locale });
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
