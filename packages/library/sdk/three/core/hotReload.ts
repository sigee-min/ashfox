import type {
  AshfoxAssetUpdateEvent,
  AshfoxHotReloadHandle,
  AshfoxHotReloadOptions,
} from './types';

function resolveDevBaseUrl(explicit?: string, manifestUrl?: string): string {
  if (explicit) return explicit.replace(/\/+$/, '');
  if (manifestUrl && /^https?:\/\//i.test(manifestUrl)) {
    try {
      return new URL(manifestUrl).origin;
    } catch {
      /* ignore */
    }
  }
  return '';
}

function parseSseAssetUpdate(raw: string): AshfoxAssetUpdateEvent | null {
  try {
    const parsed = JSON.parse(raw) as Partial<AshfoxAssetUpdateEvent> | null;
    if (
      !parsed ||
      parsed.type !== 'asset_updated' ||
      typeof parsed.hash !== 'string' ||
      typeof parsed.assetId !== 'string'
    ) {
      return null;
    }
    return {
      type: 'asset_updated',
      assetId: parsed.assetId,
      kind: String(parsed.kind ?? 'model'),
      url: String(parsed.url ?? ''),
      hash: parsed.hash,
      timestamp: Number(parsed.timestamp ?? 0),
    };
  } catch {
    return null;
  }
}

function isSseReadyEvent(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown } | null;
    return parsed?.kind === 'ready';
  } catch {
    return false;
  }
}

interface HotReloadHost {
  readonly isDisposed: () => boolean;
  readonly manifestUrl: string | undefined;
  readonly fetchFn: typeof fetch | undefined;
  readonly onInvalidate: () => void;
  readonly handles: Set<AshfoxHotReloadHandle>;
}

export function createHotReloadHandle(
  host: HotReloadHost,
  hrOpts?: AshfoxHotReloadOptions,
): AshfoxHotReloadHandle {
  if (host.isDisposed()) throw new Error('Ashfox runtime disposed');
  const base = resolveDevBaseUrl(hrOpts?.devServerUrl, host.manifestUrl);
  let closed = false;
  let lastHash: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let refreshInFlight: Promise<AshfoxAssetUpdateEvent | null> | null = null;
  const applyUpdate = (ev: AshfoxAssetUpdateEvent | null): AshfoxAssetUpdateEvent | null => {
    if (!ev || closed || host.isDisposed() || ev.hash === lastHash) return null;
    lastHash = ev.hash;
    host.onInvalidate();
    hrOpts?.onAssetUpdated?.(ev);
    return ev;
  };
  const refresh = (): Promise<AshfoxAssetUpdateEvent | null> => {
    if (closed || host.isDisposed() || !host.fetchFn) return Promise.resolve(null);
    if (refreshInFlight) return refreshInFlight;
    const fetchFn = host.fetchFn;
    refreshInFlight = fetchFn(`${base}/events/latest.json`, { cache: 'no-store' })
      .then(async (res) => (res.ok ? applyUpdate(parseSseAssetUpdate(await res.text())) : null))
      .finally(() => {
        refreshInFlight = null;
      });
    return refreshInFlight;
  };
  const EsCtor =
    hrOpts?.EventSourceCtor ?? (typeof EventSource === 'function' ? EventSource : undefined);
  const es = EsCtor ? new EsCtor(`${base}/events`) : undefined;
  const syncLatest = (): void => {
    void refresh().catch((err) => hrOpts?.onError?.(err));
  };
  const onMessage = (msg: MessageEvent): void => {
    const raw = String(msg.data ?? '');
    const ev = parseSseAssetUpdate(raw);
    if (ev) {
      applyUpdate(ev);
      return;
    }
    if (isSseReadyEvent(raw)) syncLatest();
  };
  const onError = (err: unknown): void => {
    if (!closed) hrOpts?.onError?.(err);
  };
  if (es) {
    es.addEventListener('open', syncLatest as EventListener);
    es.addEventListener('message', onMessage as EventListener);
    es.addEventListener('error', onError);
  }
  if (!es || (hrOpts?.pollIntervalMs ?? 0) > 0) {
    const interval = Math.max(50, hrOpts?.pollIntervalMs ?? 500);
    timer = setInterval(syncLatest, interval);
  }
  const handle: AshfoxHotReloadHandle = {
    refresh,
    close() {
      if (closed) return;
      closed = true;
      host.handles.delete(handle);
      if (es) {
        es.removeEventListener('open', syncLatest as EventListener);
        es.removeEventListener('message', onMessage as EventListener);
        es.removeEventListener('error', onError);
        es.close();
      }
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
  host.handles.add(handle);
  return handle;
}
