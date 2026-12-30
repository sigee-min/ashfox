import type * as THREE from 'three';

export function createContextTracker(
  onInvalidate: () => void,
  onLoss?: () => void,
  onRestore?: () => void,
) {
  let canvas: EventTarget | undefined;
  let lastGl: WebGLRenderingContext | null | undefined;
  let lost = false;
  let gen = 0;

  function invalidate() {
    gen++;
    onInvalidate();
  }
  function onLost() {
    lost = true;
    onLoss?.();
    invalidate();
  }
  function onRestored() {
    lost = false;
    onRestore?.();
    invalidate();
  }
  function detach() {
    canvas?.removeEventListener('webglcontextlost', onLost);
    canvas?.removeEventListener('webglcontextrestored', onRestored);
    canvas = undefined;
  }
  function isLost(renderer: THREE.WebGLRenderer) {
    const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
    const current = Boolean(gl && typeof gl.isContextLost === 'function' && gl.isContextLost());
    const changed = lost !== current || (lastGl !== undefined && gl !== lastGl);
    lost = current;
    lastGl = gl;
    if (changed) invalidate();
    return current;
  }
  return {
    gen: () => gen,
    isCurrent(renderer: THREE.WebGLRenderer, captured: number) {
      return !isLost(renderer) && gen === captured;
    },
    sync(renderer: THREE.WebGLRenderer) {
      const dom = renderer.domElement;
      const next = typeof dom?.addEventListener === 'function' ? dom : undefined;
      if (canvas !== next) {
        detach();
        canvas = next;
        canvas?.addEventListener('webglcontextlost', onLost);
        canvas?.addEventListener('webglcontextrestored', onRestored);
      }
      return isLost(renderer);
    },
    dispose() {
      detach();
      lastGl = undefined;
    },
  };
}
