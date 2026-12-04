import { initGallery } from './gallery.js';
import { buildCatalogIndex, readInitialState } from './state.js';
import { initStdlibGallery } from './stdlibGallery.js';
import { applyStudioState, openAsset, openStdModule, resetFilters } from './app/controller.js';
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
    stdlibEntries: [],
    stdlibIndex: new Map(),
    stdlibLoaded: false,
    stdlibLoading: false,
    stdlibError: false,
    visibleEntries: catalog,
    visibleStdEntries: [],
    galleryApi: null,
    stdlibGalleryApi: null,
    workbenchApi: null,
  };
};

const initStudio = () => {
  const root = document.querySelector('[data-studio-app]');
  const jsonEl = document.getElementById('asset-catalog-data');
  if (!root || !jsonEl) return;

  const ctx = createStudioContext(root, jsonEl);
  ctx.galleryApi = initGallery(root, {
    onOpenAsset: (id) => openAsset(ctx, id, { push: true }),
    onResetFilters: () => resetFilters(ctx),
  });
  ctx.stdlibGalleryApi = initStdlibGallery(root, {
    copy: ctx.copy,
    onOpenStd: (spec) => openStdModule(ctx, spec, { push: true }),
  });
  ctx.workbenchApi = initWorkbench(root, {
    lang: ctx.lang,
    copy: ctx.copy,
    catalogIndex: ctx.catalogIndex,
    onSelectAsset: (id) => openAsset(ctx, id, { push: false }),
    onSelectStd: (spec) =>
      openStdModule(ctx, spec, {
        push: true,
        clearFilters: !ctx.visibleStdEntries.some((e) => e.specifier === spec),
      }),
    onJumpAsset: (id) => openAsset(ctx, id, { push: true, clearFilters: true }),
    onResetFilters: () => resetFilters(ctx),
    onFilterTag: (tag) => {
      ctx.state.query = tag;
      applyStudioState(ctx, { reloadAsset: ctx.state.mode === 'workbench' });
    },
  });

  bindStudioEvents(ctx);
  applyStudioState(ctx, { push: false, reloadAsset: ctx.state.mode === 'workbench' });
};

initStudio();
