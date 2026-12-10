import { readInitialState, shortcutOwner } from '../state.js';
import { applyFilters, applyStudioState, closeDetail, stepSelection } from './controller.js';

const handleKeydown = (e, ctx) => {
  const { els, state, stageApi } = ctx;
  const mode = state.mode === 'stage' ? (stageApi.isFlyMode() ? 'fly' : 'orbit') : 'gallery';
  if (shortcutOwner(e, mode) !== 'studio') return;
  if (e.key === '/') {
    e.preventDefault();
    els.searchInput?.focus();
    els.searchInput?.select();
    return;
  }
  if (e.key === 'Escape') {
    if (document.activeElement === els.searchInput) els.searchInput.blur();
    else if (!document.fullscreenElement) closeDetail(ctx);
    return;
  }
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
  if (step) {
    e.preventDefault();
    stepSelection(ctx, step);
    return;
  }
  stageApi.handleShortcut(e);
};

export const bindStudioEvents = (ctx) => {
  const { els, state, catalog } = ctx;
  const apply = () => applyFilters(ctx);
  for (const btn of els.domainBtns) {
    btn.addEventListener('click', () => {
      state.domain = btn.dataset.domainTab;
      apply();
    });
  }
  els.genreSelect?.addEventListener('change', () => {
    state.genre = els.genreSelect.value;
    apply();
  });
  els.searchInput?.addEventListener('input', (e) => {
    state.query = e.target.value;
    apply();
  });
  document.addEventListener('keydown', (e) => handleKeydown(e, ctx));
  window.addEventListener('popstate', () => {
    Object.assign(state, readInitialState(catalog));
    applyStudioState(ctx, { push: false, reloadAsset: state.mode === 'stage' });
  });
};
