import { initGallery } from './gallery.js';
import { buildCatalogIndex, readInitialState } from './state.js';
import {
  applyFilters,
  applyStudioState,
  closeDetail,
  goToPage,
  openAsset,
  phoneLayout,
  resetFilters,
  stepSelection,
} from './app/controller.js';
import { queryStudioElements } from './app/header.js';
import { bindStudioEvents } from './app/shortcuts.js';
import { initStage } from './stage.js';

const createStudioContext = (root, jsonEl) => {
  const catalog = JSON.parse(jsonEl.textContent);
  return {
    copy: JSON.parse(document.body.dataset.siteCopy),
    catalog,
    catalogIndex: buildCatalogIndex(catalog),
    state: readInitialState(),
    els: queryStudioElements(root),
    visibleEntries: catalog,
    lastId: '',
    listTop: 0,
    galleryApi: null,
    stageApi: null,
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
    onOpenAsset: (id) => openAsset(ctx, id),
    onResetFilters: () => resetFilters(ctx),
  });
  ctx.stageApi = initStage(root, {
    copy: ctx.copy,
    onOpen: (id) => openAsset(ctx, id),
    onBack: () => closeDetail(ctx),
    onStep: (step) => stepSelection(ctx, step),
    onFilterTag: (tag) => {
      Object.assign(ctx.state, { domain: 'all', genre: 'all', query: tag });
      if (phoneLayout.matches) closeDetail(ctx);
      applyFilters(ctx);
    },
  });

  bindStudioEvents(ctx);
  applyStudioState(ctx, { follow: ctx.state.mode === 'stage' });
};

initStudio();
