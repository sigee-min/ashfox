import { PAGE_SIZE, pageCount } from '../pagination.js';
import { collectGenres, filterCatalog, syncUrl } from '../state.js';
import { renderGenreSelect, syncHeaderControls } from './header.js';

/** Resolves the detail selection against the active results, never a fallback asset. */
const normalizeSelection = (state, visibleEntries) => {
  const index =
    state.mode === 'stage' ? visibleEntries.findIndex((entry) => entry.id === state.id) : -1;
  if (index < 0) {
    state.mode = 'gallery';
    state.id = '';
  }
  return index;
};

export const applyStudioState = (ctx, { push = false, reloadAsset = false } = {}) => {
  const { state, catalog, catalogIndex, galleryApi, stageApi } = ctx;
  if (state.genre !== 'all' && !collectGenres(catalog, state.domain).includes(state.genre)) {
    state.genre = 'all';
  }
  ctx.visibleEntries = filterCatalog(catalog, catalogIndex, state);
  const index = normalizeSelection(state, ctx.visibleEntries);
  state.page = Math.min(Math.max(1, state.page || 1), pageCount(ctx.visibleEntries.length));

  syncHeaderControls(ctx, ctx.visibleEntries.length);
  renderGenreSelect(ctx);
  galleryApi.update(ctx.visibleEntries, state.page, state.mode === 'gallery');
  stageApi.setActive(state.mode === 'stage');

  stageApi.setPosition(index + 1, index < 0 ? 0 : ctx.visibleEntries.length);
  if (index >= 0 && reloadAsset) stageApi.showAsset(ctx.visibleEntries[index]);
  syncUrl(state, { push });
};

export const openAsset = (ctx, id, { push = true } = {}) => {
  ctx.state.mode = 'stage';
  ctx.state.id = id;
  applyStudioState(ctx, { push, reloadAsset: true });
};

/** Filters changed: the result set is new, so start again from its first page. */
export const applyFilters = (ctx) => {
  ctx.state.page = 1;
  applyStudioState(ctx, { reloadAsset: ctx.state.mode === 'stage' });
};

export const goToPage = (ctx, page) => {
  ctx.state.page = page;
  applyStudioState(ctx, { push: true });
};

export const resetFilters = (ctx) => {
  Object.assign(ctx.state, { domain: 'all', genre: 'all', query: '', page: 1 });
  applyStudioState(ctx, { reloadAsset: ctx.state.mode === 'stage' });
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
  if (ctx.state.mode !== 'stage') return;
  ctx.state.mode = 'gallery';
  // Return to the page that holds the asset the reader was looking at.
  const index = ctx.visibleEntries.findIndex((entry) => entry.id === ctx.state.id);
  if (index >= 0) ctx.state.page = Math.floor(index / PAGE_SIZE) + 1;
  applyStudioState(ctx, { push: true });
};
