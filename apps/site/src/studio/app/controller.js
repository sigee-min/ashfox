import { collectGenres, filterCatalog, syncUrl } from '../state.js';
import { renderGenreSelect, syncHeaderControls } from './header.js';

export const applyStudioState = (ctx, { push = false, reloadAsset = false } = {}) => {
  const { state, catalog, catalogIndex, galleryApi, workbenchApi } = ctx;
  if (state.genre !== 'all' && !collectGenres(catalog, state.domain).includes(state.genre)) {
    state.genre = 'all';
  }
  ctx.visibleEntries = filterCatalog(catalog, catalogIndex, state);
  const visibleIds = new Set(ctx.visibleEntries.map((item) => item.id));

  syncHeaderControls(ctx, ctx.visibleEntries.length);
  renderGenreSelect(ctx);
  galleryApi.update(visibleIds, state.mode === 'gallery');
  workbenchApi.setActive(state.mode === 'workbench');

  if (state.mode === 'workbench') {
    if (!visibleIds.has(state.id) && ctx.visibleEntries.length) {
      state.id = ctx.visibleEntries[0].id;
      reloadAsset = true;
    }
    const index = ctx.visibleEntries.findIndex((e) => e.id === state.id);
    workbenchApi.setPosition(index + 1, ctx.visibleEntries.length);
    if (reloadAsset) {
      const entry = catalogIndex.get(state.id)?.entry;
      if (entry) workbenchApi.showAsset(entry);
    }
  }
  syncUrl(state, { push });
};

export const openAsset = (ctx, id, { push = true } = {}) => {
  if (!ctx.catalogIndex.has(id)) return;
  ctx.state.mode = 'workbench';
  ctx.state.id = id;
  applyStudioState(ctx, { push, reloadAsset: true });
};

export const resetFilters = (ctx) => {
  Object.assign(ctx.state, { domain: 'all', genre: 'all', query: '' });
  applyStudioState(ctx, { reloadAsset: ctx.state.mode === 'workbench' });
};

/** Steps to the previous or next item of the current filtered list, wrapping at either end. */
export const stepSelection = (ctx, step) => {
  const list = ctx.visibleEntries;
  if (!list.length) return;
  const idx = list.findIndex((item) => item.id === ctx.state.id);
  const next = list[idx < 0 ? 0 : (idx + step + list.length) % list.length];
  openAsset(ctx, next.id, { push: false });
};

export const closeDetail = (ctx) => {
  if (ctx.state.mode !== 'workbench') return;
  ctx.state.mode = 'gallery';
  applyStudioState(ctx, { push: true });
};
