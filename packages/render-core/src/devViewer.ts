import type { DevViewerState, ViewerContext } from './devViewer/contract';
import { createViewerDom } from './devViewer/dom';
import { subscribeDevViewerState } from './devViewer/events';
import { createEntryIntent } from './devViewer/intent';
import { createDevViewerRefresher, disposeDevViewer, pickAtPointer } from './devViewer/state';
import { type AssetViewer, createAssetViewer } from './viewer/assetViewer';

declare global {
  interface Window {
    __ashfoxDevViewer?: AssetViewer;
  }
}

/** Mirrors the session's selection into `?entry=` so a reload reopens what is on screen. */
const syncEntryParam = (id: string | null): void => {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set('entry', id);
  else url.searchParams.delete('entry');
  window.history.replaceState(null, '', url);
};

/** Selects the previewed entry; the server rebuilds and pushes an update. */
const selectEntry = async (id: string): Promise<boolean> => {
  const res = await fetch(`/api/select?entry=${encodeURIComponent(id)}`, { method: 'POST' });
  if (!res.ok) syncEntryParam(null);
  return res.ok;
};

const fetchDevViewerState = async (): Promise<DevViewerState | null> => {
  const res = await fetch('/api/state');
  if (!res.ok) return null;
  return (await res.json()) as DevViewerState;
};

export const mountDevViewer = (): void => {
  const dom = createViewerDom();
  let ctx!: ViewerContext;
  const viewer = createAssetViewer(dom.viewport, {
    maxPixelRatio: 2,
    enableDblClickReset: true,
    onClick: (x, y) => pickAtPointer(ctx, x, y),
  });
  ctx = { dom, viewer, activeRefs: [], selectable: [], highlight: null };
  window.__ashfoxDevViewer = viewer;
  const events = new EventSource('/events');
  const teardown = (): void => {
    window.removeEventListener('beforeunload', teardown);
    events.close();
    disposeDevViewer(ctx);
    if (window.__ashfoxDevViewer === viewer) delete window.__ashfoxDevViewer;
  };
  window.addEventListener('beforeunload', teardown);
  const refresh = createDevViewerRefresher(ctx, {
    fetchState: fetchDevViewerState,
    resolveEntryIntent: createEntryIntent(new URLSearchParams(window.location.search).get('entry')),
    selectEntry,
    syncEntryParam,
  });
  dom.entrySelect.onchange = () => void selectEntry(dom.entrySelect.value);
  subscribeDevViewerState(events, refresh);
};
