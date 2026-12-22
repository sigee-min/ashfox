// Starts the 3D viewer on the first request for it, once per page; cancellation belongs to each
// waiting request. The page names the script in an inert data-viewer-src attribute.
(() => {
  const TIMEOUT_MS = 15000;
  const unavailable = Object.freeze({ status: 'unavailable' });
  const cancelled = Object.freeze({ status: 'cancelled' });
  const shipped = document.querySelector('script[src^="/static/viewer-"][src$=".js"]');
  let script = shipped;
  let ready = null;
  let loading = null;

  const settled = () => {
    if (window.ashfoxViewer)
      ready ??= Object.freeze({ status: 'ready', viewer: window.ashfoxViewer });
    return ready;
  };
  const load = () => {
    // Once the document is complete, a script that came with it has run or failed.
    if (script === shipped && document.readyState === 'complete') script = null;
    if (!script) {
      const src = document.querySelector('[data-viewer-src]')?.dataset.viewerSrc;
      if (!src) return Promise.resolve(unavailable);
      script = Object.assign(document.createElement('script'), { src });
      document.head.append(script);
    }
    return new Promise((resolve) => {
      const listeners = new AbortController();
      const finish = () => {
        window.clearTimeout(timer);
        listeners.abort();
        resolve(settled() ?? unavailable);
      };
      // A failed script is dropped so that the next request starts a new one. A stalled one stays:
      // the next request waits for it again, and the viewer never runs twice.
      const onEnd = () => {
        if (!settled()) {
          script.remove();
          script = null;
        }
        finish();
      };
      const timer = window.setTimeout(finish, TIMEOUT_MS);
      const options = { signal: listeners.signal };
      script.addEventListener('load', onEnd, options);
      script.addEventListener('error', onEnd, options);
      window.addEventListener('load', onEnd, options);
    });
  };

  window.ashfoxWhenViewer = (signal) => {
    if (signal?.aborted) return Promise.resolve(cancelled);
    if (settled()) return Promise.resolve(ready);
    loading ??= load().finally(() => (loading = null));
    return new Promise((resolve) => {
      const onAbort = () => resolve(cancelled);
      signal?.addEventListener('abort', onAbort, { once: true });
      void loading.then((result) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      });
    });
  };
})();
