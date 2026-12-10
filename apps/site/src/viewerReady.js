// Viewer handshake: scripts/landing/viewer.js publishes `window.ashfoxViewer` and then fires
// `ashfox:viewer-ready` with the same API. The shell bundle defines this one waiter before any
// viewer or Studio script runs; the landing page and the Studio 3D stage both await it.
window.ashfoxWhenViewer = () =>
  window.ashfoxViewer
    ? Promise.resolve(window.ashfoxViewer)
    : new Promise((resolve) => {
        window.addEventListener('ashfox:viewer-ready', (event) => resolve(event.detail), {
          once: true,
        });
      });
