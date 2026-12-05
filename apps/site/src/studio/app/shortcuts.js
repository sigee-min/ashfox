import { isCodePaneScrollKey, readInitialState } from '../state.js';
import { applyStudioState, closeDetail, stepSelection } from './controller.js';

const isInputTarget = (target) =>
  target instanceof HTMLElement &&
  (target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable);

const handleKeydown = (e, ctx) => {
  const { els, state, workbenchApi } = ctx;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/' && !isInputTarget(e.target)) {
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
  if (isInputTarget(e.target) || isCodePaneScrollKey(e) || state.mode !== 'workbench') return;
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
  if (step && !workbenchApi.isFlyMode?.()) {
    e.preventDefault();
    stepSelection(ctx, step);
    return;
  }
  if (
    e.key === ' ' &&
    (e.target instanceof HTMLButtonElement || e.target instanceof HTMLAnchorElement)
  ) {
    return;
  }
  workbenchApi.handleShortcut(e);
};

export const bindStudioEvents = (ctx) => {
  const { els, state, catalog } = ctx;
  const apply = () => applyStudioState(ctx, { reloadAsset: state.mode === 'workbench' });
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
    applyStudioState(ctx, { push: false, reloadAsset: state.mode === 'workbench' });
  });
};
