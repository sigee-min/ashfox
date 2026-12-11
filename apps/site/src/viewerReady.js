// One terminal handshake per page; cancellation belongs to each waiting selection.
(() => {
  const script = document.querySelector('script[src^="/static/viewer-"][src$=".js"]');
  const unavailable = Object.freeze({ status: 'unavailable' });
  const cancelled = Object.freeze({ status: 'cancelled' });
  const waiters = new Set();
  let terminal = null;
  let timer;

  const finish = (result) => {
    if (terminal) return;
    terminal = Object.freeze(result);
    window.clearTimeout(timer);
    window.removeEventListener('ashfox:viewer-ready', onScriptSettled);
    document.removeEventListener('DOMContentLoaded', onScriptSettled);
    script?.removeEventListener('load', onScriptSettled);
    script?.removeEventListener('error', onScriptSettled);
    for (const resolve of waiters) resolve(terminal);
    waiters.clear();
  };
  const onScriptSettled = () =>
    finish(window.ashfoxViewer ? { status: 'ready', viewer: window.ashfoxViewer } : unavailable);

  window.ashfoxWhenViewer = (signal) => {
    if (signal?.aborted) return Promise.resolve(cancelled);
    if (terminal) return Promise.resolve(terminal);
    return new Promise((resolve) => {
      const settle = (result) => {
        waiters.delete(settle);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const onAbort = () => settle(cancelled);
      waiters.add(settle);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  if (window.ashfoxViewer || !script || document.readyState === 'complete') {
    onScriptSettled();
    return;
  }
  window.addEventListener('ashfox:viewer-ready', onScriptSettled);
  script.addEventListener('load', onScriptSettled);
  script.addEventListener('error', onScriptSettled);
  document.addEventListener('DOMContentLoaded', onScriptSettled, { once: true });
  // A stalled request must not hold the landing queue or a Studio selection forever.
  timer = window.setTimeout(onScriptSettled, 15000);
})();
