// The detail view has no list of its own: go back to the gallery and open the asset's card.
const openCard = (q, id) => {
  if (q('[data-studio-app]').dataset.studioMode === 'workbench') q('[data-studio-back]').click();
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

const checkGalleryThumbnails = async ({ w, d, q, qa, until, check }) => {
  const sampleBuckets = (img) => {
    const c = d.createElement('canvas');
    c.width = 32;
    c.height = 24;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 32, 24);
    const data = ctx.getImageData(0, 0, 32, 24).data;
    const buckets = new Set();
    for (let i = 0; i < data.length; i += 4) {
      buckets.add(`${data[i] >> 4}:${data[i + 1] >> 4}:${data[i + 2] >> 4}`);
    }
    return buckets.size;
  };
  const verifyVisibleCards = async (label, limitCount) => {
    const cards = qa('[data-gallery-card]')
      .filter(
        (c) =>
          !c.hidden &&
          w.getComputedStyle(c).display !== 'none' &&
          Boolean(c.querySelector('img[data-thumb-src]')),
      )
      .slice(0, limitCount);
    check(cards.length > 0, `No visible 3D gallery cards for ${label}`);
    for (const card of cards) {
      const img = card.querySelector('img[data-thumb-src]');
      card.scrollIntoView({ behavior: 'instant', block: 'center' });
      await until(
        () => {
          const src = img.currentSrc || img.src || '';
          const isReal =
            src.startsWith('blob:') ||
            src.startsWith('data:image/png') ||
            /\.png(?:\?|$)/u.test(src);
          return isReal && img.complete && img.naturalWidth > 0;
        },
        `3D card ${card.dataset.galleryCard} (${label}) stuck on SVG placeholder`,
        400,
      );
      const buckets = sampleBuckets(img);
      check(
        buckets >= 10,
        `3D card ${card.dataset.galleryCard} (${label}) rendered flat/blank (${buckets} colors)`,
      );
    }
  };
  await verifyVisibleCards('models-initial', 6);
  for (const domain of ['structure', 'vfx', 'world']) {
    q(`[data-domain-tab="${domain}"]`).click();
    await verifyVisibleCards(domain, 3);
  }
  q('[data-domain-tab="all"]').click();
};

const check3dHudControls = async ({ w, q, until, check }) => {
  q('[data-gallery-card="griffin"]').click();
  await until(
    () =>
      q('[data-studio-app]').dataset.studioMode === 'workbench' &&
      !q('[data-studio-workbench]').hidden,
    'Workbench did not open from card',
  );
  check(w.location.search.includes('asset=griffin'), 'URL did not sync ?asset=griffin');
  await until(() => q('[data-inspector-3d] canvas'), '3D WebGL canvas did not mount for griffin');
  q('[data-hud-wireframe]').click();
  check(
    q('[data-hud-wireframe]').getAttribute('aria-pressed') === 'true',
    'Wireframe toggle failed',
  );
  q('[data-hud-grid]').click();
  check(q('[data-hud-grid]').getAttribute('aria-pressed') === 'false', 'Grid toggle failed');
  q('[data-hud-rotate]').click();
  check(
    q('[data-hud-rotate]').getAttribute('aria-pressed') === 'true',
    'Auto-rotate toggle failed',
  );
  q('[data-hud-backdrop="slate"]').click();
  check(q('[data-stage-3d]').dataset.viewerBackdrop === 'slate', 'Backdrop switch failed');
  q('[data-hud-cam="front"]').click();
  q('[data-motion-speed="2"]').click();
  check(q('[data-motion-speed="2"]').getAttribute('aria-pressed') === 'true', 'Speed 2x failed');
};

const checkClipReset = async ({ w, q, until, check }) => {
  const approxVec = (a, b) =>
    Array.isArray(a) && a.length === 3 && b.every((v, i) => Math.abs(a[i] - v) <= 1e-4);
  const verifyClipReset = async (fromClip, toClip, label) => {
    q(`[data-clip-btn="${fromClip}"]`).click();
    if (q('[data-motion-play]').getAttribute('aria-pressed') === 'true')
      q('[data-motion-play]').click();
    const scrub = q('[data-motion-scrub]');
    let found = false;
    for (let v = 50; v <= 950; v += 25) {
      scrub.value = String(v);
      scrub.dispatchEvent(new w.Event('input', { bubbles: true }));
      const s = w.ashfoxViewer.getExpressionVariantScales();
      if (
        s.some((n) => n.isNeutral && approxVec(n.scale, [0, 0, 0])) &&
        s.some((n) => !n.isNeutral && approxVec(n.scale, [1, 1, 1]))
      ) {
        found = true;
        break;
      }
    }
    check(found, `No active expression frame for ${label} ${fromClip}`);
    q(`[data-clip-btn="${toClip}"]`).click();
    for (const phase of ['immediate', 'after frames']) {
      for (const n of w.ashfoxViewer.getExpressionVariantScales()) {
        check(
          approxVec(n.scale, n.isNeutral ? [1, 1, 1] : [0, 0, 0]),
          `${label} ${fromClip}->${toClip} (${phase}): ${n.id} got ${JSON.stringify(n.scale)}`,
        );
      }
      for (let i = 0; i < 4; i += 1) await new Promise((r) => w.requestAnimationFrame(r));
    }
  };
  await until(
    () =>
      q('[data-inspector-3d]')?.dataset.ready === 'true' &&
      w.ashfoxViewer?.getExpressionVariantScales().length > 0,
    'Griffin 3D model did not finish loading',
  );
  await verifyClipReset('wing_display', 'wing_flap', 'griffin');
  openCard(q, 'fox');
  await until(
    () =>
      w.location.search.includes('asset=fox') &&
      q('[data-inspector-3d]')?.dataset.ready === 'true' &&
      q('[data-clip-btn="tail_wag"]') &&
      w.ashfoxViewer.getExpressionVariantScales().some((n) => n.id.startsWith('fox/')),
    'Red fox workbench did not load',
  );
  for (const targetClip of ['quad_idle', 'quad_trot'])
    await verifyClipReset('tail_wag', targetClip, 'fox');
};

const checkWorldSpectator = async ({ w, q, until, check }) => {
  openCard(q, 'tavern');
  await until(
    () =>
      w.location.search.includes('asset=tavern') &&
      q('[data-inspector-title]').textContent.length > 0,
    'Tavern structure failed',
  );
  openCard(q, 'flame_cleave');
  await until(
    () => w.location.search.includes('asset=flame_cleave') && !q('[data-vfx-replay]').hidden,
    'Flame cleave VFX replay button missing',
  );
  openCard(q, 'aethelgard_openworld');
  await until(
    () =>
      w.location.search.includes('asset=aethelgard_openworld') &&
      q('[data-inspector-3d]')?.dataset.ready === 'true',
    'Aethelgard world failed to load in workbench',
  );
  check(
    q('[data-hud-cam-mode="fly"]').getAttribute('aria-pressed') === 'true' &&
      !q('[data-spectator-hud]').hidden,
    'World asset must default to Fly spectator camera mode',
  );
  const stageEl = q('[data-inspector-3d]');
  const speedBefore = q('[data-spectator-speed]').textContent;
  stageEl.dispatchEvent(
    new w.WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }),
  );
  await until(
    () => q('[data-spectator-speed]').textContent !== speedBefore,
    'Mouse wheel did not update fly speed multiplier',
  );
  const wfBefore = q('[data-hud-wireframe]').getAttribute('aria-pressed');
  w.dispatchEvent(
    new w.KeyboardEvent('keydown', { code: 'KeyW', key: 'w', bubbles: true, cancelable: true }),
  );
  check(
    q('[data-hud-wireframe]').getAttribute('aria-pressed') === wfBefore,
    'KeyW must move spectator camera instead of toggling wireframe in Fly mode',
  );
  w.dispatchEvent(new w.KeyboardEvent('keyup', { code: 'KeyW', key: 'w', bubbles: true }));
  q('[data-hud-cam-mode="orbit"]').click();
  check(
    q('[data-hud-cam-mode="orbit"]').getAttribute('aria-pressed') === 'true' &&
      q('[data-spectator-hud]').hidden,
    'Orbit toggle must hide spectator HUD',
  );
  q('[data-hud-cam-mode="fly"]').click();
  check(
    q('[data-hud-cam-mode="fly"]').getAttribute('aria-pressed') === 'true' &&
      !q('[data-spectator-hud]').hidden,
    'Fly toggle must re-enable spectator HUD',
  );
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
  check(audio.paused && audio.preload === 'none', 'Audio must not autoplay');
  q('[data-audio-play]').click();
  await until(() => !audio.paused && audio.readyState >= 2, 'Audio play failed');
  q('[data-audio-loop]').click();
  check(audio.loop === true, 'Audio loop toggle failed');
  q('[data-audio-variant="alternate"]').click();
  check(audio.src.includes('claw-alternate.wav'), 'Audio alternate seed switch failed');
  audio.pause();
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
  check3dHudControls,
  checkClipReset,
  checkWorldSpectator,
  check2dStages,
  checkAudioAndInspectorTabs,
};
