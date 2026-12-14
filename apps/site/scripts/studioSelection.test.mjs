import assert from 'node:assert/strict';
import {
  applyStudioState,
  closeDetail,
  goToPage,
  openAsset,
  resetFilters,
  stepSelection,
} from '../src/studio/app/controller.js';
import { queryStudioElements } from '../src/studio/app/header.js';
import { bindStudioEvents } from '../src/studio/app/shortcuts.js';
import { PAGE_SIZE } from '../src/studio/pagination.js';
import { initGallery } from '../src/studio/gallery.js';
import { initStage } from '../src/studio/stage.js';
import { buildCatalogIndex, readInitialState } from '../src/studio/state.js';

const catalog = [
  { id: 'fox', domain: 'model', genre: 'fantasy', tags: ['creature'] },
  { id: 'knight', domain: 'model', genre: 'fantasy', tags: ['character'] },
  { id: 'potion', domain: 'sprite', genre: 'ui', tags: ['item'] },
];

const element = (dataset = {}) => {
  const listeners = new Map();
  return {
    dataset,
    hidden: false,
    value: '',
    textContent: '',
    classList: { toggle() {} },
    setAttribute() {},
    addEventListener: (type, fn) => listeners.set(type, fn),
    emit(type) {
      listeners.get(type)?.({ target: this });
    },
  };
};

const galleryCard = (entry) => {
  const card = element({ galleryCard: entry.id });
  const image = element(
    entry.thumbHref
      ? { thumbPng: entry.thumbHref }
      : { thumbSrc: entry.outputHref, thumbPending: 'true' },
  );
  image.hidden = Boolean(entry.thumbHref);
  const requests = [];
  Object.defineProperty(image, 'src', {
    get: () => requests.at(-1),
    set: (url) => requests.push(url),
  });
  return {
    ...card,
    image,
    requests,
    querySelector: (sel) =>
      sel === 'img[data-thumb-png]' && image.dataset.thumbPng ? image : null,
  };
};

const createRoot = (entries) => {
  const cards = entries.map(galleryCard);
  const domains = ['all', 'model', 'sprite'].map((domainTab) => element({ domainTab }));
  const elements = new Map(
    [
      'studio-search',
      'catalog-count',
      'studio-gallery',
      'gallery-empty',
      'gallery-reset',
      'studio-stage',
      'studio-position',
    ].map((key) => [`[data-${key}]`, element()]),
  );
  elements.set('[data-studio-step="-1"]', element());
  elements.set('[data-studio-step="1"]', element());
  const root = {
    dataset: {},
    querySelector: (sel) => elements.get(sel) || null,
    querySelectorAll: (sel) =>
      sel === '[data-gallery-card]' ? cards : sel === '[data-domain-tab]' ? domains : [],
  };
  return { root, cards, domains };
};

const withStudio = (entries, search, exercise) => {
  const windowEvents = new Map();
  const historyCalls = [];
  const window = {
    location: new URL(`https://ashfox.test/assets/${search}`),
    addEventListener: (type, fn) => windowEvents.set(type, fn),
  };
  window.history = Object.fromEntries(
    ['pushState', 'replaceState'].map((method) => [
      method,
      (_state, _title, url) => {
        historyCalls.push(method);
        window.location = new URL(url);
      },
    ]),
  );
  globalThis.window = window;
  globalThis.document = { addEventListener() {}, pointerLockElement: null };
  try {
    const { root, cards, domains } = createRoot(entries);
    const ctx = {
      state: readInitialState(entries),
      catalog: entries,
      catalogIndex: buildCatalogIndex(entries),
      els: queryStudioElements(root),
      copy: {},
    };
    ctx.galleryApi = initGallery(root, {
      copy: ctx.copy,
      onOpenAsset: (id) => openAsset(ctx, id),
      onResetFilters: () => resetFilters(ctx),
      onPage: (page) => goToPage(ctx, page),
    });
    ctx.stageApi = initStage(root, {
      lang: 'en',
      copy: ctx.copy,
      onBack: () => closeDetail(ctx),
      onStep: (step) => stepSelection(ctx, step),
    });
    const shown = [];
    const showAsset = ctx.stageApi.showAsset;
    ctx.stageApi.showAsset = (entry) => {
      assert.equal(ctx.state.mode, 'stage');
      assert.equal(entry.id, ctx.state.id);
      assert.ok(ctx.visibleEntries.includes(entry), 'only a visible entry may be rendered');
      shown.push(entry.id);
      showAsset(entry);
    };
    bindStudioEvents(ctx);
    applyStudioState(ctx, { reloadAsset: ctx.state.mode === 'stage' });
    const navigate = (nextSearch) => {
      window.location = new URL(`https://ashfox.test/assets/${nextSearch}`);
      windowEvents.get('popstate')();
    };
    exercise({ ctx, cards, domains, shown, navigate, historyCalls });
  } finally {
    delete globalThis.document;
    delete globalThis.window;
  }
};

const assertGallery = (ctx, expectedIds, expectedSearch) => {
  const { root, countBadge } = ctx.els;
  assert.equal(ctx.state.mode, 'gallery');
  assert.equal(ctx.state.id, '');
  assert.deepEqual(
    ctx.visibleEntries.map((entry) => entry.id),
    expectedIds,
  );
  assert.equal(root.dataset.studioMode, 'gallery', 'header filters must be available');
  assert.equal(root.querySelector('[data-studio-gallery]').hidden, false);
  assert.equal(root.querySelector('[data-gallery-empty]').hidden, expectedIds.length > 0);
  assert.equal(root.querySelector('[data-studio-stage]').hidden, true);
  assert.equal(root.querySelector('[data-studio-position]').textContent, '');
  assert.equal(countBadge.textContent, `${expectedIds.length} assets`);
  assert.equal(window.location.search, expectedSearch);
};

const assertStage = (ctx, id, position, total) => {
  const { root } = ctx.els;
  assert.equal(ctx.state.mode, 'stage');
  assert.equal(ctx.state.id, id);
  assert.equal(ctx.visibleEntries[position - 1].id, id);
  assert.equal(root.dataset.studioMode, 'stage');
  assert.equal(root.querySelector('[data-studio-gallery]').hidden, true);
  assert.equal(root.querySelector('[data-studio-stage]').hidden, false);
  assert.equal(root.querySelector('[data-studio-position]').textContent, `${position} / ${total}`);
  assert.equal(root.querySelector('[data-studio-step="1"]').disabled, total < 2);
  assert.equal(window.location.searchParams.get('asset'), id);
};

for (const [entries, search, ids, normalized] of [
  [catalog, '?domain=unknown', ['fox', 'knight', 'potion'], ''],
  [catalog, '', ['fox', 'knight', 'potion'], ''],
  [catalog, '?asset=fox&q=unmatched&page=99', [], '?q=unmatched'],
  [catalog, '?asset=missing', ['fox', 'knight', 'potion'], ''],
  [catalog, '?asset=fox&q=knight', ['knight'], '?q=knight'],
  [catalog, '?asset=fox&domain=sprite', ['potion'], '?domain=sprite'],
  [catalog, '?asset=fox&genre=ui', ['potion'], '?genre=ui'],
  [[], '?asset=fox', [], ''],
  [[], '?asset=missing&q=unmatched', [], '?q=unmatched'],
  [[], '', [], ''],
]) {
  withStudio(entries, search, ({ ctx, shown, historyCalls }) => {
    assertGallery(ctx, ids, normalized);
    if (!normalized) assert.equal(ctx.state.domain, 'all');
    assert.equal(ctx.state.page, 1);
    assert.deepEqual(shown, [], 'invalid or invisible selections never load a fallback');
    assert.ok(historyCalls.every((method) => method === 'replaceState'));
  });
}

withStudio(catalog, '?asset=knight&domain=model', ({ ctx, cards, domains, shown }) => {
  assertStage(ctx, 'knight', 2, 2);
  const search = ctx.els.searchInput;
  search.value = 'character';
  search.emit('input');
  assertStage(ctx, 'knight', 1, 1);
  assert.deepEqual(shown, ['knight', 'knight']);

  document.pointerLockElement = {};
  assert.equal(ctx.stageApi.isFlyMode(), true);
  search.value = 'unmatched';
  search.emit('input');
  assertGallery(ctx, [], '?domain=model&q=unmatched');
  assert.equal(ctx.state.page, 1);
  assert.ok(cards.every((card) => card.hidden));
  assert.equal(ctx.stageApi.isFlyMode(), false, 'deactivating the stage clears its selection');
  assert.deepEqual(shown, ['knight', 'knight']);
  document.pointerLockElement = null;

  ctx.els.root.querySelector('[data-gallery-reset]').emit('click');
  assertGallery(ctx, ['fox', 'knight', 'potion'], '');
  assert.ok(cards.every((card) => !card.hidden));
  cards[0].emit('click');
  assertStage(ctx, 'fox', 1, 3);
  domains[2].emit('click');
  assertGallery(ctx, ['potion'], '?domain=sprite');
  assert.deepEqual(shown, ['knight', 'knight', 'fox']);

  cards[2].emit('click');
  assertStage(ctx, 'potion', 1, 1);
  openAsset(ctx, 'missing');
  assertGallery(ctx, ['potion'], '?domain=sprite');
  assert.deepEqual(shown, ['knight', 'knight', 'fox', 'potion']);
});

withStudio(catalog, '?asset=fox', ({ ctx, shown, navigate, historyCalls }) => {
  assertStage(ctx, 'fox', 1, 3);
  navigate('?asset=fox&q=unmatched');
  assertGallery(ctx, [], '?q=unmatched');
  navigate('?asset=missing');
  assertGallery(ctx, ['fox', 'knight', 'potion'], '');
  navigate('?asset=knight&domain=model');
  assertStage(ctx, 'knight', 2, 2);
  navigate('?asset=knight&domain=sprite');
  assertGallery(ctx, ['potion'], '?domain=sprite');
  navigate('?asset=potion&domain=sprite');
  assertStage(ctx, 'potion', 1, 1);
  navigate('?domain=model');
  assertGallery(ctx, ['fox', 'knight'], '?domain=model');
  assert.deepEqual(shown, ['fox', 'knight', 'potion']);
  assert.ok(historyCalls.every((method) => method === 'replaceState'));
});

const paged = Array.from({ length: PAGE_SIZE * 2 + 1 }, (_, i) => ({
  id: `asset-${i}`,
  domain: 'model',
  thumbHref: `/media/catalog/thumbs/asset-${i}.png`,
}));
const assertAttached = (cards, indices) => {
  for (const [index, card] of cards.entries()) {
    const expected = indices.includes(index);
    assert.deepEqual(card.requests, expected ? [paged[index].thumbHref] : [], paged[index].id);
    assert.equal(card.image.hidden, !expected);
    assert.equal(card.image.dataset.thumbPng, expected ? undefined : paged[index].thumbHref);
  }
};
const pageOne = paged.slice(0, PAGE_SIZE).map((_, i) => i);
const pageTwo = pageOne.map((i) => i + PAGE_SIZE);
const finalIndex = paged.length - 1;

withStudio(paged, '', ({ ctx, cards }) => {
  assertAttached(cards, pageOne);
  goToPage(ctx, 2);
  assertAttached(cards, [...pageOne, ...pageTwo]);
  goToPage(ctx, 1);
  assertAttached(cards, [...pageOne, ...pageTwo]); // No duplicate requests on revisit.
  const search = ctx.els.searchInput;
  search.value = 'unmatched';
  search.emit('input');
  assertAttached(cards, [...pageOne, ...pageTwo]);
  search.value = `asset-${finalIndex}`;
  search.emit('input');
  assertAttached(cards, [...pageOne, ...pageTwo, finalIndex]);
  assert.deepEqual(
    cards.filter((card) => !card.hidden),
    [cards[finalIndex]],
  );
});

withStudio(paged, '?page=2', ({ cards, navigate }) => {
  assertAttached(cards, pageTwo);
  navigate('?page=99');
  assertAttached(cards, [...pageTwo, finalIndex]);
  navigate('?q=asset-0');
  assertAttached(cards, [...pageTwo, finalIndex, 0]);
});

withStudio(paged, `?asset=asset-${finalIndex}`, ({ ctx, cards }) => {
  assertStage(ctx, `asset-${finalIndex}`, paged.length, paged.length);
  assertAttached(cards, []); // Detail mode does not fetch hidden gallery previews.
  closeDetail(ctx);
  assertGallery(
    ctx,
    paged.map((entry) => entry.id),
    '?page=3',
  );
  assert.equal(ctx.state.page, 3, 'closing a valid detail returns to its gallery page');
  assertAttached(cards, [finalIndex]);
});

// The viewer must re-observe a newly revealed fallback card, not receive a
// prebuilt image with an unassigned src or run while the detail stage is open.
{
  const fallback = { id: 'fallback', domain: 'model', outputHref: '/media/catalog/fallback.glb' };
  const entries = [...paged.slice(0, PAGE_SIZE), paged[PAGE_SIZE], fallback];
  const { root, cards } = createRoot(entries);
  const observed = [];
  globalThis.window = {
    ashfoxViewer: {
      observeThumbnails(section) {
        assert.equal(section.hidden, false);
        const visible = cards.filter((card) => !card.hidden);
        assert.ok(visible.every((card) => !card.image.dataset.thumbPng));
        observed.push(visible.map((card) => card.dataset.galleryCard));
      },
    },
    location: new URL('https://ashfox.test/assets/?fastLayout=1'),
  };
  try {
    const gallery = initGallery(root, {});
    gallery.update(entries, 2, false);
    assert.deepEqual(observed, []);
    assert.deepEqual(cards[PAGE_SIZE].requests, []);
    gallery.update(entries, 2, true);
    assert.deepEqual(observed, [[paged[PAGE_SIZE].id, fallback.id]]);
    assert.deepEqual(cards[PAGE_SIZE].requests, [paged[PAGE_SIZE].thumbHref]);
    assert.deepEqual(cards.at(-1).requests, []);
    assert.equal(cards.at(-1).image.dataset.thumbPending, 'true');
  } finally {
    delete globalThis.window;
  }
}
