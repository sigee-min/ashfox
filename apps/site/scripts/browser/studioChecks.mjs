// The detail view has no list of its own: go back to the gallery and open the asset's card.
const openCard = (q, id) => {
  if (q('[data-studio-app]').dataset.studioMode === 'stage') q('[data-studio-back]').click();
  q(`[data-gallery-card="${id}"]`).click();
};

const checkPager = async ({ w, q, qa, check, total, pageSize, visibleCards }) => {
  const pages = Math.ceil(total / pageSize);
  const current = () => q('[data-gallery-page][aria-current="page"]')?.dataset.galleryPage;
  check(!q('[data-gallery-pager]').hidden && current() === '1', 'Pager must start on page 1');
  q(`[data-gallery-page="${pages}"]`).click();
  check(
    current() === String(pages) &&
      visibleCards() === total - (pages - 1) * pageSize &&
      w.location.search.includes(`page=${pages}`),
    'Pager did not open the last page',
  );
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

const checkGalleryAndFilters = async ({ w, q, qa, until, check }) => {
  const catalogData = await (await fetch('/media/catalog/catalog.json')).json();
  const total = catalogData.length;
  check(total >= 114, `Expected at least 114 catalog entries, got ${total}`);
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
  for (const [domain, expected] of [...domainCounts, ['all', total]]) {
    q(`[data-domain-tab="${domain}"]`).click();
    check(
      visibleCards() === onPage(expected),
      `Expected ${onPage(expected)} cards for domain ${domain}, got ${visibleCards()}`,
    );
  }
  await checkPager({ w, q, qa, check, total, pageSize, visibleCards });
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
  return total;
};

const checkGalleryThumbnails = async ({ w, q, qa, until, check }) => {
  const verifyVisibleCards = async (label, limitCount, requireThumbSrc) => {
    const cards = qa('[data-gallery-card]')
      .filter((c) => !c.hidden && w.getComputedStyle(c).display !== 'none')
      .slice(0, limitCount);
    check(cards.length > 0, `No visible gallery cards for ${label}`);
    for (const card of cards) {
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
  await verifyVisibleCards('models-initial', 6, true);
  for (const domain of ['structure', 'vfx', 'world']) {
    q(`[data-domain-tab="${domain}"]`).click();
    await verifyVisibleCards(domain, 3, true);
  }
  for (const domain of ['sprite', 'sound']) {
    q(`[data-domain-tab="${domain}"]`).click();
    await verifyVisibleCards(domain, 2, false);
  }
  q('[data-domain-tab="all"]').click();
};

const check2dStages = async ({ w, q, until, check }) => {
  openCard(q, 'ui_inventory_panel');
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
  openCard(q, 'oak_planks');
  await until(() => !q('[data-inspector-tile]').hidden, 'Oak planks 3x3 tile failed');
  q('[data-2d-tile-toggle]').click();
  check(
    q('[data-inspector-tile]').hidden && !q('[data-inspector-sprite]').hidden,
    'Tile 1x/3x3 toggle failed',
  );
};

const checkAudioAndInspectorTabs = async ({ w, q, qa, until, check }) => {
  openCard(q, 'claw_hit');
  await until(
    () => !q('[data-stage-audio]').hidden && q('[data-audio-canvas]'),
    'Audio stage failed',
  );
  const audio = q('[data-studio-audio]');
  const playBtn = q('[data-audio-play]');
  check(audio.paused && audio.preload === 'none', 'Audio must not autoplay');
  check(playBtn.getAttribute('aria-pressed') === 'false', 'Audio play button must start unpressed');
  q('[data-audio-loop]').click();
  check(
    audio.loop === true && q('[data-audio-loop]').getAttribute('aria-pressed') === 'true',
    'Audio loop toggle failed',
  );
  q('[data-audio-variant="alternate"]').click();
  check(
    audio.src.includes('claw-hit-alternate.wav') &&
      q('[data-audio-variant="alternate"]').getAttribute('aria-pressed') === 'true',
    'Audio alternate seed switch failed',
  );
  q('[data-audio-variant="base"]').click();
  check(
    audio.src.includes('claw-hit.wav') &&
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
  openCard,
  checkPager,
  checkGalleryAndFilters,
  checkGalleryThumbnails,
  check2dStages,
  checkAudioAndInspectorTabs,
};
