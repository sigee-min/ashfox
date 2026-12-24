// A phone shows either the list or the open asset; wider screens keep the list in place.
const openCard = (q, id) => {
  if (!q('[data-studio-gallery]').checkVisibility()) q('[data-studio-back]').click();
  q(`[data-gallery-card="${id}"]`).click();
};

const checkVisiblePictures = async ({ until, check }, pictures) => {
  const visible = pictures.filter(({ card }) => !card.hidden);
  for (const { card, img } of visible) {
    check(card.checkVisibility(), `Row is not shown: ${card.dataset.galleryCard}`);
    img.scrollIntoView({ behavior: 'instant', block: 'nearest' });
    await until(
      () => img.complete && img.naturalWidth > 0,
      `List picture did not load: ${card.dataset.galleryCard}`,
    );
  }
};

const checkInitialPictures = async (ctx) => {
  const pictures = ctx
    .qa('[data-gallery-card]')
    .map((card) => ({ card, img: card.querySelector('img') }));
  const deferred = pictures.filter(({ card }) => card.hidden);
  ctx.check(deferred.length > 0, 'Expected rows on later pages');
  await checkVisiblePictures(ctx, pictures);
  const shown = new Set(pictures.filter(({ card }) => !card.hidden).map(({ img }) => img.src));
  const fetched = ctx.w.performance.getEntriesByType('resource').map(({ name }) => name);
  for (const { img } of deferred)
    ctx.check(
      shown.has(img.src) || !fetched.includes(img.src),
      `Picture of a later page fetched early: ${img.src}`,
    );
  ctx.check(
    !fetched.some((url) =>
      /\/viewer-|(?:\.(?:glb|ktx2|wasm|jsonl|pack)|\/current\.json)(?:\?|$)/u.test(url),
    ),
    'The list must not request the viewer or 3D files',
  );
  return pictures;
};

const checkPager = async (ctx, { total, pageSize, visibleCards, pictures }) => {
  const { w, q, qa, check } = ctx;
  const pages = Math.ceil(total / pageSize);
  const current = () => q('[data-gallery-page][aria-current="page"]')?.dataset.galleryPage;
  check(!q('[data-gallery-pager]').hidden && current() === '1', 'Pager must start on page 1');
  q('[data-gallery-page="2"]').click();
  check(current() === '2' && visibleCards() === pageSize, 'Pager did not open page 2');
  await checkVisiblePictures(ctx, pictures);
  const linked = new w.URL(w.location.href);
  linked.searchParams.set('page', '3');
  w.history.pushState(null, '', linked);
  w.dispatchEvent(new w.PopStateEvent('popstate'));
  check(
    current() === '3' && visibleCards() === Math.min(pageSize, total - 2 * pageSize),
    'Linked gallery page not restored',
  );
  await checkVisiblePictures(ctx, pictures);
  q(`[data-gallery-page="${pages}"]`).click();
  check(
    current() === String(pages) &&
      visibleCards() === total - (pages - 1) * pageSize &&
      w.location.search.includes(`page=${pages}`),
    'Pager did not open last page',
  );
  await checkVisiblePictures(ctx, pictures);
  q('[data-domain-tab="all"]').click();
  const search = q('[data-studio-search]');
  search.value = 'a';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  check(current() === '1' && !w.location.search.includes('page='), 'Filter must reset to page 1');
  search.value = '';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  check(qa('[data-gallery-page]').length <= 7, 'Pager must collapse long page lists');
};

const checkGalleryAndFilters = async (ctx) => {
  const { w, q, qa, until, check } = ctx;
  const catalogData = await (await fetch('/media/catalog/catalog.json')).json();
  const showcaseWs = await (await fetch('/showcase/.ashfoxworkspace')).json();
  const expectedIds = showcaseWs.exports.map((e) => e.name).sort();
  const actualIds = catalogData.map((e) => e.id).sort();
  const total = catalogData.length;
  check(
    total === expectedIds.length && expectedIds.every((id, i) => actualIds[i] === id),
    `Catalog mismatch vs showcase exports: ${total} vs ${expectedIds.length}`,
  );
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
  const pageSize = 12;
  const onPage = (count) => Math.min(count, pageSize);
  const visibleCards = () =>
    qa('[data-gallery-card]').filter((c) => !c.hidden && w.getComputedStyle(c).display !== 'none')
      .length;
  check(visibleCards() === onPage(total), 'Initial visible card count mismatch');
  const pictures = await checkInitialPictures(ctx);
  for (const [domain, expected] of [...domainCounts, ['all', total]]) {
    q(`[data-domain-tab="${domain}"]`).click();
    check(visibleCards() === onPage(expected), `Card count mismatch for ${domain}`);
    await checkVisiblePictures(ctx, pictures);
  }
  await checkPager(ctx, { total, pageSize, visibleCards, pictures });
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
  const frame = document.createElement('iframe');
  frame.style.cssText = `width:${w.innerWidth}px;height:1000px`;
  const loadFixture = async (query) => {
    let loaded = false;
    frame.onload = () => (loaded = true);
    frame.src = `/test/studio-thumbnails${query}`;
    await until(
      () =>
        loaded &&
        frame.contentWindow.location.pathname === '/test/studio-thumbnails' &&
        frame.contentDocument.readyState === 'complete',
      'Studio fixture failed to load',
    );
    const fixture = createContext(frame.contentWindow, frame.contentDocument);
    const catalog = JSON.parse(fixture.q('#asset-catalog-data').textContent);
    const fixturePictures = await checkInitialPictures(fixture);
    check(fixturePictures.length === catalog.length, 'Every fixture row needs a picture');
    return { fixture, pictures: fixturePictures, total: catalog.length };
  };
  try {
    const initial = loadFixture('');
    document.body.append(frame);
    const fx = await initial;
    const countVisible = () => fx.pictures.filter(({ card }) => !card.hidden).length;
    check(countVisible() === pageSize, 'Fixture must start on page 1');
    await checkPager(fx.fixture, {
      total: fx.total,
      pageSize,
      visibleCards: countVisible,
      pictures: fx.pictures,
    });
    fx.fixture.q('[data-domain-tab="structure"]').click();
    check(countVisible() === pageSize, 'Filtered fixture must fill the first page');
    await checkVisiblePictures(fx.fixture, fx.pictures);
    const linked = await loadFixture('?page=2');
    check(
      linked.fixture.q('[data-gallery-page][aria-current="page"]').dataset.galleryPage === '2',
      'Direct page link did not initialize selected page',
    );
    const linkedCards = linked.pictures.filter(({ card }) => !card.hidden);
    check(
      linkedCards.length === pageSize &&
        linkedCards.every(({ card }, i) => card.dataset.galleryCard === `fixture-${pageSize + i}`),
      'Direct page link shows the wrong rows',
    );
  } finally {
    frame.remove();
  }
  return total;
};

const checkGalleryThumbnails = async ({ q, qa, until, check }) => {
  const still = /^\/assets-previews\/[a-z-]+-thumb\.webp$/u;
  for (const [domain, source] of [
    ['model', still],
    ['structure', still],
    ['vfx', still],
    ['world', still],
    ['sprite', /^\/media\/catalog\/[a-z-]+\.png/u],
    ['tile', /^\/media\/catalog\/[a-z-]+\.png/u],
    ['sound', /^\/media\/catalog\/[a-z-]+\.svg/u],
  ]) {
    q(`[data-domain-tab="${domain}"]`).click();
    const cards = qa('[data-gallery-card]').filter((card) => card.checkVisibility());
    check(cards.length > 0, `No visible gallery cards for ${domain}`);
    for (const card of cards) {
      card.scrollIntoView({ behavior: 'instant', block: 'center' });
      const img = card.querySelector('img');
      check(source.test(img.getAttribute('src')), `Invalid img src: ${img.getAttribute('src')}`);
      await until(
        () => img.complete && img.naturalWidth > 0,
        `Card ${card.dataset.galleryCard} picture failed to load`,
        150,
      );
    }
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
  check(q('[data-nineslice-box]').style.width === '300px', '9-slice width slider failed');
  openCard(q, 'reed_mat');
  await until(() => !q('[data-inspector-tile]').hidden, 'Reed mat must start repeated');
  q('[data-2d-tile-toggle]').click();
  check(
    q('[data-inspector-tile]').hidden && !q('[data-inspector-sprite]').hidden,
    'Tile repeat toggle failed',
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
  check(
    !event.defaultPrevented && w.location.href === url,
    `Studio intercepted Space on ${selector}`,
  );
};

const checkAudioAndInspectorTabs = async (ctx) => {
  const { w, q, qa, until, check, mockClipboard } = ctx;
  openCard(q, 'glass_chime');
  await until(
    () => !q('[data-stage-audio]').hidden && q('[data-audio-canvas]'),
    'Audio stage failed',
  );
  const audio = q('[data-studio-audio]');
  const playBtn = q('[data-audio-play]');
  checkMenuSpace(ctx, '[data-language-menu] summary');
  check(audio.paused && audio.preload === 'none', 'Audio must not autoplay');
  check(playBtn.getAttribute('aria-pressed') === 'false', 'Audio play must start unpressed');
  q('[data-audio-loop]').click();
  check(
    audio.loop && q('[data-audio-loop]').getAttribute('aria-pressed') === 'true',
    'Loop toggle failed',
  );
  for (const [variant, file] of [
    ['alternate', 'glass-chime-alternate.wav'],
    ['base', 'glass-chime.wav'],
  ]) {
    q(`[data-audio-variant="${variant}"]`).click();
    check(
      audio.src.includes(file) &&
        q(`[data-audio-variant="${variant}"]`).getAttribute('aria-pressed') === 'true',
      `Audio ${variant} switch failed`,
    );
  }
  playBtn.click();
  audio.pause();
  check(playBtn.getAttribute('aria-pressed') === 'false', 'Audio pause did not reset aria-pressed');
  const rect = q('[data-audio-canvas]').getBoundingClientRect();
  q('[data-audio-canvas]').dispatchEvent(
    new w.PointerEvent('pointerdown', {
      clientX: rect.left + rect.width * 0.5,
      clientY: rect.top + 20,
      bubbles: true,
    }),
  );
  q('[data-inspector-tab="source"]').click();
  await until(() => qa('[data-inspector-code] .code-line').length > 5, 'Source highlight missing');
  q('[data-inspector-tab="specs"]').click();
  check(
    !q('[data-panel-specs]').hidden && qa('[data-specs-table] dt').length >= 3,
    'Specs tab failed',
  );
  q('[data-inspector-tab="use"]').click();
  check(
    !q('[data-panel-use]').hidden && qa('[data-use-snippets] .use-card').length >= 4,
    'Use tab failed',
  );
  let copied = '';
  mockClipboard(async (t) => (copied = t));
  q('[data-copy-asset-prompt]').click();
  await until(() => copied.includes('https://ashfox.io/agent.md'), 'Agent prompt copy failed');
};

export const studioStageHelpers = {
  checkMenuSpace,
  openCard,
  checkVisiblePictures,
  checkInitialPictures,
  checkPager,
  checkGalleryAndFilters,
  checkGalleryThumbnails,
  check2dStages,
  checkAudioAndInspectorTabs,
};
