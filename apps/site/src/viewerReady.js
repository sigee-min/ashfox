// Starts the 3D viewer on the first request for it, once per page; cancellation belongs to each
// waiting request. The page names the script in an inert data-viewer-src attribute.
(() => {
  const TIMEOUT_MS = 15000;
  const unavailable = Object.freeze({ status: 'unavailable' });
  const cancelled = Object.freeze({ status: 'cancelled' });
  let script = null;
  let ready = null;
  let loading = null;

  const settled = () => {
    if (window.ashfoxViewer)
      ready ??= Object.freeze({ status: 'ready', viewer: window.ashfoxViewer });
    return ready;
  };
  const load = () => {
    if (!script) {
      const src = document.querySelector('[data-viewer-src]')?.dataset.viewerSrc;
      if (!src) return Promise.resolve(unavailable);
      script = Object.assign(document.createElement('script'), { src });
      document.head.append(script);
    }
    // The script outlives a wait: a timeout ends only the wait. The latest wait owns the script's
    // one handler, so a script that ends without a viewer is dropped however late it ends.
    return new Promise((resolve) => {
      const finish = () => {
        window.clearTimeout(timer);
        resolve(settled() ?? unavailable);
      };
      const timer = window.setTimeout(finish, TIMEOUT_MS);
      script.onload = script.onerror = () => {
        script.onload = script.onerror = null;
        if (!settled()) {
          script.remove();
          script = null;
        }
        finish();
      };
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
