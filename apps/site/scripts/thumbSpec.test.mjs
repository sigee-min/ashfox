import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localeRegistry } from '../src/locales.mjs';
import { PAGE_SIZE } from '../src/studio/pagination.js';
import { renderAssetsPage } from '../src/templates/assets.mjs';
import { renderLandingPage } from '../src/templates/landing.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const { buildThumbItems } = require(path.join(repoRoot, 'scripts/landing/build/thumbs.js'));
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
    floating_orchard: '/media/catalog/worlds/floating-orchard/window.world.json?v=win1',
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
  sourcePath: 'docs/showcase/assets/worlds/floating_orchard.ashfox',
  sourceHref: '/docs/showcase/assets/worlds/floating_orchard.ashfox',
  outputHref: `/media/catalog/worlds/${id}/world.json?v=abc123`,
  ...(structures ? { structures } : {}),
});

// 1. Domain validation, localized tab labels, and thumb classes.
const ids = ['model', 'structure', 'world', 'vfx', 'sprite', 'tile', 'sound'];
for (const bad of ['all', 'unknown', '__proto__'])
  assert.throws(() => buildThumbItems([{ domain: bad }]), /Unknown gallery domain/u);
for (const locale of localeRegistry.locales) {
  const html = renderAssetsPage({
    assets: SITE_ASSETS,
    catalog: ids.map((d) => ({ ...makeWorld(d), domain: d })),
    config: SITE_CONFIG,
    locale,
  });
  assert.match(html, /data-catalog-count>7 /u);
  assert.deepEqual(
    [...html.matchAll(/<img class="thumb-([^"]+)"/gu)].map((m) => m[1]),
    ['3d', '3d', '3d', '3d', 'pixel', 'pixel', 'wave'],
  );
}

// 2. Deferred prebuilt 3D PNGs never emit eager src= on SSR; sprites use loading="lazy".
{
  const prebuilt = Array.from({ length: PAGE_SIZE + 1 }, (_, i) => ({
    ...makeWorld(`asset-${i}`),
    domain: ['model', 'structure', 'vfx', 'world'][i % 4],
    thumbHref: `/media/catalog/thumbs/asset-${i}.png?v=abc`,
  }));
  const catalog = [
    ...prebuilt,
    makeWorld('without-png'),
    {
      ...makeWorld('sprite'),
      domain: 'sprite',
      thumbHref: '/media/catalog/sprite.png',
    },
  ];
  const html = renderAssetsPage({
    assets: SITE_ASSETS,
    catalog,
    config: SITE_CONFIG,
    locale: localeRegistry.locales[0],
  });
  const cards = [
    ...html.matchAll(/(<button[^>]*data-gallery-card="[^"]+"[^>]*>)[\s\S]*?(<img[^>]*>)/gu),
  ];
  assert.equal(cards.length, catalog.length);
  assert.ok(!/\ssrc=/u.test(cards[0][2]) && /\shidden(?:\s|>)/u.test(cards[0][2]));
  assert.equal(/\shidden>/u.test(cards[PAGE_SIZE][1]), true);
  assert.equal(extractImgDataset(cards[prebuilt.length][2]).thumbPending, 'true');
  assert.match(cards.at(-1)[2], /\sloading="lazy"/u);
}

// 3. assets.mjs & landing.mjs structures parity with buildThumbItems + thumbSpecKey & malformed fallback.
const settled = makeWorld('floating_orchard', {
  well: '/media/catalog/well.glb?v=2',
  tidal_observatory: '/media/catalog/obs.glb?v=1',
});
const bare = makeWorld('alpine_barrens');
const [buildSettled, buildBare] = buildThumbItems([settled, bare]);
const assetsHtml = renderAssetsPage({
  assets: SITE_ASSETS,
  catalog: [settled, bare],
  config: SITE_CONFIG,
  locale: localeRegistry.locales[0],
});
for (const html of [
  assetsHtml,
  renderLandingPage({
    assets: SITE_ASSETS,
    catalog: [settled],
    config: SITE_CONFIG,
    locale: localeRegistry.locales[0],
    stdlib: { total: 1 },
  }),
]) {
  const domSpec = parseThumbSpec(extractImgDataset(findImgBySrc(html, settled.outputHref)));
  assert.deepEqual(domSpec.structures, buildSettled.structures);
  assert.deepEqual(Object.keys(domSpec.structures), ['tidal_observatory', 'well']);
}
assert.equal(
  parseThumbSpec(extractImgDataset(findImgBySrc(assetsHtml, bare.outputHref))).structures,
  undefined,
);
assert.equal(buildBare.structures, undefined);

const base = { src: '/w.json?v=1', domain: 'world' };
const withA = { ...base, structures: { a: '/a.glb?v=1', b: '/b.glb?v=2' } };
assert.equal(
  thumbSpecKey(withA),
  thumbSpecKey({ ...base, structures: { b: '/b.glb?v=2', a: '/a.glb?v=1' } }),
);
assert.notEqual(thumbSpecKey(base), thumbSpecKey(withA));
assert.notEqual(thumbSpecKey(base), thumbSpecKey({ ...base, domain: 'model' }));
assert.notEqual(thumbSpecKey(base), thumbSpecKey({ ...base, peakTimeSec: 0.4 }));
assert.equal(parseThumbSpec({}), null);
assert.deepEqual(
  parseThumbSpec({
    thumbSrc: '/w.json',
    thumbDomain: 'world',
    thumbPeak: 'bad',
    thumbStructures: '{bad',
  }),
  { src: '/w.json', domain: 'world' },
);
console.log('thumbnail spec parity and cache key tests passed');
