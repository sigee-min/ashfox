import { wrapHarness } from './harness.mjs';
import { studioStageHelpers } from './studioChecks.mjs';

const checkDetailNavigation = async ({ w, d, q, until, check }) => {
  check(
    q('[data-studio-app]').dataset.studioMode === 'stage' &&
      q('[data-studio-gallery]').checkVisibility() === w.innerWidth > 720,
    'An open asset must leave the list in place, and take its turn with it on a phone',
  );
  const position = q('[data-studio-position]');
  const before = w.location.search;
  const start = position.textContent;
  check(/^\d+ \/ \d+$/u.test(start), `Detail position missing: ${start}`);
  q('[data-studio-step="1"]').click();
  await until(
    () => w.location.search !== before && position.textContent !== start,
    'Next did not move to the following asset',
  );
  q('[data-studio-step="-1"]').click();
  await until(
    () => w.location.search === before && position.textContent === start,
    'Previous did not return to the same asset',
  );
  q('[data-studio-back]').click();
  await until(
    () =>
      q('[data-studio-app]').dataset.studioMode === 'gallery' &&
      q('[data-studio-gallery]').checkVisibility() &&
      !w.location.search.includes('asset='),
    'Back did not return to the gallery',
  );
  check(
    d.activeElement.dataset.galleryCard === new w.URLSearchParams(before).get('asset'),
    'Back did not return the focus to the asset in the list',
  );
  openCard(q, 'glass_chime');
  w.history.back();
  await until(
    () =>
      d.activeElement.dataset.galleryCard === 'glass_chime' &&
      !w.location.search.includes('asset='),
    'The browser Back did not return to the asset in the list',
  );
};

const checkGenreSelect = async ({ w, q, qa, check }) => {
  const select = q('[data-genre-select]');
  check(!q('[data-source-tab]') && !q('[data-stdlib-card]'), 'Std library browser must be gone');
  const genres = [...select.options].map((option) => option.value);
  check(genres[0] === 'all' && genres.length > 2, 'Genre picker must list the catalog genres');
  const visible = () => qa('[data-gallery-card]').filter((card) => !card.hidden).length;
  const range = () => q('[data-gallery-pager] .pager-range')?.textContent;
  // Re-apply "all" first: the detail view may have left the gallery on a later page.
  select.value = 'all';
  select.dispatchEvent(new w.Event('change', { bubbles: true }));
  const total = range();
  select.value = genres[1];
  select.dispatchEvent(new w.Event('change', { bubbles: true }));
  check(
    visible() > 0 && range() !== total && w.location.search.includes(`genre=${genres[1]}`),
    'Genre picker did not filter the gallery',
  );
  select.value = 'all';
  select.dispatchEvent(new w.Event('change', { bubbles: true }));
  check(range() === total, 'Clearing the genre did not restore the gallery');
};

const checkStudioPreviewLabels = async ({ d, q, until, check }) => {
  const lang = d.documentElement.lang;
  const catalog = JSON.parse(q('#asset-catalog-data').textContent);
  const suffix = lang === 'ko' ? '인터랙티브 3D 미리 보기' : 'interactive 3D preview';
  const host = q('[data-inspector-3d]');
  for (const id of ['clockwork_tram', 'tideline_heron']) {
    openCard(q, id);
    const title = catalog.find((entry) => entry.id === id).name[lang];
    await until(
      () =>
        host.dataset.ready === 'true' &&
        host.querySelector('canvas')?.getAttribute('aria-label') === `${title} ${suffix}`,
      `Unexpected Studio preview accessible name after selecting ${title}`,
      600,
    );
    check(q('[data-inspector-3d]') === host, 'Studio must reuse its existing preview host');
  }
};

const runStudioChecks = async (ctx) => {
  const total = await checkGalleryAndFilters(ctx);
  await checkGalleryThumbnails(ctx);
  await checkStudioPreviewLabels(ctx);
  await check2dStages(ctx);
  await checkAudioAndInspectorTabs(ctx);
  await checkDetailNavigation(ctx);
  await checkGenreSelect(ctx);
  return `passed: studio ${total} catalog + gallery/detail + 2d/audio + tabs + genres`;
};

const runStudioDeeplinkChecks = async (ctx) => {
  const { w, d, q, until, check } = ctx;
  await until(
    () => q('[data-studio-app]')?.dataset.studioMode === 'stage' && q('[data-stage-3d]'),
    'Deep-link ?asset=tideline_heron did not open stage',
  );
  check(
    q('[data-studio-gallery]').checkVisibility() &&
      q('[data-gallery-card="tideline_heron"]').getAttribute('aria-current') === 'true' &&
      q('[data-stage-3d]').checkVisibility(),
    'Deep-link must show the 3D stage and mark its asset in the list',
  );
  checkMenuSpace(ctx, '[data-language-menu] summary');
  checkMenuSpace(ctx, '[data-hud-cam]');
  const initialUrl = w.location.href;
  const tabs = [...d.querySelectorAll('[data-inspector-tab]')];
  tabs[0].focus();
  for (const [key, index] of [
    ['ArrowRight', 1],
    ['End', 2],
    ['ArrowRight', 0],
    ['ArrowLeft', 2],
    ['Home', 0],
  ]) {
    const event = new w.KeyboardEvent('keydown', {
      key,
      code: key,
      bubbles: true,
      cancelable: true,
    });
    d.activeElement.dispatchEvent(event);
    check(event.defaultPrevented && d.activeElement === tabs[index], `Tab did not handle ${key}`);
    for (const tab of tabs) {
      const selected = tab === tabs[index];
      const panel = d.getElementById(tab.getAttribute('aria-controls'));
      check(
        tab.tabIndex === (selected ? 0 : -1) &&
          tab.getAttribute('aria-selected') === String(selected) &&
          panel?.getAttribute('aria-labelledby') === tab.id &&
          panel.hidden === !selected,
        'Tab order, selection and panel disagree',
      );
    }
    check(w.location.href === initialUrl, 'Tab navigation changed selected asset');
  }
  tabs[1].click();
  check(
    d.activeElement === tabs[1] && tabs[1].tabIndex === 0 && !q('[data-panel-specs]').hidden,
    'Clicking Specs must activate and focus tab',
  );
  const back = q('[data-studio-back]');
  back.focus();
  const arrow = (key) =>
    back.dispatchEvent(
      new w.KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }),
    );
  arrow('ArrowRight');
  check(w.location.href !== initialUrl, 'Studio must navigate assets outside tablist');
  arrow('ArrowLeft');
  check(w.location.href === initialUrl, 'Studio must return to original asset');
  const menu = q('[data-language-menu]');
  const summary = menu.querySelector('summary');
  const escape = () =>
    d.activeElement.dispatchEvent(
      new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  const detailUrl = w.location.href;
  const historyLength = w.history.length;
  for (const target of [summary, menu.querySelector('[data-language-link]')]) {
    summary.click();
    target.focus();
    check(menu.open && d.activeElement === target, 'Language menu must open and accept focus');
    check(
      !escape() && !menu.open && d.activeElement === summary,
      'Escape must dismiss language menu',
    );
    check(
      q('[data-studio-app]').dataset.studioMode === 'stage' &&
        w.location.href === detailUrl &&
        w.history.length === historyLength,
      'Dismissing menu must preserve detail, URL and history',
    );
  }
  check(
    escape() &&
      q('[data-studio-app]').dataset.studioMode === 'gallery' &&
      !new w.URL(w.location.href).searchParams.has('asset') &&
      d.activeElement === q('[data-gallery-card="tideline_heron"]'),
    'Escape with menu closed must return to the asset in the list',
  );
  return 'passed: studio ?asset=tideline_heron deep-link';
};

export const studioHarness = wrapHarness({
  src: '/assets/',
  helpers: {
    ...studioStageHelpers,
    checkDetailNavigation,
    checkGenreSelect,
    checkStudioPreviewLabels,
    runStudioChecks,
  },
  entry: 'runStudioChecks',
});

export const studioDeeplinkHarness = wrapHarness({
  src: '/assets/?asset=tideline_heron',
  helpers: { checkMenuSpace: studioStageHelpers.checkMenuSpace, runStudioDeeplinkChecks },
  entry: 'runStudioDeeplinkChecks',
});
