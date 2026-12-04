import { isCodePaneScrollKey, readInitialState } from '../state.js';
import { applyStudioState, openAsset, openStdModule } from './controller.js';

const isInputTarget = (target) =>
  target instanceof HTMLElement &&
  (target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable);

const stepSelection = (ctx, step) => {
  const { state, visibleEntries, visibleStdEntries } = ctx;
  if (state.source === 'stdlib') {
    if (!visibleStdEntries.length) return;
    const idx = visibleStdEntries.findIndex((item) => item.specifier === state.stdId);
    const nextIdx =
      idx < 0 ? 0 : (idx + step + visibleStdEntries.length) % visibleStdEntries.length;
    openStdModule(ctx, visibleStdEntries[nextIdx].specifier, { push: false });
    return;
  }
  if (!visibleEntries.length) return;
  const idx = visibleEntries.findIndex((item) => item.id === state.id);
  const nextIdx = idx < 0 ? 0 : (idx + step + visibleEntries.length) % visibleEntries.length;
  openAsset(ctx, visibleEntries[nextIdx].id, { push: false });
};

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
    else if (state.mode === 'workbench' && !document.fullscreenElement) {
      state.mode = 'gallery';
      applyStudioState(ctx, { push: true });
    }
    return;
  }
  if (isInputTarget(e.target) || isCodePaneScrollKey(e) || state.mode !== 'workbench') return;
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !workbenchApi.isFlyMode?.()) {
    e.preventDefault();
    stepSelection(ctx, e.key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (
    e.key === ' ' &&
    (e.target instanceof HTMLButtonElement || e.target instanceof HTMLAnchorElement)
  ) {
    return;
  }
  if (state.source === 'showcase') workbenchApi.handleShortcut(e);
};

export const bindStudioEvents = (ctx) => {
  const { els, state, catalog } = ctx;
  for (const btn of els.sourceBtns) {
    btn.addEventListener('click', () => {
      const nextSource = btn.dataset.sourceTab;
      if (!nextSource || nextSource === state.source) return;
      state.source = nextSource;
      state.query = '';
      applyStudioState(ctx, { push: true, reloadAsset: state.mode === 'workbench' });
    });
  }
  for (const btn of els.domainBtns) {
    btn.addEventListener('click', () => {
      state.domain = btn.dataset.domainTab;
      applyStudioState(ctx, { reloadAsset: state.mode === 'workbench' });
    });
  }
  for (const btn of els.stdlibDomainBtns) {
    btn.addEventListener('click', () => {
      state.stdlibDomain = btn.dataset.stdlibDomainTab;
      applyStudioState(ctx, { reloadAsset: state.mode === 'workbench' });
    });
  }
  for (const btn of els.modeBtns) {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.studioModeBtn;
      if (nextMode === state.mode) return;
      state.mode = nextMode;
      applyStudioState(ctx, { push: true, reloadAsset: nextMode === 'workbench' });
    });
  }
  els.searchInput?.addEventListener('input', (e) => {
    state.query = e.target.value;
    applyStudioState(ctx, { reloadAsset: state.mode === 'workbench' });
  });
  document.addEventListener('keydown', (e) => handleKeydown(e, ctx));
  window.addEventListener('popstate', () => {
    Object.assign(state, readInitialState(catalog));
    applyStudioState(ctx, { push: false, reloadAsset: state.mode === 'workbench' });
  });
};
