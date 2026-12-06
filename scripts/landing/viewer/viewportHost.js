import * as THREE from 'three';
import { isSoftwareWebGl } from '../../../packages/render-core/src/webglSoftware.ts';
import { configureStudioRenderer } from './ibl.js';

let sharedRenderer = null;
let softwareWebGl = false;
let defaultToneMapping = THREE.NeutralToneMapping;
let defaultToneMappingExposure = 0.9;
let rafId = 0;
let rrCursor = 0;
const entries = new Set();

const ensureSharedRenderer = () => {
  if (sharedRenderer) return sharedRenderer;
  sharedRenderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  });
  configureStudioRenderer(sharedRenderer);
  defaultToneMapping = sharedRenderer.toneMapping;
  defaultToneMappingExposure = sharedRenderer.toneMappingExposure;
  softwareWebGl = isSoftwareWebGl(sharedRenderer);
  sharedRenderer.domElement.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    for (const entry of entries) entry.onContextLost?.();
  });
  sharedRenderer.domElement.addEventListener('webglcontextrestored', () => {
    for (const entry of entries) entry.onContextRestored?.();
  });
  return sharedRenderer;
};

const syncCanvasSize = (entry, w, h) => {
  entry.width = Math.max(1, w);
  entry.height = Math.max(1, h);
  const dpr = entry.pixelRatio();
  const pw = Math.max(1, Math.floor(entry.width * dpr));
  const ph = Math.max(1, Math.floor(entry.height * dpr));
  if (entry.canvas.width !== pw || entry.canvas.height !== ph) {
    entry.canvas.width = pw;
    entry.canvas.height = ph;
  }
};

const drawEntry = (entry, delta) => {
  const renderer = ensureSharedRenderer();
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
    if (entry.ctx2d && entry.canvas.width > 0 && entry.canvas.height > 0) {
      entry.ctx2d.clearRect(0, 0, entry.canvas.width, entry.canvas.height);
      entry.ctx2d.drawImage(renderer.domElement, 0, 0, entry.canvas.width, entry.canvas.height);
    }
    entry.renderedFrames += 1;
  } finally {
    renderer.toneMapping = defaultToneMapping;
    renderer.toneMappingExposure = defaultToneMappingExposure;
  }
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
    const minInterval = softwareWebGl
      ? Math.max(candidate.minIntervalMs, SOFTWARE_MIN_INTERVAL_MS)
      : candidate.minIntervalMs;
    if (now - candidate.lastTickMs >= minInterval) {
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
  entry.resizeObs.disconnect();
  entry.visObs.disconnect();
  entry.canvas.remove();
  if (entries.size === 0 && rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
};

/** Returns current count of live WebGLRenderer contexts managed by ViewportHost (0 or 1). */
export const getActiveWebGlContextCount = () => (sharedRenderer ? 1 : 0);

const mountDisplayCanvas = (host, options) => {
  const canvas = document.createElement('canvas');
  canvas.style.display = 'block';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  if (options.ariaLabel) canvas.setAttribute('aria-label', options.ariaLabel);
  if (options.ariaHidden) canvas.setAttribute('aria-hidden', 'true');
  for (const prev of host.querySelectorAll('canvas')) prev.remove();
  if (options.prepend) host.prepend(canvas);
  else host.append(canvas);
  return canvas;
};

/**
 * Unifies `mounts.mount`, `mountScene`, and `mountBackdrop` behind ONE shared Flyweight
 * `THREE.WebGLRenderer` and single-active-context rAF scheduler.
 */
export const createViewportHost = (host, options = {}) => {
  const renderer = ensureSharedRenderer();
  const canvas = mountDisplayCanvas(host, options);
  const defaultDpr = softwareWebGl
    ? 1
    : Math.min(window.devicePixelRatio || 1, options.maxPixelRatio || 2);
  let customDpr = options.pixelRatio ?? defaultDpr;

  const entry = {
    host,
    canvas,
    ctx2d: canvas.getContext('2d'),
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

  syncCanvasSize(entry, entry.width, entry.height);
  entry.resizeObs = new ResizeObserver(() => {
    syncCanvasSize(entry, host.clientWidth || 1, host.clientHeight || 1);
    options.onResize?.(entry.width, entry.height);
  });
  entry.resizeObs.observe(host);
  entry.visObs = new IntersectionObserver((list) => {
    entry.visible = list.at(-1)?.isIntersecting ?? true;
  });
  entry.visObs.observe(host);
  entries.add(entry);
  ensureScheduler();

  return {
    renderer,
    canvas,
    isSoftware: softwareWebGl,
    getSize: () => ({ w: entry.width, h: entry.height }),
    setPixelRatio: (dpr) => {
      customDpr = dpr;
      syncCanvasSize(entry, entry.width, entry.height);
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
