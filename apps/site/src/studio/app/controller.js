import { PAGE_SIZE, pageCount } from '../pagination.js';
import { collectGenres, filterCatalog, syncUrl } from '../state.js';
import { renderGenreSelect, syncHeaderControls } from './header.js';

/** On a phone the list and an open asset take turns; wider screens show both. */
export const phoneLayout = window.matchMedia('(max-width: 720px)');

/**
 * Applies the state to the list, the stage and the address. `follow` turns the list to the page
 * that holds the open asset; filters and paging leave the open asset alone.
 */
export const applyStudioState = (ctx, { push = false, follow = false } = {}) => {
  const { state, catalog, catalogIndex, galleryApi, stageApi } = ctx;
  if (state.genre !== 'all' && !collectGenres(catalog, state.domain).includes(state.genre)) {
    state.genre = 'all';
  }
  const visible = (ctx.visibleEntries = filterCatalog(catalog, catalogIndex, state));
  if (!catalogIndex.has(state.id)) Object.assign(state, { mode: 'gallery', id: '' });
  const open = state.mode === 'stage';
  // With nothing open the stage shows a picture: the asset closed last, or the first result.
  const shown = catalogIndex.get(open ? state.id : ctx.lastId)?.entry ?? visible[0] ?? catalog[0];
  const index = visible.indexOf(shown);
  if (follow && index >= 0) state.page = Math.floor(index / PAGE_SIZE) + 1;
  state.page = Math.min(Math.max(1, state.page), pageCount(visible.length));

  syncHeaderControls(ctx, visible.length);
  renderGenreSelect(ctx);
  galleryApi.update(visible, state.page, open || !phoneLayout.matches ? shown.id : '');
  if (follow) galleryApi.reveal(shown.id);
  stageApi.setPosition(index + 1, visible.length);
  // Nothing of a closed asset is fetched on a phone, where its stage is out of sight.
  if (open || !phoneLayout.matches) stageApi.show(shown, open);
  syncUrl(state, { push });
};

export const openAsset = (ctx, id, { push = true } = {}) => {
  const keepRow = ctx.galleryApi.hasFocus();
  if (ctx.state.mode === 'gallery') ctx.listTop = window.scrollY;
  Object.assign(ctx.state, { mode: 'stage', id });
  applyStudioState(ctx, { push, follow: true });
  if (phoneLayout.matches) ctx.stageApi.focus();
  else if (keepRow) ctx.galleryApi.focus(id);
};

/** Filters changed: the result set is new, so start again from its first page. */
export const applyFilters = (ctx) => {
  ctx.state.page = 1;
  ctx.lastId = '';
  applyStudioState(ctx);
};

export const goToPage = (ctx, page) => {
  ctx.state.page = page;
  applyStudioState(ctx, { push: true });
};

export const resetFilters = (ctx) => {
  Object.assign(ctx.state, { domain: 'all', genre: 'all', query: '' });
  applyFilters(ctx);
};

/** Steps to the previous or next item of the current filtered list, wrapping at either end. */
export const stepSelection = (ctx, step) => {
  const list = ctx.visibleEntries;
  if (!list.length) return;
  const idx = list.findIndex((item) => item.id === ctx.state.id);
  const next = list[idx < 0 ? 0 : (idx + step + list.length) % list.length];
  openAsset(ctx, next.id, { push: false });
};

/** Closes the open asset and returns the keyboard to its row, also after the browser's Back. */
export const showGallery = (ctx, options) => {
  ctx.lastId = ctx.state.id;
  ctx.state.mode = 'gallery';
  ctx.state.id = '';
  applyStudioState(ctx, options);
  if (phoneLayout.matches) window.scrollTo({ top: ctx.listTop, behavior: 'instant' });
  ctx.galleryApi.focus(ctx.lastId);
};

export const closeDetail = (ctx) => {
  if (ctx.state.mode === 'stage') showGallery(ctx, { push: true, follow: true });
};
