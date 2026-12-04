import { collectGenres, filterCatalog, syncUrl } from '../state.js';
import {
  buildStdlibIndex,
  collectStdlibCategories,
  filterStdlib,
  loadStdlibCatalog,
} from '../stdlibState.js';
import { renderChipBar, syncHeaderControls } from './header.js';

const applyUnloadedStdlibState = (ctx, push) => {
  const { els, state, copy, stdlibEntries, galleryApi, stdlibGalleryApi, workbenchApi } = ctx;
  syncHeaderControls(ctx, stdlibEntries.length);
  renderChipBar(ctx, (opts) => applyStudioState(ctx, opts));
  galleryApi.update(new Set(), state.mode === 'gallery');
  if (els.showcaseGrid) els.showcaseGrid.hidden = true;
  stdlibGalleryApi.update(new Set(), false);
  if (els.galleryEmptyEl) els.galleryEmptyEl.hidden = true;
  if (els.stdlibStatus) {
    els.stdlibStatus.hidden = !(ctx.stdlibLoading || ctx.stdlibError);
    els.stdlibStatus.textContent = ctx.stdlibError
      ? copy.stdlibLoadFailed || 'Failed to load standard library catalog.'
      : copy.stdlibLoading || 'Loading standard library…';
  }
  workbenchApi.updateList(new Set(), state.mode === 'workbench', 'stdlib');
  syncUrl(state, { push });
};

const applyStdlibState = (ctx, { push = false, reloadAsset = false } = {}) => {
  if (!ctx.stdlibLoaded) {
    applyUnloadedStdlibState(ctx, push);
    return;
  }
  const { els, state, stdlibEntries, stdlibIndex, galleryApi, stdlibGalleryApi, workbenchApi } =
    ctx;
  if (els.stdlibStatus) els.stdlibStatus.hidden = true;
  const validCats = new Set(collectStdlibCategories(stdlibEntries, state.stdlibDomain));
  if (state.category !== 'all' && !validCats.has(state.category)) state.category = 'all';

  ctx.visibleStdEntries = filterStdlib(stdlibEntries, stdlibIndex, state);
  const visibleSpecs = new Set(ctx.visibleStdEntries.map((item) => item.specifier));

  syncHeaderControls(ctx, ctx.visibleStdEntries.length);
  renderChipBar(ctx, (opts) => applyStudioState(ctx, opts));
  galleryApi.update(new Set(), state.mode === 'gallery');
  if (els.showcaseGrid) els.showcaseGrid.hidden = true;
  const shownCount = stdlibGalleryApi.update(visibleSpecs, state.mode === 'gallery');
  if (els.galleryEmptyEl) els.galleryEmptyEl.hidden = state.mode !== 'gallery' || shownCount > 0;

  workbenchApi.updateList(visibleSpecs, state.mode === 'workbench', 'stdlib');
  if (state.mode === 'workbench') {
    if (!visibleSpecs.has(state.stdId) && ctx.visibleStdEntries.length) {
      state.stdId = ctx.visibleStdEntries[0].specifier;
      reloadAsset = true;
    }
    if (reloadAsset) {
      const entry = stdlibIndex.get(state.stdId)?.entry;
      if (entry) workbenchApi.showStdlib(entry);
    }
  }
  syncUrl(state, { push });
};

const ensureStdlibLoaded = async (ctx) => {
  if (ctx.stdlibLoaded || ctx.stdlibLoading) return;
  ctx.stdlibLoading = true;
  ctx.stdlibError = false;
  try {
    const entries = await loadStdlibCatalog(ctx.els.root.dataset.stdlibSrc);
    ctx.stdlibEntries = entries;
    ctx.stdlibIndex = buildStdlibIndex(entries);
    ctx.stdlibLoaded = true;
    ctx.stdlibGalleryApi.populate(entries);
    ctx.workbenchApi.populateStdlibRail(entries);
    if (!ctx.state.stdId || !ctx.stdlibIndex.has(ctx.state.stdId)) {
      ctx.state.stdId = entries[0]?.specifier || '';
    }
  } catch {
    ctx.stdlibError = true;
  } finally {
    ctx.stdlibLoading = false;
    if (ctx.state.source === 'stdlib') {
      applyStdlibState(ctx, { push: false, reloadAsset: ctx.state.mode === 'workbench' });
    }
  }
};

export const applyStudioState = (ctx, { push = false, reloadAsset = false } = {}) => {
  const { els, state, catalog, catalogIndex, galleryApi, stdlibGalleryApi, workbenchApi } = ctx;
  if (state.source === 'stdlib') {
    if (!ctx.stdlibLoaded && !ctx.stdlibLoading) void ensureStdlibLoaded(ctx);
    applyStdlibState(ctx, { push, reloadAsset });
    return;
  }
  if (els.stdlibStatus) els.stdlibStatus.hidden = true;
  if (els.showcaseGrid) els.showcaseGrid.hidden = false;
  stdlibGalleryApi.update(new Set(), false);

  const validGenres = new Set(collectGenres(catalog, state.domain));
  if (state.genre !== 'all' && !validGenres.has(state.genre)) state.genre = 'all';

  ctx.visibleEntries = filterCatalog(catalog, catalogIndex, state);
  const visibleIds = new Set(ctx.visibleEntries.map((item) => item.id));

  syncHeaderControls(ctx, ctx.visibleEntries.length);
  renderChipBar(ctx, (opts) => applyStudioState(ctx, opts));
  galleryApi.update(visibleIds, state.mode === 'gallery');
  workbenchApi.updateList(visibleIds, state.mode === 'workbench', 'showcase');

  if (state.mode === 'workbench') {
    if (!visibleIds.has(state.id) && ctx.visibleEntries.length) {
      state.id = ctx.visibleEntries[0].id;
      reloadAsset = true;
    }
    if (reloadAsset) {
      const entry = catalogIndex.get(state.id)?.entry;
      if (entry) workbenchApi.showAsset(entry);
    }
  }
  syncUrl(state, { push });
};

export const openAsset = (ctx, id, { push = true, clearFilters = false } = {}) => {
  if (!ctx.catalogIndex.has(id)) return;
  ctx.state.source = 'showcase';
  ctx.state.mode = 'workbench';
  ctx.state.id = id;
  if (clearFilters) {
    ctx.state.domain = 'all';
    ctx.state.genre = 'all';
    ctx.state.query = '';
  }
  applyStudioState(ctx, { push, reloadAsset: true });
};

export const openStdModule = (ctx, specifier, { push = true, clearFilters = false } = {}) => {
  if (!ctx.stdlibIndex.has(specifier)) return;
  ctx.state.source = 'stdlib';
  ctx.state.mode = 'workbench';
  ctx.state.stdId = specifier;
  if (clearFilters) {
    ctx.state.stdlibDomain = 'all';
    ctx.state.category = 'all';
    ctx.state.query = '';
  }
  applyStudioState(ctx, { push, reloadAsset: true });
};

export const resetFilters = (ctx) => {
  if (ctx.state.source === 'stdlib') {
    ctx.state.stdlibDomain = 'all';
    ctx.state.category = 'all';
  } else {
    ctx.state.domain = 'all';
    ctx.state.genre = 'all';
  }
  ctx.state.query = '';
  applyStudioState(ctx, { reloadAsset: ctx.state.mode === 'workbench' });
};
