import type { DevViewerState, ViewerContext } from './devViewer/contract';
import { createViewerDom } from './devViewer/dom';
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
  return res.ok ? ((await res.json()) as DevViewerState) : null;
};

const isViewerStateEvent = (data: string): boolean => {
  try {
    const event: unknown = JSON.parse(data);
    return (
      typeof event === 'object' &&
      event !== null &&
      'kind' in event &&
      (event.kind === 'ready' || event.kind === 'update') &&
      'revision' in event &&
      Number.isSafeInteger(event.revision) &&
      Object.keys(event).length === 2
    );
  } catch {
    return false;
  }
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
  // Selection is session-wide; assert `?entry=` at most once so two viewers never ping-pong.
  let pendingEntry = new URLSearchParams(window.location.search).get('entry');
  const refresh = createDevViewerRefresher(ctx, {
    fetchState: fetchDevViewerState,
    resolveEntryIntent: (selected) => {
      const id = pendingEntry;
      pendingEntry = null;
      return id && id !== selected ? id : null;
    },
    selectEntry,
    syncEntryParam,
  });
  dom.entrySelect.onchange = () => void selectEntry(dom.entrySelect.value);
  // The initial and reconnect snapshots both come from the ready notification.
  events.addEventListener('message', ({ data }: MessageEvent<string>) => {
    if (isViewerStateEvent(data)) void refresh();
  });
};
