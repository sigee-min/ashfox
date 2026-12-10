import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localeRegistry } from '../src/locales.mjs';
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
    thornhold_basin: '/media/catalog/worlds/thornhold-basin/window.world.json?v=win1',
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
  sourcePath: 'showcase/assets/worlds/thornhold_basin.ashfox',
  sourceHref: '/showcase/assets/worlds/thornhold_basin.ashfox',
  outputHref: `/media/catalog/worlds/${id}/world.json?v=abc123`,
  ...(structures ? { structures } : {}),
});

// 1. assets.mjs: worlds with and without settlements match buildThumbItems structures identically.
{
  const settledStructures = {
    well: '/media/catalog/well.glb?v=222',
    tavern: '/media/catalog/tavern.glb?v=111',
  };
  const settledWorld = makeWorldEntry('thornhold_basin', settledStructures);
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
  assert.deepEqual(Object.keys(settledDomSpec.structures), ['tavern', 'well']);

  const bareTag = findImgTagBySrc(html, bareWorld.outputHref);
  assert.doesNotMatch(bareTag, /\bdata-thumb-structures=/u);
  const bareDomSpec = parseThumbSpec(extractImgDataset(bareTag));
  assert.equal(bareDomSpec.structures, undefined);
  assert.equal(buildById.get(bareWorld.id).structures, undefined);
}

// 2. landing.mjs: stage poster <img> carries structures when present and omits when absent.
{
  const settledWorld = makeWorldEntry('thornhold_basin', {
    well: '/media/catalog/well.glb?v=222',
    tavern: '/media/catalog/tavern.glb?v=111',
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

  const bareWorld = makeWorldEntry('thornhold_basin');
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
    structures: { tavern: '/media/catalog/tavern.glb?v=1', well: '/media/catalog/well.glb?v=2' },
  };
  const withStructuresReordered = {
    ...base,
    structures: { well: '/media/catalog/well.glb?v=2', tavern: '/media/catalog/tavern.glb?v=1' },
  };
  const withStructuresUpdated = {
    ...base,
    structures: { tavern: '/media/catalog/tavern.glb?v=9', well: '/media/catalog/well.glb?v=2' },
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
