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

const unescapeHtml = (raw) =>
  raw
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

const extractImgDataset = (imgTag) => {
  const dataset = {};
  for (const [, rawName, rawVal] of imgTag.matchAll(/\sdata-([a-z0-9-]+)="([^"]*)"/gu)) {
    const key = rawName.replace(/-([a-z0-9])/gu, (_, ch) => ch.toUpperCase());
    dataset[key] = unescapeHtml(rawVal);
  }
  return dataset;
};

const findImgTagBySrc = (html, src) => {
  const escapedSrc = src.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = html.match(new RegExp(`<img\\b[^>]*data-thumb-src="${escapedSrc}"[^>]*>`, 'u'));
  assert.ok(match, `expected <img> with data-thumb-src="${src}"`);
  return match[0];
};

const makeWorldEntry = (id, structures) => ({
  id,
  domain: 'world',
  name: { en: id, ko: id },
  specs: { en: 'World', ko: '월드' },
  sourcePath: 'docs/showcase/assets/worlds/floating_orchard.ashfox',
  sourceHref: '/docs/showcase/assets/worlds/floating_orchard.ashfox',
  outputHref: `/media/catalog/worlds/${id}/world.json?v=abc123`,
  ...(structures ? { structures } : {}),
});

const ids = ['model', 'structure', 'world', 'vfx', 'sprite', 'tile', 'sound'];
for (const domain of ['all', 'unknown', '__proto__']) {
  assert.throws(() => buildThumbItems([{ domain }]), /Unknown gallery domain/u);
}
for (const locale of localeRegistry.locales) {
  const catalog = ids.map((domain) => ({ ...makeWorldEntry(domain), domain }));
  const html = renderAssetsPage({ assets: SITE_ASSETS, catalog, config: SITE_CONFIG, locale });
  assert.match(html, /data-catalog-count>7 /u);
  const labels =
    locale.code === 'ko'
      ? ['전체', '모델', '건축물', '월드', 'VFX', '스프라이트', '타일', 'SFX']
      : ['All', 'Models', 'Structures', 'Worlds', 'VFX', 'Sprites', 'Tiles', 'SFX'];
  const tabs =
    /data-domain-tab="([^"]+)" aria-pressed="(true|false)">([^<]+) <span class="tab-count">(\d+)/gu;
  assert.deepEqual(
    [...html.matchAll(tabs)].map((m) => m.slice(1)),
    ['all', ...ids].map((id, i) => [id, String(i === 0), labels[i], i ? '1' : '7']),
  );
  assert.deepEqual(
    [...html.matchAll(/<img class="thumb-([^"]+)"/gu)].map((m) => m[1]),
    ['3d', '3d', '3d', '3d', 'pixel', 'pixel', 'wave'],
  );
}

// Initial HTML must not let the preload scanner fetch prebuilt 3D PNGs before
// the client resolves its active page (including page/filter/asset deep links).
{
  const prebuilt = Array.from({ length: PAGE_SIZE * 2 + 1 }, (_, index) => ({
    ...makeWorldEntry(`asset-${index}`),
    domain: ['model', 'structure', 'vfx', 'world'][index % 4],
    thumbHref: `/media/catalog/thumbs/asset-${index}.png?v=abc&size=1`,
  }));
  const fallback = makeWorldEntry('without-png');
  const sprite = {
    ...makeWorldEntry('sprite'),
    domain: 'sprite',
    thumbHref: '/media/catalog/sprite.png',
  };
  const catalog = [...prebuilt, fallback, sprite];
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
  for (const [index, [, button, img]] of cards.entries()) {
    assert.equal(/\shidden>/u.test(button), index >= PAGE_SIZE, catalog[index].id);
    if (index >= prebuilt.length) continue;
    assert.doesNotMatch(img, /\ssrc=/u, 'prebuilt PNGs activate only in the client');
    assert.match(img, /\shidden(?:\s|>)/u, 'viewer must not schedule deferred PNGs');
    assert.equal(extractImgDataset(img).thumbPng, prebuilt[index].thumbHref);
    assert.equal(extractImgDataset(img).thumbSrc, prebuilt[index].outputHref);
  }
  const fallbackTag = cards[prebuilt.length][2];
  assert.doesNotMatch(fallbackTag, /\ssrc=|\sdata-thumb-png=|\shidden(?:\s|>)/u);
  assert.equal(extractImgDataset(fallbackTag).thumbPending, 'true');
  assert.equal(extractImgDataset(fallbackTag).thumbSrc, fallback.outputHref);
  const spriteTag = cards.at(-1)[2];
  assert.match(spriteTag, /\ssrc="\/media\/catalog\/sprite\.png"/u);
  assert.match(spriteTag, /\sloading="lazy"/u);
}

// 1. assets.mjs: worlds with and without settlements match buildThumbItems structures identically.
{
  const settledStructures = {
    well: '/media/catalog/well.glb?v=222',
    tidal_observatory: '/media/catalog/tidal-observatory.glb?v=111',
  };
  const settledWorld = makeWorldEntry('floating_orchard', settledStructures);
  const bareWorld = makeWorldEntry('alpine_barrens');
  const catalog = [settledWorld, bareWorld];
  const buildById = new Map(buildThumbItems(catalog).map((item) => [item.id, item]));

  const html = renderAssetsPage({
    assets: SITE_ASSETS,
    catalog,
    config: SITE_CONFIG,
    locale: localeRegistry.locales[0],
  });

  const settledTag = findImgTagBySrc(html, settledWorld.outputHref);
  assert.match(settledTag, /\bdata-thumb-structures="/u);
  const settledDomSpec = parseThumbSpec(extractImgDataset(settledTag));
  assert.deepEqual(settledDomSpec.structures, buildById.get(settledWorld.id).structures);
  assert.deepEqual(Object.keys(settledDomSpec.structures), ['tidal_observatory', 'well']);

  const bareTag = findImgTagBySrc(html, bareWorld.outputHref);
  assert.doesNotMatch(bareTag, /\bdata-thumb-structures=/u);
  const bareDomSpec = parseThumbSpec(extractImgDataset(bareTag));
  assert.equal(bareDomSpec.structures, undefined);
  assert.equal(buildById.get(bareWorld.id).structures, undefined);
}

// 2. landing.mjs: stage poster <img> carries structures when present and omits when absent.
{
  const settledWorld = makeWorldEntry('floating_orchard', {
    well: '/media/catalog/well.glb?v=222',
    tidal_observatory: '/media/catalog/tidal-observatory.glb?v=111',
  });
  const [buildSettled] = buildThumbItems([settledWorld]);
  const settledHtml = renderLandingPage({
    assets: SITE_ASSETS,
    catalog: [settledWorld],
    config: SITE_CONFIG,
    locale: localeRegistry.locales[0],
    stdlib: { total: 1 },
  });
  const settledPoster = findImgTagBySrc(settledHtml, settledWorld.outputHref);
  assert.match(settledPoster, /\bdata-thumb-structures="/u);
  const settledPosterSpec = parseThumbSpec(extractImgDataset(settledPoster));
  assert.deepEqual(settledPosterSpec.structures, buildSettled.structures);

  const bareWorld = makeWorldEntry('floating_orchard');
  const [buildBare] = buildThumbItems([bareWorld]);
  const bareHtml = renderLandingPage({
    assets: SITE_ASSETS,
    catalog: [bareWorld],
    config: SITE_CONFIG,
    locale: localeRegistry.locales[0],
    stdlib: { total: 1 },
  });
  const barePoster = findImgTagBySrc(bareHtml, bareWorld.outputHref);
  assert.doesNotMatch(barePoster, /\bdata-thumb-structures=/u);
  const barePosterSpec = parseThumbSpec(extractImgDataset(barePoster));
  assert.equal(barePosterSpec.structures, undefined);
  assert.equal(buildBare.structures, undefined);
}

// 3. Cache keys reflect the full rendering spec including structures, domain, and peakTimeSec.
{
  const base = { src: '/media/catalog/worlds/w/world.json?v=1', domain: 'world' };
  const withStructuresA = {
    ...base,
    structures: {
      tidal_observatory: '/media/catalog/tidal-observatory.glb?v=1',
      well: '/media/catalog/well.glb?v=2',
    },
  };
  const withStructuresReordered = {
    ...base,
    structures: {
      well: '/media/catalog/well.glb?v=2',
      tidal_observatory: '/media/catalog/tidal-observatory.glb?v=1',
    },
  };
  const withStructuresUpdated = {
    ...base,
    structures: {
      tidal_observatory: '/media/catalog/tidal-observatory.glb?v=9',
      well: '/media/catalog/well.glb?v=2',
    },
  };

  assert.notEqual(thumbSpecKey(base), thumbSpecKey(withStructuresA));
  assert.notEqual(thumbSpecKey(withStructuresA), thumbSpecKey(withStructuresUpdated));
  assert.equal(thumbSpecKey(withStructuresA), thumbSpecKey(withStructuresReordered));
  assert.equal(thumbSpecKey(base), thumbSpecKey({ ...base, structures: {} }));
  assert.notEqual(thumbSpecKey(base), thumbSpecKey({ ...base, domain: 'model' }));
  assert.notEqual(thumbSpecKey(base), thumbSpecKey({ ...base, peakTimeSec: 0.4 }));
}

// 4. Malformed or missing DOM dataset values fail safely without throwing.
{
  assert.equal(parseThumbSpec({}), null);
  assert.equal(parseThumbSpec(null), null);
  const badJson = parseThumbSpec({
    thumbSrc: '/media/catalog/worlds/w/world.json',
    thumbDomain: 'world',
    thumbPeak: 'not-a-number',
    thumbStructures: '{corrupt',
  });
  assert.deepEqual(badJson, {
    src: '/media/catalog/worlds/w/world.json',
    domain: 'world',
  });
  const nonObject = parseThumbSpec({
    thumbSrc: '/media/catalog/worlds/w/world.json',
    thumbDomain: 'world',
    thumbStructures: '["not","a","map"]',
  });
  assert.equal(nonObject.structures, undefined);
  const emptyMap = parseThumbSpec({
    thumbSrc: '/media/catalog/worlds/w/world.json',
    thumbDomain: 'world',
    thumbStructures: '{}',
  });
  assert.equal(emptyMap.structures, undefined);
}

console.log('thumbnail spec parity and cache key tests passed');
