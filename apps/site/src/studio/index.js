import { initGallery } from './gallery.js';
import {
  buildCatalogIndex,
  collectGenres,
  filterCatalog,
  formatCountLabel,
  isCodePaneScrollKey,
  readInitialState,
  syncUrl,
} from './state.js';
import { initStdlibGallery } from './stdlibGallery.js';
import {
  buildStdlibIndex,
  collectStdlibCategories,
  filterStdlib,
  loadStdlibCatalog,
} from './stdlibState.js';
import { initWorkbench } from './workbench.js';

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

const isInputTarget = (target) =>
  target instanceof HTMLElement &&
  (target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable);

const initStudio = () => {
  const root = document.querySelector('[data-studio-app]');
  const jsonEl = document.getElementById('asset-catalog-data');
  if (!root || !jsonEl) return;

  const lang = root.dataset.locale || 'en';
  const copy = JSON.parse(document.body.dataset.siteCopy || '{}');
  const catalog = JSON.parse(jsonEl.textContent || '[]');
  const catalogIndex = buildCatalogIndex(catalog);
  const state = readInitialState(catalog);

  const countBadge = root.querySelector('[data-catalog-count]');
  const searchInput = root.querySelector('[data-studio-search]');
  const sourceBtns = [...root.querySelectorAll('[data-source-tab]')];
  const showcaseStrip = root.querySelector('[data-domain-strip="showcase"]');
  const stdlibStrip = root.querySelector('[data-domain-strip="stdlib"]');
  const domainBtns = [...root.querySelectorAll('[data-domain-tab]')];
  const stdlibDomainBtns = [...root.querySelectorAll('[data-stdlib-domain-tab]')];
  const modeBtns = [...root.querySelectorAll('[data-studio-mode-btn]')];
  const genreBar = root.querySelector('[data-genre-bar]');
  const showcaseGrid = root.querySelector('[data-studio-gallery-grid]');
  const stdlibStatus = root.querySelector('[data-stdlib-status]');
  const galleryEmptyEl = root.querySelector('[data-gallery-empty]');
  const emptyTitleEl = root.querySelector('[data-empty-title]');
  const emptyBodyEl = root.querySelector('[data-empty-body]');

  let stdlibEntries = [];
  let stdlibIndex = new Map();
  let stdlibLoaded = false;
  let stdlibLoading = false;
  let stdlibError = false;
  let visibleEntries = catalog;
  let visibleStdEntries = [];
  let galleryApi;
  let stdlibGalleryApi;
  let workbenchApi;

  const renderChipBar = () => {
    if (!genreBar) return;
    const isStdlib = state.source === 'stdlib';
    const items = isStdlib
      ? collectStdlibCategories(stdlibEntries, state.stdlibDomain)
      : collectGenres(catalog, state.domain);
    genreBar.hidden = items.length <= 1;
    genreBar.innerHTML = '';
    if (items.length <= 1) return;

    const activeValue = isStdlib ? state.category : state.genre;
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'genre-chip';
    allBtn.dataset[isStdlib ? 'categoryChip' : 'genreChip'] = 'all';
    allBtn.setAttribute('aria-pressed', String(activeValue === 'all'));
    allBtn.textContent = isStdlib
      ? copy.stdlibAllCategories || 'All categories'
      : copy.genreAll || 'All';
    allBtn.addEventListener('click', () => {
      if (isStdlib) state.category = 'all';
      else state.genre = 'all';
      applyState({ reloadAsset: state.mode === 'workbench' });
    });
    genreBar.append(allBtn);

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'genre-chip';
      btn.dataset[isStdlib ? 'categoryChip' : 'genreChip'] = item;
      btn.setAttribute('aria-pressed', String(activeValue === item));
      btn.textContent = isStdlib ? item : copy[GENRE_LABELS[item]] || item;
      btn.addEventListener('click', () => {
        if (isStdlib) state.category = state.category === item ? 'all' : item;
        else state.genre = state.genre === item ? 'all' : item;
        applyState({ reloadAsset: state.mode === 'workbench' });
      });
      genreBar.append(btn);
    }
  };

  const syncHeaderControls = (visibleCount) => {
    const isStdlib = state.source === 'stdlib';
    root.dataset.studioMode = state.mode;
    root.dataset.studioSource = state.source;
    if (showcaseStrip) showcaseStrip.hidden = isStdlib;
    if (stdlibStrip) stdlibStrip.hidden = !isStdlib;

    for (const btn of sourceBtns) {
      const active = btn.dataset.sourceTab === state.source;
      btn.setAttribute('aria-selected', String(active));
      btn.setAttribute('aria-pressed', String(active));
    }
    for (const btn of domainBtns) {
      btn.setAttribute('aria-pressed', String(btn.dataset.domainTab === state.domain));
    }
    for (const btn of stdlibDomainBtns) {
      btn.setAttribute('aria-pressed', String(btn.dataset.stdlibDomainTab === state.stdlibDomain));
    }
    for (const btn of modeBtns) {
      btn.setAttribute('aria-pressed', String(btn.dataset.studioModeBtn === state.mode));
    }
    if (searchInput) {
      const placeholder = isStdlib
        ? copy.stdlibSearchPlaceholder || 'Search std/ modules, exports, params (/)'
        : copy.studioSearchPlaceholder || 'Search assets (press /)';
      searchInput.placeholder = placeholder;
      searchInput.setAttribute('aria-label', placeholder);
      if (searchInput.value !== state.query) searchInput.value = state.query;
    }
    if (countBadge) {
      const unit = isStdlib
        ? copy.stdlibCountLabel || 'modules'
        : copy.studioCountLabel || 'assets';
      countBadge.textContent = formatCountLabel(`${visibleCount} ${unit}`, visibleCount);
    }
    if (emptyTitleEl) {
      emptyTitleEl.textContent = isStdlib
        ? copy.stdlibEmptyTitle || 'No matching std/ modules'
        : copy.studioEmptyTitle || 'No matching assets';
    }
    if (emptyBodyEl) {
      emptyBodyEl.textContent = isStdlib
        ? copy.stdlibEmptyBody ||
          'Try clearing your search or resetting domain and category filters.'
        : copy.studioEmptyBody || 'Try clearing your search or resetting domain and genre filters.';
    }
  };

  const applyStdlibState = ({ push = false, reloadAsset = false } = {}) => {
    if (!stdlibLoaded) {
      syncHeaderControls(stdlibEntries.length);
      renderChipBar();
      galleryApi.update(new Set(), state.mode === 'gallery');
      if (showcaseGrid) showcaseGrid.hidden = true;
      stdlibGalleryApi.update(new Set(), false);
      if (galleryEmptyEl) galleryEmptyEl.hidden = true;
      if (stdlibStatus) {
        stdlibStatus.hidden = !(stdlibLoading || stdlibError);
        stdlibStatus.textContent = stdlibError
          ? copy.stdlibLoadFailed || 'Failed to load standard library catalog.'
          : copy.stdlibLoading || 'Loading standard library…';
      }
      workbenchApi.updateList(new Set(), state.mode === 'workbench', 'stdlib');
      syncUrl(state, { push });
      return;
    }

    if (stdlibStatus) stdlibStatus.hidden = true;
    const validCats = new Set(collectStdlibCategories(stdlibEntries, state.stdlibDomain));
    if (state.category !== 'all' && !validCats.has(state.category)) state.category = 'all';

    visibleStdEntries = filterStdlib(stdlibEntries, stdlibIndex, state);
    const visibleSpecs = new Set(visibleStdEntries.map((item) => item.specifier));

    syncHeaderControls(visibleStdEntries.length);
    renderChipBar();
    galleryApi.update(new Set(), state.mode === 'gallery');
    if (showcaseGrid) showcaseGrid.hidden = true;
    const shownCount = stdlibGalleryApi.update(visibleSpecs, state.mode === 'gallery');
    if (galleryEmptyEl) galleryEmptyEl.hidden = state.mode !== 'gallery' || shownCount > 0;

    workbenchApi.updateList(visibleSpecs, state.mode === 'workbench', 'stdlib');
    if (state.mode === 'workbench') {
      if (!visibleSpecs.has(state.stdId) && visibleStdEntries.length) {
        state.stdId = visibleStdEntries[0].specifier;
        reloadAsset = true;
      }
      if (reloadAsset) {
        const entry = stdlibIndex.get(state.stdId)?.entry;
        if (entry) workbenchApi.showStdlib(entry);
      }
    }
    syncUrl(state, { push });
  };

  const applyState = ({ push = false, reloadAsset = false } = {}) => {
    if (state.source === 'stdlib') {
      if (!stdlibLoaded && !stdlibLoading) void ensureStdlibLoaded();
      applyStdlibState({ push, reloadAsset });
      return;
    }
    if (stdlibStatus) stdlibStatus.hidden = true;
    if (showcaseGrid) showcaseGrid.hidden = false;
    stdlibGalleryApi.update(new Set(), false);

    const validGenres = new Set(collectGenres(catalog, state.domain));
    if (state.genre !== 'all' && !validGenres.has(state.genre)) state.genre = 'all';

    visibleEntries = filterCatalog(catalog, catalogIndex, state);
    const visibleIds = new Set(visibleEntries.map((item) => item.id));

    syncHeaderControls(visibleEntries.length);
    renderChipBar();
    galleryApi.update(visibleIds, state.mode === 'gallery');
    workbenchApi.updateList(visibleIds, state.mode === 'workbench', 'showcase');

    if (state.mode === 'workbench') {
      if (!visibleIds.has(state.id) && visibleEntries.length) {
        state.id = visibleEntries[0].id;
        reloadAsset = true;
      }
      if (reloadAsset) {
        const entry = catalogIndex.get(state.id)?.entry;
        if (entry) workbenchApi.showAsset(entry);
      }
    }
    syncUrl(state, { push });
  };

  const ensureStdlibLoaded = async () => {
    if (stdlibLoaded || stdlibLoading) return;
    stdlibLoading = true;
    stdlibError = false;
    try {
      const entries = await loadStdlibCatalog(root.dataset.stdlibSrc);
      stdlibEntries = entries;
      stdlibIndex = buildStdlibIndex(entries);
      stdlibLoaded = true;
      stdlibGalleryApi.populate(entries);
      workbenchApi.populateStdlibRail(entries);
      if (!state.stdId || !stdlibIndex.has(state.stdId)) {
        state.stdId = entries[0]?.specifier || '';
      }
    } catch {
      stdlibError = true;
    } finally {
      stdlibLoading = false;
      if (state.source === 'stdlib') {
        applyStdlibState({
          push: false,
          reloadAsset: state.mode === 'workbench',
        });
      }
    }
  };

  const openAsset = (id, { push = true, clearFilters = false } = {}) => {
    if (!catalogIndex.has(id)) return;
    state.source = 'showcase';
    state.mode = 'workbench';
    state.id = id;
    if (clearFilters) {
      state.domain = 'all';
      state.genre = 'all';
      state.query = '';
    }
    applyState({ push, reloadAsset: true });
  };

  const openStdModule = (specifier, { push = true, clearFilters = false } = {}) => {
    if (!stdlibIndex.has(specifier)) return;
    state.source = 'stdlib';
    state.mode = 'workbench';
    state.stdId = specifier;
    if (clearFilters) {
      state.stdlibDomain = 'all';
      state.category = 'all';
      state.query = '';
    }
    applyState({ push, reloadAsset: true });
  };

  const resetFilters = () => {
    if (state.source === 'stdlib') {
      state.stdlibDomain = 'all';
      state.category = 'all';
    } else {
      state.domain = 'all';
      state.genre = 'all';
    }
    state.query = '';
    applyState({ reloadAsset: state.mode === 'workbench' });
  };

  galleryApi = initGallery(root, {
    onOpenAsset: (id) => openAsset(id, { push: true }),
    onResetFilters: resetFilters,
  });

  stdlibGalleryApi = initStdlibGallery(root, {
    copy,
    onOpenStd: (spec) => openStdModule(spec, { push: true }),
  });

  workbenchApi = initWorkbench(root, {
    lang,
    copy,
    catalogIndex,
    onSelectAsset: (id) => openAsset(id, { push: false }),
    onSelectStd: (spec) =>
      openStdModule(spec, {
        push: true,
        clearFilters: !visibleStdEntries.some((e) => e.specifier === spec),
      }),
    onJumpAsset: (id) => openAsset(id, { push: true, clearFilters: true }),
    onResetFilters: resetFilters,
    onFilterTag: (tag) => {
      state.query = tag;
      applyState({ reloadAsset: state.mode === 'workbench' });
    },
  });

  for (const btn of sourceBtns) {
    btn.addEventListener('click', () => {
      const nextSource = btn.dataset.sourceTab;
      if (!nextSource || nextSource === state.source) return;
      state.source = nextSource;
      state.query = '';
      applyState({ push: true, reloadAsset: state.mode === 'workbench' });
    });
  }

  for (const btn of domainBtns) {
    btn.addEventListener('click', () => {
      state.domain = btn.dataset.domainTab;
      applyState({ reloadAsset: state.mode === 'workbench' });
    });
  }

  for (const btn of stdlibDomainBtns) {
    btn.addEventListener('click', () => {
      state.stdlibDomain = btn.dataset.stdlibDomainTab;
      applyState({ reloadAsset: state.mode === 'workbench' });
    });
  }

  for (const btn of modeBtns) {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.studioModeBtn;
      if (nextMode === state.mode) return;
      state.mode = nextMode;
      applyState({ push: true, reloadAsset: nextMode === 'workbench' });
    });
  }

  searchInput?.addEventListener('input', (e) => {
    state.query = e.target.value;
    applyState({ reloadAsset: state.mode === 'workbench' });
  });

  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '/' && !isInputTarget(e.target)) {
      e.preventDefault();
      searchInput?.focus();
      searchInput?.select();
      return;
    }
    if (e.key === 'Escape') {
      if (document.activeElement === searchInput) {
        searchInput.blur();
      } else if (state.mode === 'workbench' && !document.fullscreenElement) {
        state.mode = 'gallery';
        applyState({ push: true });
      }
      return;
    }
    if (isInputTarget(e.target) || isCodePaneScrollKey(e)) return;
    if (state.mode !== 'workbench') return;

    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !workbenchApi.isFlyMode?.()) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      if (state.source === 'stdlib') {
        if (!visibleStdEntries.length) return;
        const idx = visibleStdEntries.findIndex((item) => item.specifier === state.stdId);
        const nextIdx =
          idx < 0 ? 0 : (idx + step + visibleStdEntries.length) % visibleStdEntries.length;
        openStdModule(visibleStdEntries[nextIdx].specifier, { push: false });
      } else {
        if (!visibleEntries.length) return;
        const idx = visibleEntries.findIndex((item) => item.id === state.id);
        const nextIdx = idx < 0 ? 0 : (idx + step + visibleEntries.length) % visibleEntries.length;
        openAsset(visibleEntries[nextIdx].id, { push: false });
      }
      return;
    }

    if (
      e.key === ' ' &&
      (e.target instanceof HTMLButtonElement || e.target instanceof HTMLAnchorElement)
    ) {
      return;
    }
    if (state.source === 'showcase') workbenchApi.handleShortcut(e);
  });

  window.addEventListener('popstate', () => {
    const next = readInitialState(catalog);
    Object.assign(state, next);
    applyState({ push: false, reloadAsset: state.mode === 'workbench' });
  });

  applyState({ push: false, reloadAsset: state.mode === 'workbench' });
};

initStudio();
