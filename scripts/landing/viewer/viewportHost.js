import * as THREE from 'three';
import { configureStudioRenderer } from './ibl.js';

let sharedRenderer = null;
let defaultToneMapping = THREE.NeutralToneMapping;
let defaultToneMappingExposure = 0.9;
let rafId = 0;
let rrCursor = 0;
let leasedEntry = null;
const entries = new Set();

const ensureSharedRenderer = (createRenderer) => {
  if (sharedRenderer) return sharedRenderer;
  const renderer = createRenderer
    ? createRenderer()
    : new THREE.WebGLRenderer({
        alpha: true,
        antialias: true,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      });
  try {
    configureStudioRenderer(renderer);
    renderer.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      for (const entry of entries) entry.onContextLost?.();
    });
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      for (const entry of entries) entry.onContextRestored?.();
    });
  } catch (error) {
    renderer.dispose();
    throw error;
  }
  defaultToneMapping = renderer.toneMapping;
  defaultToneMappingExposure = renderer.toneMappingExposure;
  sharedRenderer = renderer;
  return sharedRenderer;
};

const applyCanvasAriaLabel = (canvas, label) => {
  if (label) canvas.setAttribute('aria-label', label);
  else canvas.removeAttribute('aria-label');
};

const applyCanvasDisplayStyle = (canvas, options) => {
  canvas.style.display = 'block';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  applyCanvasAriaLabel(canvas, options.ariaLabel);
  if (options.ariaHidden) canvas.setAttribute('aria-hidden', 'true');
  else canvas.removeAttribute('aria-hidden');
};

const mountCanvasInHost = (host, canvas, prepend) => {
  for (const prev of host.querySelectorAll('canvas')) {
    if (prev !== canvas) prev.remove();
  }
  if (canvas.parentNode === host) return;
  if (prepend) host.prepend(canvas);
  else host.append(canvas);
};

const ensureFallbackCanvas = (entry) => {
  if (entry.fallbackCanvas) return entry.fallbackCanvas;
  const canvas = document.createElement('canvas');
  applyCanvasDisplayStyle(canvas, entry);
  entry.fallbackCanvas = canvas;
  entry.fallbackCtx = canvas.getContext('2d');
  return canvas;
};

const syncFallbackSize = (entry) => {
  if (!entry.fallbackCanvas) return;
  const dpr = entry.pixelRatio();
  const pw = Math.max(1, Math.floor(entry.width * dpr));
  const ph = Math.max(1, Math.floor(entry.height * dpr));
  if (entry.fallbackCanvas.width !== pw || entry.fallbackCanvas.height !== ph) {
    entry.fallbackCanvas.width = pw;
    entry.fallbackCanvas.height = ph;
  }
};

const snapshotEntry = (entry, renderer) => {
  const canvas = ensureFallbackCanvas(entry);
  syncFallbackSize(entry);
  if (entry.fallbackCtx && canvas.width > 0 && canvas.height > 0) {
    entry.fallbackCtx.clearRect(0, 0, canvas.width, canvas.height);
    entry.fallbackCtx.drawImage(renderer.domElement, 0, 0, canvas.width, canvas.height);
  }
  entry.snapshotFresh = true;
  return canvas;
};

const renderEntryFrame = (entry, renderer, delta) => {
  const dpr = entry.pixelRatio();
  if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
  renderer.setSize(entry.width, entry.height, false);
  renderer.shadowMap.enabled = entry.shadowEnabled;
  renderer.shadowMap.autoUpdate = entry.shadowAutoUpdate;
  renderer.localClippingEnabled = entry.localClipping;
  renderer.setClearColor(entry.clearHex, entry.clearAlpha);
  renderer.toneMapping = entry.toneMapping;
  renderer.toneMappingExposure = entry.toneMappingExposure;
  try {
    entry.onFrame(delta, renderer);
    entry.renderedFrames += 1;
  } finally {
    renderer.toneMapping = defaultToneMapping;
    renderer.toneMappingExposure = defaultToneMappingExposure;
  }
};

const leaseRendererTo = (entry, renderer) => {
  if (leasedEntry === entry && renderer.domElement.parentNode === entry.host) return;
  const prev = leasedEntry;
  if (prev && prev !== entry) {
    if (!prev.disposed && prev.host.isConnected && prev.visible && prev.renderedFrames > 0) {
      let fallback = prev.fallbackCanvas;
      if (!prev.snapshotFresh) {
        renderEntryFrame(prev, renderer, 0);
        fallback = snapshotEntry(prev, renderer);
      }
      mountCanvasInHost(prev.host, fallback, prev.prepend);
    } else if (renderer.domElement.parentNode === prev.host) {
      renderer.domElement.remove();
    }
  }
  leasedEntry = entry;
  applyCanvasDisplayStyle(renderer.domElement, entry);
  mountCanvasInHost(entry.host, renderer.domElement, entry.prepend);
};

const isDrawingCandidate = (entry) =>
  !entry.disposed && !entry.paused && entry.visible && entry.host.isConnected && entry.canDraw();

const hasConcurrentDrawingEntry = (entry) => {
  let interactiveCount = 0;
  let backdropCount = 0;
  for (const candidate of entries) {
    if (!isDrawingCandidate(candidate)) continue;
    if (candidate.isBackdrop) backdropCount += 1;
    else interactiveCount += 1;
  }
  if (entry.isBackdrop) return interactiveCount > 0 || backdropCount > 1;
  return interactiveCount > 1;
};

const syncEntrySize = (entry, w, h) => {
  entry.width = Math.max(1, w);
  entry.height = Math.max(1, h);
  syncFallbackSize(entry);
};

const drawEntry = (entry, delta) => {
  const renderer = ensureSharedRenderer(entry.createRenderer);
  leaseRendererTo(entry, renderer);
  entry.snapshotFresh = false;
  renderEntryFrame(entry, renderer, delta);
  if (hasConcurrentDrawingEntry(entry)) snapshotEntry(entry, renderer);
};

const SOFTWARE_MIN_INTERVAL_MS = 100;

const pickActiveEntry = (now) => {
  const ready = [...entries].filter(
    (e) => !e.disposed && !e.paused && e.visible && e.host.isConnected && e.canDraw(),
  );
  if (ready.length === 0) return null;
  const interactive = ready.filter((e) => !e.isBackdrop);
  const pool = interactive.length > 0 ? interactive : ready;
  for (let i = 0; i < pool.length; i += 1) {
    const candidate = pool[(rrCursor + i) % pool.length];
    if (now - candidate.lastTickMs >= candidate.minIntervalMs) {
      rrCursor = (rrCursor + i + 1) % pool.length;
      return candidate;
    }
  }
  return null;
};

const tickScheduler = (now) => {
  rafId = 0;
  if (entries.size === 0) return;
  if (!document.hidden) {
    const target = pickActiveEntry(now);
    if (target) {
      const prevMs = target.lastTickMs || now;
      target.lastTickMs = now;
      drawEntry(target, Math.min(Math.max(0, (now - prevMs) / 1000), 0.1));
    }
  }
  rafId = requestAnimationFrame(tickScheduler);
};

const ensureScheduler = () => {
  if (!rafId && entries.size > 0 && typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(tickScheduler);
  }
};

const releaseEntry = (entry) => {
  if (entry.disposed) return;
  entry.disposed = true;
  entries.delete(entry);
  entry.resizeObs?.disconnect();
  entry.visObs?.disconnect();
  if (leasedEntry === entry) {
    leasedEntry = null;
    if (sharedRenderer?.domElement.parentNode === entry.host) {
      sharedRenderer.domElement.remove();
    }
  }
  entry.fallbackCanvas?.remove();
  entry.fallbackCanvas = null;
  entry.fallbackCtx = null;
  if (entries.size === 0 && rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
};

/** Returns current count of live WebGLRenderer contexts managed by ViewportHost (0 or 1). */
export const getActiveWebGlContextCount = () => (sharedRenderer ? 1 : 0);

/**
 * Unifies `mounts.mount`, `mountScene`, and `mountBackdrop` behind ONE shared Flyweight
 * `THREE.WebGLRenderer` and single-active-context rAF scheduler with direct swapchain lease.
 */
export const createViewportHost = (host, options = {}) => {
  const renderer = ensureSharedRenderer(options.createRenderer);
  const resolveDefaultDpr = (maxDpr) => Math.min(window.devicePixelRatio || 1, maxDpr || 2);
  let customDpr = options.pixelRatio ?? resolveDefaultDpr(options.maxPixelRatio);

  const entry = {
    host,
    fallbackCanvas: null,
    fallbackCtx: null,
    snapshotFresh: false,
    prepend: Boolean(options.prepend),
    ariaLabel: options.ariaLabel || '',
    ariaHidden: Boolean(options.ariaHidden),
    createRenderer: options.createRenderer,
    width: host.clientWidth || 1,
    height: host.clientHeight || 1,
    visible: true,
    paused: false,
    disposed: false,
    isBackdrop: Boolean(options.isBackdrop),
    shadowEnabled: options.shadowEnabled ?? true,
    shadowAutoUpdate: options.shadowAutoUpdate ?? true,
    localClipping: false,
    clearHex: 0x000000,
    clearAlpha: options.clearAlpha ?? 0,
    toneMapping: options.toneMapping ?? defaultToneMapping,
    toneMappingExposure: options.toneMappingExposure ?? defaultToneMappingExposure,
    minIntervalMs: options.minIntervalMs ?? 0,
    lastTickMs: 0,
    renderedFrames: 0,
    pixelRatio: () => customDpr,
    canDraw: () => options.canDraw?.() ?? true,
    onFrame: options.onFrame ?? (() => {}),
    onContextLost: options.onContextLost,
    onContextRestored: options.onContextRestored,
    resizeObs: null,
    visObs: null,
  };

  try {
    syncEntrySize(entry, entry.width, entry.height);
    entry.resizeObs = new ResizeObserver(() => {
      syncEntrySize(entry, host.clientWidth || 1, host.clientHeight || 1);
      options.onResize?.(entry.width, entry.height);
    });
    entry.resizeObs.observe(host);
    entry.visObs = new IntersectionObserver((list) => {
      entry.visible = list.at(-1)?.isIntersecting ?? true;
    });
    entry.visObs.observe(host);
    entries.add(entry);
    if (leasedEntry === null) leaseRendererTo(entry, renderer);
    ensureScheduler();
  } catch (error) {
    releaseEntry(entry);
    throw error;
  }

  return {
    renderer,
    get canvas() {
      return leasedEntry === entry ? renderer.domElement : entry.fallbackCanvas;
    },
    getSize: () => ({ w: entry.width, h: entry.height }),
    setAriaLabel: (label) => {
      if (entry.ariaLabel === label) return;
      entry.ariaLabel = label;
      if (leasedEntry === entry) applyCanvasAriaLabel(renderer.domElement, label);
      if (entry.fallbackCanvas) applyCanvasAriaLabel(entry.fallbackCanvas, label);
    },
    setPixelRatio: (dpr) => {
      customDpr = dpr;
      syncEntrySize(entry, entry.width, entry.height);
    },
    setShadowEnabled: (enabled) => {
      entry.shadowEnabled = Boolean(enabled);
    },
    setShadowAutoUpdate: (enabled) => {
      entry.shadowAutoUpdate = Boolean(enabled);
    },
    setLocalClipping: (enabled) => {
      entry.localClipping = Boolean(enabled);
    },
    setClearColor: (hex, alpha) => {
      entry.clearHex = hex;
      entry.clearAlpha = alpha;
    },
    setPaused: (paused) => {
      entry.paused = Boolean(paused);
    },
    setMinIntervalMs: (ms) => {
      entry.minIntervalMs = Math.max(0, ms);
    },
    renderNow: (delta = 0) => {
      if (entry.disposed) return;
      entry.lastTickMs = performance.now();
      drawEntry(entry, delta);
    },
    dispose: () => releaseEntry(entry),
  };
};
