/**
 * Single owner of the page's live viewer controller. A mount for the same host reuses the
 * controller; a superseded mount returns null and never disposes the controller a newer
 * mount is still using. The caller's signal cancels only its own mount generation.
 */
export const createViewerMounts = (createController) => {
  let active = null;
  let seq = 0;
  let releaseSignal = null;
  return {
    get active() {
      return active;
    },
    mount: async (host, src, options = {}) => {
      const { signal, ...loadOptions } = options;
      if (!host || signal?.aborted) return null;
      const mySeq = ++seq;
      releaseSignal?.();
      releaseSignal = null;
      if (!active || active.disposed || active.host !== host) {
        active?.dispose();
        active = null;
        active = createController(host, loadOptions);
      }
      const instance = active;
      if (signal) {
        const cancel = () => {
          if (mySeq !== seq || active !== instance) return;
          ++seq;
          releaseSignal = null;
          instance.stop();
        };
        signal.addEventListener('abort', cancel, { once: true });
        releaseSignal = () => signal.removeEventListener('abort', cancel);
      }
      const state = await instance.load(src, loadOptions);
      return mySeq === seq && state && active === instance ? instance : null;
    },
  };
};
