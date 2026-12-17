import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestServer } from './browser/server.mjs';
import { PAGE_SIZE } from '../src/studio/pagination.js';
import { buildCatalogIndex, collectGenres, filterCatalog } from '../src/studio/state.js';

const require = createRequire(import.meta.url);
const siteDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
require('../../../scripts/tests/tsRegister.js').register();
const { ChromeRenderer } = require('../../../apps/cli/src/observe/chrome.ts');

// 1. Pure data: catalog index, genre collection & multi-axis filtering.
{
  const catalog = [
    { id: 'fox', domain: 'model', genre: 'fantasy', tags: ['creature'] },
    { id: 'knight', domain: 'model', genre: 'fantasy', tags: ['character'] },
    { id: 'potion', domain: 'sprite', genre: 'ui', tags: ['item'] },
  ];
  const index = buildCatalogIndex(catalog);
  const ids = (state) => filterCatalog(catalog, index, state).map((e) => e.id);
  assert.deepEqual(collectGenres(catalog, 'all'), ['fantasy', 'ui']);
  assert.deepEqual(collectGenres(catalog, 'sprite'), ['ui']);
  assert.deepEqual(ids({ domain: 'all', genre: 'all', query: '' }), ['fox', 'knight', 'potion']);
  assert.deepEqual(ids({ domain: 'model', genre: 'all', query: 'character' }), ['knight']);
  assert.deepEqual(ids({ domain: 'sprite', genre: 'ui', query: '' }), ['potion']);
  assert.deepEqual(ids({ domain: 'all', genre: 'all', query: 'unmatched' }), []);
  assert.deepEqual(
    filterCatalog([], buildCatalogIndex([]), { domain: 'all', genre: 'all', query: '' }),
    [],
  );
}

// 2. Real Chrome Studio selection, URL normalization, live filtering, popstate & lazy thumbnails
//    reusing the existing Studio test server (`apps/site/scripts/browser/server.mjs`).
const { server } = createTestServer(siteDist);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const chrome = new ChromeRenderer({ observerBundle: null });

try {
  const res = await chrome.withPage(async (page) => {
    const checkUrlCase = async (query, expectedSearch, expectEmpty) => {
      await page.navigate(`${baseUrl}/assets/${query}`);
      return page.evaluate(`(() => {
        const q = (s) => document.querySelector(s);
        const qa = (s) => [...document.querySelectorAll(s)];
        const app = q('[data-studio-app]');
        const vis = qa('[data-gallery-card]').filter((c) => !c.hidden).length;
        return {
          mode: app.dataset.studioMode,
          galleryHidden: q('[data-studio-gallery]').hidden,
          stageHidden: q('[data-studio-stage]').hidden,
          emptyHidden: q('[data-gallery-empty]').hidden,
          search: location.search,
          vis,
        };
      })()`);
    };

    // 2a. Invalid/excluded URL params normalize cleanly to gallery without opening a fallback stage.
    for (const [query, expectedSearch, expectEmpty] of [
      ['?domain=unknown', '', false],
      ['?asset=missing', '', false],
      ['?asset=tideline_heron&q=zzzz_unmatched&page=99', '?q=zzzz_unmatched', true],
      ['?asset=tideline_heron&domain=sprite', '?domain=sprite', false],
    ]) {
      const s = await checkUrlCase(query, expectedSearch, expectEmpty);
      assert.equal(s.mode, 'gallery', query);
      assert.equal(s.galleryHidden, false, query);
      assert.equal(s.stageHidden, true, query);
      assert.equal(s.emptyHidden, !expectEmpty, query);
      assert.equal(s.search, expectedSearch, query);
    }

    // 2b. Live search, domain switch, reset & popstate transitions on real Studio page.
    await page.navigate(`${baseUrl}/assets/?asset=tideline_heron&domain=model`);
    const navOk = await page.evaluate(`(() => {
      const q = (s) => document.querySelector(s);
      const qa = (s) => [...document.querySelectorAll(s)];
      const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
      const ok = (c, m) => { if (!c) throw new Error(m); };
      eq(q('[data-studio-app]').dataset.studioMode, 'stage', 'initial model stage');
      const search = q('[data-studio-search]');
      search.value = 'heron'; search.dispatchEvent(new Event('input', { bubbles: true }));
      eq(q('[data-studio-app]').dataset.studioMode, 'stage', 'matching search keeps stage');
      eq(q('[data-studio-position]').textContent, '1 / 1', 'filtered stage position');
      search.value = 'zzzz_unmatched'; search.dispatchEvent(new Event('input', { bubbles: true }));
      eq(q('[data-studio-app]').dataset.studioMode, 'gallery', 'unmatched search exits stage');
      eq(q('[data-gallery-empty]').hidden, false, 'empty state visible');
      q('[data-gallery-reset]').click();
      eq(q('[data-gallery-empty]').hidden, true, 'reset clears empty state');
      ok(qa('[data-gallery-card]').filter((c) => !c.hidden).length > 0, 'reset shows cards');
      q('[data-gallery-card="tideline_heron"]').click();
      eq(q('[data-studio-app]').dataset.studioMode, 'stage', 'card click opens stage');
      q('[data-domain-tab="sprite"]').click();
      eq(q('[data-studio-app]').dataset.studioMode, 'gallery', 'domain change excludes model -> gallery');
      eq(location.search, '?domain=sprite', 'domain URL synced');

      const pop = (next) => {
        history.pushState(null, '', next);
        window.dispatchEvent(new PopStateEvent('popstate'));
      };
      pop('/assets/?asset=tideline_heron&domain=sprite');
      eq(q('[data-studio-app]').dataset.studioMode, 'gallery', 'popstate excluded asset -> gallery');
      pop('/assets/?asset=enamel_meter&domain=sprite');
      eq(q('[data-studio-app]').dataset.studioMode, 'stage', 'popstate valid sprite -> stage');
      pop('/assets/?asset=missing');
      eq(q('[data-studio-app]').dataset.studioMode, 'gallery', 'popstate missing asset -> gallery');
      return true;
    })()`);
    assert.equal(navOk, true);

    // 2c. Prebuilt lazy thumbnails: detail deep-link fetches zero hidden gallery thumbs;
    //     closing detail returns to its gallery page and activates only that page's thumbs.
    const lastId = `fixture-${PAGE_SIZE * 3}`;
    await page.navigate(`${baseUrl}/test/studio-thumbnails?asset=${lastId}`);
    const thumbOk = await page.evaluate(`((pageSize, lastId) => {
      const q = (s) => document.querySelector(s);
      const qa = (s) => [...document.querySelectorAll(s)];
      const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
      eq(q('[data-studio-app]').dataset.studioMode, 'stage', 'deep-link opens final asset');
      const cards = qa('[data-gallery-card]');
      eq(cards.filter((c) => c.querySelector('img')?.hasAttribute('src')).length, 0, 'detail mode fetches zero hidden gallery thumbs');
      q('[data-studio-back]').click();
      eq(q('[data-studio-app]').dataset.studioMode, 'gallery', 'back returns to gallery');
      eq(location.search, '?page=4', 'back returns to page 4');
      const attached = cards.filter((c) => c.querySelector('img')?.hasAttribute('src')).map((c) => c.dataset.galleryCard);
      eq(JSON.stringify(attached), JSON.stringify([lastId]), 'only page 4 thumb activated');
      const offPage = cards[0].querySelector('img');
      eq(offPage.hidden && !offPage.hasAttribute('src') && Boolean(offPage.dataset.thumbPng), true, 'page 1 thumb still deferred');
      return true;
    })(${PAGE_SIZE}, ${JSON.stringify(lastId)})`);
    return thumbOk;
  });
  assert.equal(res, true);
  console.log(
    'studioSelection: pure catalog filter + real Chrome Studio selection & lazy thumbs verified',
  );
} finally {
  await chrome.close();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
