import { collectGenres } from '../state.js';
import { collectStdlibCategories } from '../stdlibState.js';

const GENRE_LABELS = {
  fantasy: 'genreFantasy',
  scifi: 'genreScifi',
  dungeon: 'genreDungeon',
  horror: 'genreHorror',
  modern: 'genreModern',
  postapoc: 'genrePostapoc',
  nature: 'genreNature',
  ui: 'genreUi',
};

export const queryStudioElements = (root) => ({
  root,
  countBadge: root.querySelector('[data-catalog-count]'),
  searchInput: root.querySelector('[data-studio-search]'),
  sourceBtns: [...root.querySelectorAll('[data-source-tab]')],
  showcaseStrip: root.querySelector('[data-domain-strip="showcase"]'),
  stdlibStrip: root.querySelector('[data-domain-strip="stdlib"]'),
  domainBtns: [...root.querySelectorAll('[data-domain-tab]')],
  stdlibDomainBtns: [...root.querySelectorAll('[data-stdlib-domain-tab]')],
  modeBtns: [...root.querySelectorAll('[data-studio-mode-btn]')],
  genreBar: root.querySelector('[data-genre-bar]'),
  showcaseGrid: root.querySelector('[data-studio-gallery-grid]'),
  stdlibStatus: root.querySelector('[data-stdlib-status]'),
  galleryEmptyEl: root.querySelector('[data-gallery-empty]'),
  emptyTitleEl: root.querySelector('[data-empty-title]'),
  emptyBodyEl: root.querySelector('[data-empty-body]'),
});

const createChipButton = (dataKey, value, label, pressed, onClick) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'genre-chip';
  btn.dataset[dataKey] = value;
  btn.setAttribute('aria-pressed', String(pressed));
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
};

export const renderChipBar = (ctx, onApply) => {
  const { els, state, copy, catalog, stdlibEntries } = ctx;
  if (!els.genreBar) return;
  const isStdlib = state.source === 'stdlib';
  const items = isStdlib
    ? collectStdlibCategories(stdlibEntries, state.stdlibDomain)
    : collectGenres(catalog, state.domain);
  els.genreBar.hidden = items.length <= 1;
  els.genreBar.innerHTML = '';
  if (items.length <= 1) return;

  const dataKey = isStdlib ? 'categoryChip' : 'genreChip';
  const activeValue = isStdlib ? state.category : state.genre;
  const allLabel = isStdlib ? copy.stdlibAllCategories || 'All categories' : copy.genreAll || 'All';
  els.genreBar.append(
    createChipButton(dataKey, 'all', allLabel, activeValue === 'all', () => {
      if (isStdlib) state.category = 'all';
      else state.genre = 'all';
      onApply({ reloadAsset: state.mode === 'workbench' });
    }),
  );

  for (const item of items) {
    const label = isStdlib ? item : copy[GENRE_LABELS[item]] || item;
    els.genreBar.append(
      createChipButton(dataKey, item, label, activeValue === item, () => {
        if (isStdlib) state.category = state.category === item ? 'all' : item;
        else state.genre = state.genre === item ? 'all' : item;
        onApply({ reloadAsset: state.mode === 'workbench' });
      }),
    );
  }
};

const syncHeaderButtons = (els, state) => {
  for (const btn of els.sourceBtns) {
    const active = btn.dataset.sourceTab === state.source;
    btn.setAttribute('aria-selected', String(active));
    btn.setAttribute('aria-pressed', String(active));
  }
  for (const btn of els.domainBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.domainTab === state.domain));
  }
  for (const btn of els.stdlibDomainBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.stdlibDomainTab === state.stdlibDomain));
  }
  for (const btn of els.modeBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.studioModeBtn === state.mode));
  }
};

export const syncHeaderControls = (ctx, visibleCount) => {
  const { els, state, copy } = ctx;
  const isStdlib = state.source === 'stdlib';
  els.root.dataset.studioMode = state.mode;
  els.root.dataset.studioSource = state.source;
  if (els.showcaseStrip) els.showcaseStrip.hidden = isStdlib;
  if (els.stdlibStrip) els.stdlibStrip.hidden = !isStdlib;
  syncHeaderButtons(els, state);

  if (els.searchInput) {
    const placeholder = isStdlib
      ? copy.stdlibSearchPlaceholder || 'Search std/ modules, exports, params (/)'
      : copy.studioSearchPlaceholder || 'Search assets (press /)';
    els.searchInput.placeholder = placeholder;
    els.searchInput.setAttribute('aria-label', placeholder);
    if (els.searchInput.value !== state.query) els.searchInput.value = state.query;
  }
  if (els.countBadge) {
    const unit = isStdlib ? copy.stdlibCountLabel || 'modules' : copy.studioCountLabel || 'assets';
    els.countBadge.textContent = `${visibleCount} ${unit}`.replace('{count}', String(visibleCount));
  }
  if (els.emptyTitleEl) {
    els.emptyTitleEl.textContent = isStdlib
      ? copy.stdlibEmptyTitle || 'No matching std/ modules'
      : copy.studioEmptyTitle || 'No matching assets';
  }
  if (els.emptyBodyEl) {
    els.emptyBodyEl.textContent = isStdlib
      ? copy.stdlibEmptyBody || 'Try clearing your search or resetting domain and category filters.'
      : copy.studioEmptyBody || 'Try clearing your search or resetting domain and genre filters.';
  }
};
