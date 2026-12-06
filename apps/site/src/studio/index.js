import { initGallery } from './gallery.js';
import { buildCatalogIndex, readInitialState } from './state.js';
import {
  applyStudioState,
  closeDetail,
  goToPage,
  openAsset,
  resetFilters,
  stepSelection,
} from './app/controller.js';
import { queryStudioElements } from './app/header.js';
import { bindStudioEvents } from './app/shortcuts.js';
import { initWorkbench } from './workbench.js';

const createStudioContext = (root, jsonEl) => {
  const catalog = JSON.parse(jsonEl.textContent || '[]');
  return {
    lang: root.dataset.locale || 'en',
    copy: JSON.parse(document.body.dataset.siteCopy || '{}'),
    catalog,
    catalogIndex: buildCatalogIndex(catalog),
    state: readInitialState(catalog),
    els: queryStudioElements(root),
    visibleEntries: catalog,
    galleryApi: null,
    workbenchApi: null,
  };
};

const initStudio = () => {
  const root = document.querySelector('[data-studio-app]');
  const jsonEl = document.getElementById('asset-catalog-data');
  if (!root || !jsonEl) return;

  const ctx = createStudioContext(root, jsonEl);
  ctx.galleryApi = initGallery(root, {
    copy: ctx.copy,
    onPage: (page) => goToPage(ctx, page),
    onOpenAsset: (id) => openAsset(ctx, id, { push: true }),
    onResetFilters: () => resetFilters(ctx),
  });
  ctx.workbenchApi = initWorkbench(root, {
    lang: ctx.lang,
    copy: ctx.copy,
    onBack: () => closeDetail(ctx),
    onStep: (step) => stepSelection(ctx, step),
    onFilterTag: (tag) => {
      ctx.state.query = tag;
      applyStudioState(ctx, { reloadAsset: ctx.state.mode === 'workbench' });
    },
  });

  bindStudioEvents(ctx);
  applyStudioState(ctx, { push: false, reloadAsset: ctx.state.mode === 'workbench' });
};

initStudio();
