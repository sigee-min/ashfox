/**
 * Single owner of the page's live viewer controller. A mount for the same host reuses the
 * controller; a superseded mount returns null and never disposes the controller a newer
 * mount is still using.
 */
export const createViewerMounts = (createController) => {
  let active = null;
  let seq = 0;
  return {
    get active() {
      return active;
    },
    mount: async (host, src, options = {}) => {
      if (!host) return null;
      const mySeq = ++seq;
      if (!active || active.host !== host) {
        active?.dispose();
        active = createController(host, options);
      }
      const instance = active;
      const state = await instance.load(src, options);
      return mySeq === seq && state && active === instance ? instance : null;
    },
  };
};
