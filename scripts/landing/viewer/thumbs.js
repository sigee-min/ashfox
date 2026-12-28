import { renderThumbnail } from '@ashfox/render-core';
import { normalizeThumbSpec, thumbSpecKey } from './thumbSpec.js';

const THUMB_WIDTH = 640;
const THUMB_HEIGHT = 480;

const snapCanvasOutput = (canvas, asDataUrl) =>
  asDataUrl || typeof canvas.toBlob !== 'function'
    ? Promise.resolve(canvas.toDataURL('image/png'))
    : new Promise((resolve) =>
        canvas.toBlob(
          (blob) => resolve(blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/png')),
          'image/png',
        ),
      );

/** Thumbnail generator sharing the single Flyweight WebGLRenderer from ViewportHost. */
export const createThumbnailController = () => {
  let captureCanvas = null;
  let captureCtx = null;
  const cache = new Map();
  const inflight = new Map();
  let pending = Promise.resolve();
  let queueLength = 0;

  const ensureCapture2d = () => {
    if (captureCanvas && captureCtx) return { captureCanvas, captureCtx };
    captureCanvas = document.createElement('canvas');
    captureCanvas.width = THUMB_WIDTH;
    captureCanvas.height = THUMB_HEIGHT;
    captureCtx = captureCanvas.getContext('2d');
    if (!captureCtx) return null;
    return { captureCanvas, captureCtx };
  };
  const renderThumb = (spec, asDataUrl) => {
    const cap = ensureCapture2d();
    if (!cap) return Promise.resolve(null);
    return renderThumbnail(cap.captureCtx, spec, ASHFOX_PREVIEW_LOOKS).then(() =>
      snapCanvasOutput(cap.captureCanvas, asDataUrl),
    );
  };
  const render = (spec, { asDataUrl = false } = {}) => {
    const normalized = normalizeThumbSpec(spec);
    if (!normalized) return Promise.resolve(null);
    const key = thumbSpecKey(normalized);
    if (!asDataUrl && cache.has(key)) return Promise.resolve(cache.get(key));
    if (!asDataUrl && inflight.has(key)) return inflight.get(key);
    queueLength++;
    const promise = pending.then(() => renderThumb(normalized, asDataUrl));
    pending = promise
      .then(
        (url) => {
          if (!asDataUrl && url) cache.set(key, url);
        },
        () => {},
      )
      .finally(() => {
        queueLength--;
        if (!asDataUrl) inflight.delete(key);
      });
    if (!asDataUrl) inflight.set(key, promise);
    return promise;
  };
  const getStats = () => ({
    cacheSize: cache.size,
    queueLength,
    inflightCount: inflight.size,
  });

  return { render, getStats };
};
