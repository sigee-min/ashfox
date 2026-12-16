import * as THREE from 'three';
import { configureStudioRenderer } from '../viewportEnvironment';

export interface ViewportHostOptions {
  readonly createRenderer?: () => THREE.WebGLRenderer;
  readonly prepend?: boolean;
  readonly ariaLabel?: string;
  readonly ariaHidden?: boolean;
  readonly isBackdrop?: boolean;
  readonly shadowEnabled?: boolean;
  readonly shadowAutoUpdate?: boolean;
  readonly clearAlpha?: number;
  readonly pixelRatio?: number;
  readonly maxPixelRatio?: number;
  readonly minIntervalMs?: number;
  readonly canDraw?: () => boolean;
  readonly onResize?: (w: number, h: number) => void;
  readonly onFrame?: (delta: number, renderer: THREE.WebGLRenderer) => void;
  readonly onContextLost?: () => void;
  readonly onContextRestored?: () => void;
}

let sharedRenderer: THREE.WebGLRenderer | null = null;
let defaultToneMapping: THREE.ToneMapping = THREE.NoToneMapping;
let defaultToneMappingExposure = 1;
let rafId = 0;
let rrCursor = 0;
let leased: ViewportHost | null = null;
const entries = new Set<ViewportHost>();

const resolveDpr = (maxDpr?: number): number =>
  Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, maxDpr || 2);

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
    r.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      for (const entry of entries) entry.opts.onContextLost?.();
    });
    r.domElement.addEventListener('webglcontextrestored', () => {
      for (const entry of entries) entry.opts.onContextRestored?.();
    });
  } catch (error) {
    r.dispose();
    throw error;
  }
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
  if (entries.size === 0) return;
  if (typeof document === 'undefined' || !document.hidden) {
    const { ready, interactive } = activePool();
    const pool = interactive.length > 0 ? interactive : ready;
    for (let i = 0; i < pool.length; i += 1) {
      const c = pool[(rrCursor + i) % pool.length]!;
      if (now - c.lastTickMs < (c.opts.minIntervalMs ?? 0)) continue;
      rrCursor = (rrCursor + i + 1) % pool.length;
      const prev = c.lastTickMs || now;
      c.lastTickMs = now;
      c.draw(Math.min(Math.max(0, (now - prev) / 1000), 0.1));
      break;
    }
  }
  rafId = requestAnimationFrame(tick);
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
    this.dpr = opts.pixelRatio ?? resolveDpr(opts.maxPixelRatio);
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
        this.visObs = new IntersectionObserver((list) => {
          this.visible = list.at(-1)?.isIntersecting ?? true;
        });
        this.visObs.observe(host);
      }
      entries.add(this);
      if (leased === null) this.lease(this.renderer);
      if (!rafId && typeof requestAnimationFrame === 'function')
        rafId = requestAnimationFrame(tick);
    } catch (error) {
      this.dispose();
      throw error;
    }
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

  private snapshot(r: THREE.WebGLRenderer): HTMLCanvasElement {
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
    return c;
  }

  private renderFrame(r: THREE.WebGLRenderer, delta: number): void {
    if (r.getPixelRatio() !== this.dpr) r.setPixelRatio(this.dpr);
    r.setSize(this.width, this.height, false);
    r.shadowMap.enabled = this.opts.shadowEnabled ?? true;
    r.shadowMap.autoUpdate = this.opts.shadowAutoUpdate ?? true;
    r.localClippingEnabled = this.localClipping;
    r.setClearColor(0x000000, this.opts.clearAlpha ?? 0);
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
    mountCanvas(this.host, r.domElement, Boolean(this.opts.prepend));
  }

  private handoff(r: THREE.WebGLRenderer): void {
    if (!this.disposed && this.host.isConnected && this.visible && this.renderedFrames > 0) {
      if (!this.snapshotFresh || !this.fallback) {
        this.renderFrame(r, 0);
        this.snapshot(r);
      }
      mountCanvas(this.host, this.fallback!, Boolean(this.opts.prepend));
    } else if (r.domElement.parentNode === this.host) {
      r.domElement.remove();
    }
  }

  canDrawNow = (): boolean =>
    !this.disposed &&
    !this.paused &&
    this.visible &&
    this.host.isConnected &&
    (this.opts.canDraw?.() ?? true);

  draw(delta: number): void {
    const r = ensureRenderer(this.opts.createRenderer);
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

  get canvas(): HTMLCanvasElement | null {
    return leased === this ? this.renderer.domElement : this.fallback;
  }
  getSize = () => ({ w: this.width, h: this.height });
  setAriaLabel = (label: string): void => {
    if (this.ariaLabel === label) return;
    this.ariaLabel = label;
    if (leased === this) setAria(this.renderer.domElement, label);
    if (this.fallback) setAria(this.fallback, label);
  };
  setPixelRatio = (dpr: number): void => {
    this.dpr = dpr;
    this.syncSize(this.width, this.height);
  };
  setLocalClipping = (v: boolean): void => void (this.localClipping = Boolean(v));
  setPaused = (v: boolean): void => void (this.paused = Boolean(v));
  renderNow = (delta = 0): void => {
    if (this.disposed) return;
    this.lastTickMs = performance.now();
    this.draw(delta);
  };
  dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    entries.delete(this);
    this.resizeObs?.disconnect();
    this.visObs?.disconnect();
    if (leased === this) {
      leased = null;
      if (sharedRenderer?.domElement.parentNode === this.host) sharedRenderer.domElement.remove();
    }
    this.fallback?.remove();
    this.fallback = this.fallbackCtx = null;
    if (entries.size === 0 && rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };
}

/** Returns current count of live WebGLRenderer contexts managed by ViewportHost (0 or 1). */
export const getActiveWebGlContextCount = (): number => (sharedRenderer ? 1 : 0);

/** Shared Flyweight `THREE.WebGLRenderer` and single-active-context rAF scheduler. */
export const createViewportHost = (host: HTMLElement, options: ViewportHostOptions = {}) =>
  new ViewportHost(host, options);
