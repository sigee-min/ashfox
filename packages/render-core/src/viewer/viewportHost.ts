import * as THREE from 'three';
import { configureStudioRenderer, registerSkyBakeOwner } from '../viewportEnvironment';

export interface ViewportHostOptions {
  readonly createRenderer?: () => THREE.WebGLRenderer;
  readonly prepend?: boolean;
  readonly ariaLabel?: string;
  readonly ariaHidden?: boolean;
  readonly isBackdrop?: boolean;
  readonly clearAlpha?: number;
  readonly maxPixelRatio?: number;
  readonly minIntervalMs?: number;
  readonly visibilityRootMargin?: string;
  readonly visibilityThreshold?: number;
  readonly canDraw?: () => boolean;
  readonly onResize?: (w: number, h: number) => void;
  readonly onVisibilityChange?: (visible: boolean) => void;
  /** Advance controls before acquiring or clearing the shared canvas. */
  readonly onTick?: (delta: number) => number | false;
  readonly onFrame?: (delta: number, renderer: THREE.WebGLRenderer) => void;
  readonly onContextLost?: () => void;
  readonly onContextRestored?: () => void;
}

interface ViewportLifecycleStats {
  readonly rendererCreations: number;
  readonly activeContexts: number;
  readonly activeEntries: number;
  readonly drawableEntries: number;
  readonly rafActive: boolean;
  readonly borrowCount: number;
  readonly hasLeasedHost: boolean;
}

let sharedRenderer: THREE.WebGLRenderer | null = null;
let releaseSharedSkyBake: (() => void) | null = null;
let sharedContextLostHandler: ((e: Event) => void) | null = null;
let sharedContextRestoredHandler: (() => void) | null = null;
let defaultToneMapping: THREE.ToneMapping = THREE.NoToneMapping;
let defaultToneMappingExposure = 1;
let contextLost = false;
const unavailable = (r: THREE.WebGLRenderer) => contextLost || r.getContext().isContextLost();
let rafId = 0;
let rrCursor = 0;
let leased: ViewportHost | null = null;
let rendererCreations = 0;
let activeBorrows = 0;
let borrowCount = 0;
let borrowChain: Promise<unknown> = Promise.resolve();
let visibilityListenerBound = false;
const entries = new Set<ViewportHost>();

const resolveDpr = (maxDpr?: number): number =>
  Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, maxDpr || 2);

const isDocumentHidden = (): boolean => typeof document !== 'undefined' && document.hidden;

const isInitiallyVisible = (host: HTMLElement): boolean => {
  if (typeof window === 'undefined' || typeof host.getBoundingClientRect !== 'function') {
    return true;
  }
  const rect = host.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return true;
  const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
  const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
  return (
    rect.bottom > 0 && rect.right > 0 && (vh === 0 || rect.top < vh) && (vw === 0 || rect.left < vw)
  );
};

const disposeSharedRendererIfIdle = (): void => {
  if (!sharedRenderer || entries.size > 0 || activeBorrows > 0) return;
  const r = sharedRenderer;
  sharedRenderer = null;
  contextLost = false;
  if (sharedContextLostHandler) {
    r.domElement.removeEventListener('webglcontextlost', sharedContextLostHandler);
    sharedContextLostHandler = null;
  }
  if (sharedContextRestoredHandler) {
    r.domElement.removeEventListener('webglcontextrestored', sharedContextRestoredHandler);
    sharedContextRestoredHandler = null;
  }
  if (r.domElement.parentNode) r.domElement.remove();
  releaseSharedSkyBake?.();
  releaseSharedSkyBake = null;
  r.dispose();
};

const stopScheduler = (): void => {
  if (rafId && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
};

const onDocumentVisibility = (): void => {
  if (isDocumentHidden()) stopScheduler();
  else wakeViewportScheduler();
};

const syncVisibilityListener = (): void => {
  if (typeof document === 'undefined') return;
  const shouldBind = entries.size > 0;
  if (shouldBind === visibilityListenerBound) return;
  visibilityListenerBound = shouldBind;
  if (shouldBind) document.addEventListener('visibilitychange', onDocumentVisibility);
  else document.removeEventListener('visibilitychange', onDocumentVisibility);
};

const ensureRenderer = (create?: () => THREE.WebGLRenderer): THREE.WebGLRenderer => {
  if (sharedRenderer) return sharedRenderer;
  const r = create
    ? create()
    : new THREE.WebGLRenderer({
        alpha: true,
        antialias: true,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      });
  try {
    configureStudioRenderer(r);
    r.setPixelRatio(resolveDpr(2));
    sharedContextLostHandler = (e) => {
      e.preventDefault();
      contextLost = true;
      stopScheduler();
      for (const entry of entries) entry.opts.onContextLost?.();
    };
    sharedContextRestoredHandler = () => {
      contextLost = false;
      for (const entry of entries) entry.opts.onContextRestored?.();
      wakeViewportScheduler();
    };
    r.domElement.addEventListener('webglcontextlost', sharedContextLostHandler);
    r.domElement.addEventListener('webglcontextrestored', sharedContextRestoredHandler);
    releaseSharedSkyBake = registerSkyBakeOwner(r);
  } catch (error) {
    sharedContextLostHandler = sharedContextRestoredHandler = null;
    releaseSharedSkyBake?.();
    releaseSharedSkyBake = null;
    r.dispose();
    throw error;
  }
  rendererCreations += 1;
  defaultToneMapping = r.toneMapping;
  defaultToneMappingExposure = r.toneMappingExposure;
  return (sharedRenderer = r);
};

const setAria = (c: HTMLCanvasElement, label: string): void =>
  label ? c.setAttribute('aria-label', label) : c.removeAttribute('aria-label');

const mountCanvas = (host: HTMLElement, c: HTMLCanvasElement, prepend: boolean): void => {
  for (const prev of Array.from(host.querySelectorAll('canvas'))) if (prev !== c) prev.remove();
  if (c.parentNode !== host) prepend ? host.prepend(c) : host.append(c);
};

const activePool = () => {
  const ready = [...entries].filter((e) => e.canDrawNow());
  const interactive = ready.filter((e) => !e.opts.isBackdrop);
  return { ready, interactive };
};

const tick = (now: number): void => {
  rafId = 0;
  if (entries.size === 0 || isDocumentHidden()) return;
  const { ready, interactive } = activePool();
  const pool = interactive.length > 0 ? interactive : ready;
  if (pool.length === 0) return;
  for (let i = 0; i < pool.length; i += 1) {
    const c = pool[(rrCursor + i) % pool.length]!;
    if (now - c.lastTickMs < (c.opts.minIntervalMs ?? (c.opts.isBackdrop ? 1000 / 30 : 0)))
      continue;
    const prev = c.lastTickMs || now;
    c.lastTickMs = now;
    const delta = Math.min(Math.max(0, (now - prev) / 1000), 0.1);
    const frame = c.opts.onTick?.(delta) ?? delta;
    if (frame === false) continue;
    rrCursor = (rrCursor + i + 1) % pool.length;
    c.draw(frame);
    break;
  }
  wakeViewportScheduler();
};

/** Wakes the shared rAF loop when at least one visible, unpaused viewport can draw. */
export const wakeViewportScheduler = (): void => {
  if (rafId || entries.size === 0 || isDocumentHidden()) return;
  if (typeof requestAnimationFrame !== 'function') return;
  if (activePool().ready.length === 0) return;
  rafId = requestAnimationFrame(tick);
};

/** Lifecycle metrics for renderer creation, context ownership, and active rAF loops. */
export const getViewportLifecycleStats = (): ViewportLifecycleStats => ({
  rendererCreations,
  activeContexts: sharedRenderer ? 1 : 0,
  activeEntries: entries.size,
  drawableEntries: activePool().ready.length,
  rafActive: rafId !== 0,
  borrowCount,
  hasLeasedHost: leased !== null,
});

interface SavedRendererState {
  readonly pixelRatio: number;
  readonly size: THREE.Vector2;
  readonly viewport: THREE.Vector4;
  readonly scissor: THREE.Vector4;
  readonly scissorTest: boolean;
  readonly renderTarget: THREE.WebGLRenderTarget | null;
  readonly clearColor: THREE.Color;
  readonly clearAlpha: number;
  readonly toneMapping: THREE.ToneMapping;
  readonly toneMappingExposure: number;
  readonly shadowEnabled: boolean;
  readonly shadowAutoUpdate: boolean;
  readonly localClippingEnabled: boolean;
  readonly outputColorSpace: string;
}

const saveRendererState = (r: THREE.WebGLRenderer): SavedRendererState => ({
  pixelRatio: r.getPixelRatio(),
  size: r.getSize(new THREE.Vector2()),
  viewport: r.getViewport(new THREE.Vector4()),
  scissor: r.getScissor(new THREE.Vector4()),
  scissorTest: r.getScissorTest(),
  renderTarget: r.getRenderTarget(),
  clearColor: r.getClearColor(new THREE.Color()),
  clearAlpha: r.getClearAlpha(),
  toneMapping: r.toneMapping,
  toneMappingExposure: r.toneMappingExposure,
  shadowEnabled: r.shadowMap.enabled,
  shadowAutoUpdate: r.shadowMap.autoUpdate,
  localClippingEnabled: r.localClippingEnabled,
  outputColorSpace: r.outputColorSpace,
});

const restoreRendererState = (r: THREE.WebGLRenderer, s: SavedRendererState): void => {
  r.setRenderTarget(s.renderTarget);
  if (r.getPixelRatio() !== s.pixelRatio) r.setPixelRatio(s.pixelRatio);
  if (!r.getSize(new THREE.Vector2()).equals(s.size)) r.setSize(s.size.x, s.size.y, false);
  r.setViewport(s.viewport);
  r.setScissor(s.scissor);
  r.setScissorTest(s.scissorTest);
  r.setClearColor(s.clearColor, s.clearAlpha);
  r.toneMapping = s.toneMapping;
  r.toneMappingExposure = s.toneMappingExposure;
  r.shadowMap.enabled = s.shadowEnabled;
  r.shadowMap.autoUpdate = s.shadowAutoUpdate;
  r.localClippingEnabled = s.localClippingEnabled;
  r.outputColorSpace = s.outputColorSpace;
};

// Keep the renderer alive across asynchronous preparation without blocking interactive frames.
export const withViewportRenderer = async <T>(
  prepare: (renderer: THREE.WebGLRenderer) => Promise<T>,
  create?: () => THREE.WebGLRenderer,
): Promise<T> => {
  activeBorrows++;
  try {
    const r = ensureRenderer(create);
    if (unavailable(r)) throw new Error('WebGL context lost');
    return await prepare(r);
  } finally {
    activeBorrows--;
    disposeSharedRendererIfIdle();
  }
};

/**
 * Serializes a synchronous offscreen/thumbnail render on the single shared WebGLRenderer,
 * saving and restoring state and redrawing any visible leased host in the same task.
 */
export const runWithSharedRenderer = <T>(
  fn: (renderer: THREE.WebGLRenderer) => T,
  options?: { readonly createRenderer?: () => THREE.WebGLRenderer },
): Promise<T> => {
  const run = () =>
    withViewportRenderer(async (r) => {
      borrowCount++;
      const saved = saveRendererState(r);
      try {
        return fn(r);
      } finally {
        if (!unavailable(r)) {
          restoreRendererState(r, saved);
          leased?.redrawRestored(r);
        }
      }
    }, options?.createRenderer);
  const next = borrowChain.then(run, run);
  borrowChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
};

class ViewportHost {
  readonly renderer: THREE.WebGLRenderer;
  private fallback: HTMLCanvasElement | null = null;
  private fallbackCtx: CanvasRenderingContext2D | null = null;
  private snapshotFresh = false;
  private ariaLabel: string;
  private width = 1;
  private height = 1;
  private visible = true;
  private paused = false;
  private disposed = false;
  private localClipping = false;
  private dpr: number;
  private readonly reduced?: MediaQueryList;
  private renderedFrames = 0;
  private resizeObs: ResizeObserver | null = null;
  private visObs: IntersectionObserver | null = null;
  lastTickMs = 0;

  constructor(
    readonly host: HTMLElement,
    readonly opts: ViewportHostOptions,
  ) {
    this.renderer = ensureRenderer(opts.createRenderer);
    this.ariaLabel = opts.ariaLabel || '';
    this.visible = isInitiallyVisible(host);
    this.dpr = resolveDpr(opts.maxPixelRatio ?? (opts.isBackdrop ? 0.75 : 2));
    if (opts.isBackdrop) {
      this.reduced = matchMedia('(prefers-reduced-motion: reduce)');
      this.reduced.addEventListener('change', wakeViewportScheduler);
    }
    try {
      this.syncSize(host.clientWidth || 1, host.clientHeight || 1);
      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObs = new ResizeObserver(() => {
          this.syncSize(host.clientWidth || 1, host.clientHeight || 1);
          opts.onResize?.(this.width, this.height);
        });
        this.resizeObs.observe(host);
      }
      if (typeof IntersectionObserver !== 'undefined') {
        const ioOpts: IntersectionObserverInit = {};
        if (opts.visibilityRootMargin) ioOpts.rootMargin = opts.visibilityRootMargin;
        if (opts.visibilityThreshold !== undefined) ioOpts.threshold = opts.visibilityThreshold;
        this.visObs = new IntersectionObserver(
          (list) => this.handleVisibility(list.at(-1)?.isIntersecting ?? true),
          ioOpts,
        );
        this.visObs.observe(host);
      }
      entries.add(this);
      syncVisibilityListener();
      if (leased === null && this.visible && !this.contextLost) this.lease(this.renderer);
      wakeViewportScheduler();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private handleVisibility(next: boolean): void {
    if (next === this.visible) return;
    if (!next && leased === this) {
      const canShow = !this.disposed && this.host.isConnected && this.renderedFrames > 0;
      if (canShow && (!this.snapshotFresh || !this.fallback) && this.canDrawNow()) {
        this.renderFrame(this.renderer, 0);
        this.snapshot(this.renderer);
      }
      if (canShow && this.fallback) {
        this.fallback.style.animation = 'none';
        mountCanvas(this.host, this.fallback, Boolean(this.opts.prepend));
      } else if (this.renderer.domElement.parentNode === this.host) {
        this.renderer.domElement.remove();
      }
      leased = null;
    }
    this.visible = next;
    this.opts.onVisibilityChange?.(next);
    if (next) wakeViewportScheduler();
  }

  private styleCanvas(c: HTMLCanvasElement): void {
    Object.assign(c.style, { display: 'block', width: '100%', height: '100%' });
    setAria(c, this.ariaLabel);
    if (this.opts.ariaHidden) c.setAttribute('aria-hidden', 'true');
    else c.removeAttribute('aria-hidden');
  }

  private syncSize(w: number, h: number): void {
    this.width = Math.max(1, w);
    this.height = Math.max(1, h);
    if (!this.fallback) return;
    const pw = Math.max(1, Math.floor(this.width * this.dpr));
    const ph = Math.max(1, Math.floor(this.height * this.dpr));
    if (this.fallback.width !== pw) this.fallback.width = pw;
    if (this.fallback.height !== ph) this.fallback.height = ph;
  }

  private snapshot(r: THREE.WebGLRenderer): void {
    if (this.contextLost) return;
    if (!this.fallback) {
      this.fallback = document.createElement('canvas');
      this.styleCanvas(this.fallback);
      this.fallbackCtx = this.fallback.getContext('2d');
    }
    this.syncSize(this.width, this.height);
    const c = this.fallback;
    if (this.fallbackCtx && c.width > 0 && c.height > 0) {
      this.fallbackCtx.clearRect(0, 0, c.width, c.height);
      this.fallbackCtx.drawImage(r.domElement, 0, 0, c.width, c.height);
    }
    this.snapshotFresh = true;
  }

  private renderFrame(r: THREE.WebGLRenderer, delta: number): void {
    if (r.getPixelRatio() !== this.dpr) r.setPixelRatio(this.dpr);
    r.setSize(this.width, this.height, false);
    r.shadowMap.enabled = true;
    r.shadowMap.autoUpdate = true;
    r.localClippingEnabled = this.localClipping;
    r.setClearColor(0x000000, this.opts.clearAlpha ?? (this.opts.isBackdrop ? 1 : 0));
    r.toneMapping = defaultToneMapping;
    r.toneMappingExposure = defaultToneMappingExposure;
    try {
      this.opts.onFrame?.(delta, r);
      this.renderedFrames += 1;
    } finally {
      r.toneMapping = defaultToneMapping;
      r.toneMappingExposure = defaultToneMappingExposure;
    }
  }

  private lease(r: THREE.WebGLRenderer): void {
    if (leased === this && r.domElement.parentNode === this.host) return;
    if (leased && leased !== this) leased.handoff(r);
    leased = this;
    this.styleCanvas(r.domElement);
    r.domElement.style.animation = this.renderedFrames > 0 ? 'none' : '';
    mountCanvas(this.host, r.domElement, Boolean(this.opts.prepend));
  }

  private handoff(r: THREE.WebGLRenderer): void {
    if (!this.disposed && this.host.isConnected && this.visible && this.renderedFrames > 0) {
      if (!this.snapshotFresh || !this.fallback) {
        this.renderFrame(r, 0);
        this.snapshot(r);
      }
      if (!this.fallback) return;
      this.fallback.style.animation = 'none';
      mountCanvas(this.host, this.fallback, Boolean(this.opts.prepend));
    } else if (r.domElement.parentNode === this.host) {
      r.domElement.remove();
    }
  }

  get contextLost(): boolean {
    return unavailable(this.renderer);
  }

  canDrawNow = (): boolean =>
    !this.contextLost &&
    !this.disposed &&
    !this.paused &&
    !this.reduced?.matches &&
    this.visible &&
    this.host.isConnected &&
    (this.opts.canDraw?.() ?? true);

  draw(delta: number): void {
    if (this.disposed || this.contextLost) return;
    const r = this.renderer;
    this.lease(r);
    this.snapshotFresh = false;
    this.renderFrame(r, delta);
    const { ready, interactive } = activePool();
    if (
      this.opts.isBackdrop ? ready.length > 1 || interactive.length > 0 : interactive.length > 1
    ) {
      this.snapshot(r);
    }
  }

  redrawRestored(r: THREE.WebGLRenderer): void {
    if (leased !== this || !this.canDrawNow()) return;
    this.snapshotFresh = false;
    this.renderFrame(r, 0);
  }

  get canvas(): HTMLCanvasElement | null {
    return leased === this ? this.renderer.domElement : this.fallback;
  }
  get isVisible(): boolean {
    return this.visible;
  }
  getSize = () => ({ w: this.width, h: this.height });
  setAriaLabel = (label: string): void => {
    if (this.ariaLabel === label) return;
    this.ariaLabel = label;
    if (leased === this) setAria(this.renderer.domElement, label);
    if (this.fallback) setAria(this.fallback, label);
  };
  setWorldView = (world: boolean): void => {
    this.dpr = resolveDpr(this.opts.maxPixelRatio ?? (world ? 1.5 : 2));
    this.syncSize(this.width, this.height);
  };
  setLocalClipping = (v: boolean): void => void (this.localClipping = Boolean(v));
  setPaused = (v: boolean): void => {
    this.paused = Boolean(v);
    if (!this.paused) wakeViewportScheduler();
  };
  renderNow = (delta = 0): void => {
    if (this.disposed) return;
    this.lastTickMs = performance.now();
    this.draw(delta);
    wakeViewportScheduler();
  };
  dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    entries.delete(this);
    syncVisibilityListener();
    this.reduced?.removeEventListener('change', wakeViewportScheduler);
    this.resizeObs?.disconnect();
    this.visObs?.disconnect();
    if (leased === this) {
      leased = null;
      if (sharedRenderer?.domElement.parentNode === this.host) sharedRenderer.domElement.remove();
    }
    this.fallback?.remove();
    this.fallback = this.fallbackCtx = null;
    if (!entries.size) stopScheduler();
    disposeSharedRendererIfIdle();
  };
}

/** Shared Flyweight `THREE.WebGLRenderer` and single-active-context rAF scheduler. */
export const createViewportHost = (host: HTMLElement, options: ViewportHostOptions = {}) =>
  new ViewportHost(host, options);
