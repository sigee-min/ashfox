// The detail view has no list of its own: go back to the gallery and open the asset's card.
const openCard = (q, id) => {
  if (q('[data-studio-app]').dataset.studioMode === 'stage') q('[data-studio-back]').click();
  q(`[data-gallery-card="${id}"]`).click();
};

const checkVisiblePrebuiltThumbs = async ({ until, check }, prebuilt) => {
  const visible = prebuilt.filter(({ card }) => !card.hidden);
  for (const { card, img, href } of visible) {
    check(
      !img.hidden && img.getAttribute('src') === href && !img.hasAttribute('data-thumb-png'),
      `Prebuilt thumbnail for ${card.dataset.galleryCard} was not activated`,
    );
  }
  await until(
    () => visible.every(({ img }) => img.complete && img.naturalWidth > 0),
    'Visible prebuilt thumbnails did not load',
  );
};

const checkInitialPrebuiltThumbs = async (ctx, catalog) => {
  const { w, qa, check } = ctx;
  const hrefs = new Map(catalog.map((entry) => [entry.id, entry.thumbHref]));
  const prebuilt = qa('[data-gallery-card]').flatMap((card) => {
    const img = card.querySelector('img[data-thumb-src]');
    const href = hrefs.get(card.dataset.galleryCard);
    return img && href ? [{ card, img, href }] : [];
  });
  // Without prebuilt PNGs the existing WebGL thumbnail assertions cover the fallback.
  if (!prebuilt.length) return prebuilt;
  const deferred = prebuilt.filter(({ card }) => card.hidden);
  check(deferred.length > 0, 'Expected prebuilt thumbnails beyond the active page');
  await checkVisiblePrebuiltThumbs(ctx, prebuilt);
  for (const { card, img, href } of deferred) {
    check(
      img.hidden && !img.hasAttribute('src') && img.dataset.thumbPng === href,
      `Off-page thumbnail for ${card.dataset.galleryCard} was attached early`,
    );
    const url = new w.URL(href, w.location.href).href;
    check(
      w.performance.getEntriesByName(url, 'resource').length === 0,
      `Off-page thumbnail fetched on initial load: ${url}`,
    );
  }
  return prebuilt;
};

const checkPager = async (ctx, { total, pageSize, visibleCards, prebuilt }) => {
  const { w, q, qa, check } = ctx;
  const pages = Math.ceil(total / pageSize);
  const current = () => q('[data-gallery-page][aria-current="page"]')?.dataset.galleryPage;
  check(!q('[data-gallery-pager]').hidden && current() === '1', 'Pager must start on page 1');
  if (prebuilt.length) {
    q('[data-gallery-page="2"]').click();
    check(current() === '2' && visibleCards() === pageSize, 'Pager did not open page 2');
    await checkVisiblePrebuiltThumbs(ctx, prebuilt);
    const linkedPage = new w.URL(w.location.href);
    linkedPage.searchParams.set('page', '3');
    w.history.pushState(null, '', linkedPage);
    w.dispatchEvent(new w.PopStateEvent('popstate'));
    check(
      current() === '3' && visibleCards() === Math.min(pageSize, total - 2 * pageSize),
      'Linked gallery page was not restored',
    );
    await checkVisiblePrebuiltThumbs(ctx, prebuilt);
  }
  q(`[data-gallery-page="${pages}"]`).click();
  check(
    current() === String(pages) &&
      visibleCards() === total - (pages - 1) * pageSize &&
      w.location.search.includes(`page=${pages}`),
    'Pager did not open the last page',
  );
  await checkVisiblePrebuiltThumbs(ctx, prebuilt);
  q('[data-domain-tab="all"]').click();
  const search = q('[data-studio-search]');
  search.value = 'a';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  check(
    current() === '1' && !w.location.search.includes('page='),
    'Filtering must reset to page 1',
  );
  search.value = '';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  check(qa('[data-gallery-page]').length <= 7, 'Pager must collapse long page lists');
};

const checkPrebuiltGalleryFixture = async ({ w, until, check }) => {
  const frame = document.createElement('iframe');
  frame.style.width = `${w.innerWidth}px`;
  frame.style.height = '1000px';
  const load = async (query) => {
    let loaded = false;
    frame.onload = () => (loaded = true);
    frame.src = `/test/studio-thumbnails${query}`;
    await until(
      () =>
        loaded &&
        frame.contentWindow.location.pathname === '/test/studio-thumbnails' &&
        frame.contentDocument.readyState === 'complete',
      'Prebuilt Studio fixture failed to load',
    );
    const fixture = createContext(frame.contentWindow, frame.contentDocument);
    const catalog = JSON.parse(fixture.q('#asset-catalog-data').textContent);
    const prebuilt = await checkInitialPrebuiltThumbs(fixture, catalog);
    check(prebuilt.length === catalog.length, 'Fixture must use only prebuilt PNG thumbnails');
    return { fixture, prebuilt, total: catalog.length };
  };
  try {
    const initial = load('');
    document.body.append(frame);
    const { fixture, prebuilt, total } = await initial;
    const pageSize = 12;
    const visibleCards = () => prebuilt.filter(({ card }) => !card.hidden).length;
    check(visibleCards() === pageSize, 'Fixture must start on page 1');
    await checkPager(fixture, { total, pageSize, visibleCards, prebuilt });
    fixture.q('[data-domain-tab="structure"]').click();
    check(visibleCards() === pageSize, 'Filtered fixture must fill the first page');
    await checkVisiblePrebuiltThumbs(fixture, prebuilt);
    const linked = await load('?page=2');
    check(
      linked.fixture.q('[data-gallery-page][aria-current="page"]').dataset.galleryPage === '2',
      'Direct page link did not initialize the selected page',
    );
    const linkedCards = linked.prebuilt.filter(({ card }) => !card.hidden);
    check(
      linkedCards.length === pageSize &&
        linkedCards.every(({ card }, i) => card.dataset.galleryCard === `fixture-${pageSize + i}`),
      'Direct page link activated the wrong thumbnails',
    );
  } finally {
    frame.remove();
  }
};

const checkGalleryAndFilters = async (ctx) => {
  const { w, q, qa, until, check } = ctx;
  const catalogData = await (await fetch('/media/catalog/catalog.json')).json();
  const total = catalogData.length;
  check(total === 35, `Expected 35 catalog entries, got ${total}`);
  const domainCounts = Object.entries(
    catalogData.reduce((acc, item) => ((acc[item.domain] = (acc[item.domain] || 0) + 1), acc), {}),
  );
  await until(
    () => qa('[data-gallery-card]').length === total && !q('[data-catalog-row]'),
    `Expected ${total} catalog items`,
  );
  check(
    q('[data-studio-app]').dataset.studioMode === 'gallery' && !q('[data-studio-gallery]').hidden,
    'Gallery must be default without ?asset=',
  );
  const visibleCards = () =>
    qa('[data-gallery-card]').filter((c) => !c.hidden && w.getComputedStyle(c).display !== 'none')
      .length;
  // The gallery shows one page of PAGE_SIZE cards at a time.
  const pageSize = 12;
  const onPage = (count) => Math.min(count, pageSize);
  check(visibleCards() === onPage(total), `Expected ${onPage(total)} visible cards initially`);
  const prebuilt = await checkInitialPrebuiltThumbs(ctx, catalogData);
  for (const [domain, expected] of [...domainCounts, ['all', total]]) {
    q(`[data-domain-tab="${domain}"]`).click();
    check(
      visibleCards() === onPage(expected),
      `Expected ${onPage(expected)} cards for domain ${domain}, got ${visibleCards()}`,
    );
    await checkVisiblePrebuiltThumbs(ctx, prebuilt);
  }
  await checkPager(ctx, { total, pageSize, visibleCards, prebuilt });
  const search = q('[data-studio-search]');
  search.value = 'zzzz_missing_asset';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  await until(
    () => visibleCards() === 0 && !q('[data-gallery-empty]').hidden,
    'Empty state did not appear',
  );
  q('[data-gallery-reset]').click();
  await until(
    () => visibleCards() === onPage(total) && q('[data-gallery-empty]').hidden,
    'Reset filters failed',
  );
  await checkPrebuiltGalleryFixture(ctx);
  return total;
};

const checkGalleryThumbnails = async ({ w, q, qa, until, check }) => {
  const verifyVisibleCards = async (label, limitCount, requireThumbSrc) => {
    const cards = qa('[data-gallery-card]')
      .filter((c) => !c.hidden && w.getComputedStyle(c).display !== 'none')
      .slice(0, limitCount);
    check(cards.length > 0, `No visible gallery cards for ${label}`);
    for (const card of cards) {
      card.scrollIntoView({ behavior: 'instant', block: 'center' });
      const img = card.querySelector('img');
      check(img, `Card ${card.dataset.galleryCard} (${label}) missing <img>`);
      if (requireThumbSrc) {
        const thumbSrc = img.dataset.thumbSrc || '';
        check(
          thumbSrc.startsWith('/media/catalog/'),
          `3D card ${card.dataset.galleryCard} (${label}) missing data-thumb-src: ${thumbSrc}`,
        );
      }
      await until(
        () => Boolean(img.getAttribute('src')) && img.complete && img.naturalWidth > 0,
        `Card ${card.dataset.galleryCard} (${label}) thumbnail image failed to load`,
        150,
      );
      const src = img.getAttribute('src') || '';
      check(
        requireThumbSrc
          ? (src.startsWith('/media/catalog/') ||
              src.startsWith('blob:') ||
              src.startsWith('data:image/png')) &&
              !/\.svg(?:\?|$)/iu.test(src)
          : src.startsWith('/media/catalog/'),
        `Card ${card.dataset.galleryCard} (${label}) invalid img src: ${src}`,
      );
    }
  };
  await verifyVisibleCards('models-initial', 5, true);
  for (const domain of ['structure', 'vfx', 'world']) {
    q(`[data-domain-tab="${domain}"]`).click();
    await verifyVisibleCards(domain, 3, true);
  }
  for (const domain of ['sprite', 'tile', 'sound']) {
    q(`[data-domain-tab="${domain}"]`).click();
    await verifyVisibleCards(domain, 2, false);
  }
  q('[data-domain-tab="all"]').click();
};

const check2dStages = async ({ w, q, until, check }) => {
  openCard(q, 'stitched_panel');
  await until(
    () => !q('[data-stage-2d]').hidden && !q('[data-nineslice-stage]').hidden,
    '9-slice stage failed',
  );
  const nsSlider = q('[data-nineslice-width]');
  nsSlider.value = '300';
  nsSlider.dispatchEvent(new w.Event('input', { bubbles: true }));
  check(
    q('[data-nineslice-box]').style.width === '300px',
    '9-slice width slider did not resize preview',
  );
  openCard(q, 'reed_mat');
  await until(() => !q('[data-inspector-tile]').hidden, 'Reed mat 3x3 tile failed');
  q('[data-2d-tile-toggle]').click();
  check(
    q('[data-inspector-tile]').hidden && !q('[data-inspector-sprite]').hidden,
    'Tile 1x/3x3 toggle failed',
  );
};

const checkMenuSpace = ({ w, d, q, check }, selector) => {
  const target = q(selector);
  target.focus();
  check(d.activeElement === target, `Cannot focus ${selector}`);
  const url = w.location.href;
  const event = new w.KeyboardEvent('keydown', {
    key: ' ',
    code: 'Space',
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  check(!event.defaultPrevented, `Studio intercepted Space on ${selector}`);
  check(w.location.href === url, 'Space on a menu changed the asset');
};

const checkAudioAndInspectorTabs = async ({ w, d, q, qa, until, check }) => {
  openCard(q, 'glass_chime');
  await until(
    () => !q('[data-stage-audio]').hidden && q('[data-audio-canvas]'),
    'Audio stage failed',
  );
  const audio = q('[data-studio-audio]');
  const playBtn = q('[data-audio-play]');
  checkMenuSpace({ w, d, q, check }, '[data-language-menu] summary');
  check(audio.paused && audio.preload === 'none', 'Audio must not autoplay');
  check(playBtn.getAttribute('aria-pressed') === 'false', 'Audio play button must start unpressed');
  q('[data-audio-loop]').click();
  check(
    audio.loop === true && q('[data-audio-loop]').getAttribute('aria-pressed') === 'true',
    'Audio loop toggle failed',
  );
  q('[data-audio-variant="alternate"]').click();
  check(
    audio.src.includes('glass-chime-alternate.wav') &&
      q('[data-audio-variant="alternate"]').getAttribute('aria-pressed') === 'true',
    'Audio alternate seed switch failed',
  );
  q('[data-audio-variant="base"]').click();
  check(
    audio.src.includes('glass-chime.wav') &&
      q('[data-audio-variant="base"]').getAttribute('aria-pressed') === 'true',
    'Audio base seed switch failed',
  );
  playBtn.click();
  audio.pause();
  check(playBtn.getAttribute('aria-pressed') === 'false', 'Audio pause DOM state did not reset');
  const canvas = q('[data-audio-canvas]');
  const rect = canvas.getBoundingClientRect();
  canvas.dispatchEvent(
    new w.PointerEvent('pointerdown', {
      clientX: rect.left + rect.width * 0.5,
      clientY: rect.top + 20,
      bubbles: true,
    }),
  );

  q('[data-inspector-tab="source"]').click();
  await until(
    () => qa('[data-inspector-code] .code-line').length > 5,
    'Syntax-highlighted source lines missing',
  );
  q('[data-inspector-tab="specs"]').click();
  check(
    !q('[data-panel-specs]').hidden && qa('[data-specs-table] dt').length >= 3,
    'Specs tab failed',
  );
  q('[data-inspector-tab="use"]').click();
  check(
    !q('[data-panel-use]').hidden && qa('[data-use-snippets] .use-card').length >= 4,
    'Use snippets tab failed',
  );

  let copied = '';
  Object.defineProperty(w.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (t) => {
        copied = t;
      },
    },
  });
  q('[data-copy-asset-prompt]').click();
  await until(() => copied.includes('https://ashfox.io/agent.md'), 'Agent prompt copy failed');
};

export const studioStageHelpers = {
  checkMenuSpace,
  openCard,
  checkVisiblePrebuiltThumbs,
  checkInitialPrebuiltThumbs,
  checkPrebuiltGalleryFixture,
  checkPager,
  checkGalleryAndFilters,
  checkGalleryThumbnails,
  check2dStages,
  checkAudioAndInspectorTabs,
};
