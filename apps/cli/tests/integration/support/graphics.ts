import assert from 'node:assert/strict';

// Installed in the isolated capture page before Three creates the renderer.
export const monitor = `(() => {
  const errors = [];
  const contexts = new Set();
  const request = window.fetch.bind(window);
  window.fetch = async (...args) => {
    try {
      const response = await request(...args);
      if (!response.ok) errors.push('Asset HTTP ' + response.status + ': ' + response.url);
      return response;
    } catch (error) {
      errors.push(String(error));
      throw error;
    }
  };
  window.addEventListener('error', event => errors.push(event.message || event.target.src), true);
  window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
  console.error = (...args) => errors.push(args.join(' '));
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (...args) {
    const context = original.apply(this, args);
    if (context instanceof WebGL2RenderingContext) contexts.add(context);
    return context;
  };
  window.checkGraphics = () => {
    if (!contexts.size) throw new Error('Missing WebGL context');
    for (const gl of contexts) {
      const code = gl.getError();
      if (gl.isContextLost() || code !== gl.NO_ERROR) errors.push('GL error ' + code);
    }
    return errors;
  };
})()`;

export const verifyChunkBytes = (bytes: number) => {
  // Issue #364 specifies decimal KB independently of the area-scaled world budget.
  assert.ok(
    bytes > 0 && bytes <= 1_536_000,
    `World chunk size ${bytes} bytes exceeds 1536 KB or is empty`,
  );
};
