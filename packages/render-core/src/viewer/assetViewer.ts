import type { StructureProduct } from '@ashfox/engine-core';
import { computeSectionBounds } from './sectionBounds';
import * as THREE from 'three';
import {
  computePlayableWorldBounds,
  computeRenderedSceneBounds,
} from '../../../../packages/library/sdk/three/adapters/v185';
import {
  type StudioEnvironment,
  type StudioOptions,
  createStudioEnvironment as defaultCreateStudioEnvironment,
  fitDirectionalShadowBounds,
} from '../viewportEnvironment';
import {
  type FrameBoundsOptions,
  type OrbitControllerOptions,
  type ReducedMotionLike,
  createOrbitController,
} from './orbit';
import {
  type ExternalTimelineSpec,
  type PlaybackState,
  createPlaybackController,
} from './playback';
import {
  type ViewportHostOptions,
  createViewportHost,
  wakeViewportScheduler,
} from './viewportHost';

interface MediaQueryLike extends ReducedMotionLike {
  readonly addEventListener?: (type: 'change', fn: () => void) => void;
  readonly removeEventListener?: (type: 'change', fn: () => void) => void;
}

type AssetViewerOptions = Partial<
  Omit<ViewportHostOptions, 'canDraw' | 'onTick' | 'onFrame' | 'onContextLost'>
> &
  Partial<Omit<OrbitControllerOptions, 'host' | 'eventTarget' | 'reducedMotionQuery'>> & {
    readonly createStudioEnvironment?: typeof defaultCreateStudioEnvironment;
    readonly reducedMotionQuery?: MediaQueryLike;
    readonly onBeforeRender?: (animDelta: number, camera: THREE.PerspectiveCamera) => void;
    readonly renderScene?: (
      scene: THREE.Scene,
      camera: THREE.PerspectiveCamera,
      r: THREE.WebGLRenderer,
    ) => void;
    readonly onAfterRender?: (info: {
      readonly wasPlaying: boolean;
      readonly playback: PlaybackState;
    }) => void;
  };

type StructureMeta = StructureProduct['playableMeta'];

/** A standalone structure ships its playable metadata alongside its GLB. */
export const loadStructureMeta = async (
  src: string,
  signal: AbortSignal,
): Promise<StructureMeta> => {
  const url = new URL(src, document.baseURI);
  url.pathname = url.pathname.replace(/\.glb$/u, '.structure.json');
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Structure metadata unavailable (${response.status})`);
  return response.json();
};

/** Navigation identifies slabs by elevation in the same block coordinates as the mesh. */
const structureStoreys = (meta?: StructureMeta) => {
  if (!meta) return [];
  const storeys = meta.navigation.floorLevels.flatMap((id) => {
    const rooms = meta.zones.filter(({ from }) => from[1] === id);
    if (!rooms.length) return [];
    // Keep a slab and two clear blocks above it, stopping below the lowest ceiling.
    const cutY = Math.min(id + 3, ...rooms.map(({ to }) => to[1] - 1));
    return cutY > id ? [{ id, cutY }] : [];
  });
  const ground = storeys.filter(({ id }) => id < 0).length;
  return storeys.map((storey, index) => ({
    ...storey,
    label: index < ground ? `B${ground - index}` : String(index - ground + 1),
  }));
};

export interface CommitAssetSpec {
  readonly structure?: StructureMeta;
  readonly root: THREE.Object3D;
  readonly scene?: THREE.Scene;
  readonly addToScene?: boolean;
  readonly framed?: boolean;
  readonly domain?: string;
  readonly bounds?: THREE.Box3;
  readonly look?: StudioOptions['look'];
  readonly animations?: readonly THREE.AnimationClip[];
  readonly animationRoot?: THREE.Object3D;
  readonly previewClip?: string | null;
  readonly externalTimeline?: ExternalTimelineSpec;
  readonly frameOptions?: FrameBoundsOptions;
  readonly dispose?: () => void;
}

/** Computes canonical rendered or playable world bounds with a unit fallback for empty scenes. */
export const computeAssetBounds = (root: THREE.Object3D, domain = 'model'): THREE.Box3 => {
  root.updateMatrixWorld(true);
  const b =
    domain === 'world' ? computePlayableWorldBounds(root) : computeRenderedSceneBounds(root);
  return b.isEmpty()
    ? new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5))
    : b;
};

const SCENE_META_KEYS = ['__ashfoxAerial', '__ashfoxStage', '__ashfoxAtmosphereProfile'] as const;

interface SceneSnapshot {
  readonly env: THREE.Texture | null;
  readonly envIntensity: number;
  readonly bg: THREE.Scene['background'];
  readonly fog: THREE.Scene['fog'];
  readonly meta: readonly (readonly [string, boolean, unknown])[];
}

interface RendererSnapshot {
  readonly exposure: number;
  readonly clearColor: THREE.Color;
  readonly clearAlpha: number;
}

const snapshotScene = (scene: THREE.Scene): SceneSnapshot => {
  const ud = scene.userData as Record<string, unknown>;
  return {
    env: scene.environment,
    envIntensity: scene.environmentIntensity,
    bg: scene.background,
    fog: scene.fog,
    meta: SCENE_META_KEYS.map((k) => [k, Object.prototype.hasOwnProperty.call(ud, k), ud[k]]),
  };
};

const restoreScene = (scene: THREE.Scene, snap: SceneSnapshot): void => {
  scene.environment = snap.env;
  scene.environmentIntensity = snap.envIntensity;
  scene.background = snap.bg;
  scene.fog = snap.fog;
  const ud = scene.userData as Record<string, unknown>;
  for (const [k, had, val] of snap.meta) {
    if (had) ud[k] = val;
    else delete ud[k];
  }
};

const snapshotRenderer = (renderer: THREE.WebGLRenderer): RendererSnapshot => ({
  exposure: renderer.toneMappingExposure,
  clearColor: renderer.getClearColor(new THREE.Color()),
  clearAlpha: renderer.getClearAlpha(),
});

const restoreRenderer = (renderer: THREE.WebGLRenderer, snap: RendererSnapshot): void => {
  renderer.toneMappingExposure = snap.exposure;
  renderer.setClearColor(snap.clearColor, snap.clearAlpha);
};

/** Single live render-core asset viewer owning viewport, orbit camera, playback clock, resize, and teardown. */
export class AssetViewer {
  readonly viewport: ReturnType<typeof createViewportHost>;
  readonly orbit: ReturnType<typeof createOrbitController>;
  readonly playback: ReturnType<typeof createPlaybackController>;
  private readonly rq: MediaQueryLike;
  scene = new THREE.Scene();
  disposed = false;
  private storeys: ReturnType<typeof structureStoreys> = [];
  private storeyId: number | null = null;
  private readonly cut = new THREE.Plane(new THREE.Vector3(0, -1, 0));
  private readonly clipped = new Map<
    THREE.Material,
    Pick<THREE.Material, 'clippingPlanes' | 'clipShadows'>
  >();
  private activeRoot: THREE.Object3D | null = null;
  private environment: StudioEnvironment | null = null;
  private sceneBaseline: SceneSnapshot | null = null;
  private rendererBaseline: RendererSnapshot | null = null;
  private disposeContent: () => void = () => {};
  private ready = false;
  private contextLost = false;
  private loadToken = 0;
  private abortCtrl: AbortController | null = null;
  private renderedFrames = 0;
  private worldView = false;
  private readonly lastView = new THREE.Matrix4();
  private idleTime = 0;
  private deferredTime = 0;

  constructor(
    readonly host: HTMLElement,
    private readonly opts: AssetViewerOptions = {},
  ) {
    this.rq =
      opts.reducedMotionQuery ??
      (typeof matchMedia === 'function'
        ? matchMedia('(prefers-reduced-motion: reduce)')
        : { matches: false });
    this.playback = createPlaybackController(this.rq);
    this.viewport = createViewportHost(host, {
      ...opts,
      canDraw: () => !this.contextLost && this.ready,
      onResize: (w, h) => {
        const next = this.orbit.resize(w, h);
        opts.onResize?.(next.w, next.h);
        this.renderIfLive();
      },
      onTick: (delta) => this.tick(delta),
      onFrame: (delta, r) => this.renderFrame(delta, r),
      onContextLost: () => {
        this.contextLost = true;
        opts.onStateChange?.();
      },
      onContextRestored: () => {
        this.contextLost = false;
        this.environment?.rebake();
        opts.onContextRestored?.();
        opts.onStateChange?.();
        wakeViewportScheduler();
      },
    });
    try {
      this.orbit = createOrbitController({ ...opts, host, reducedMotionQuery: this.rq });
    } catch (error) {
      this.viewport.dispose();
      throw error;
    }
    this.rq.addEventListener?.('change', this.onReducedChange);
  }

  private readonly onReducedChange = (): void => {
    this.orbit.syncAutoRotate();
    this.playback.syncReducedMotion();
    this.opts.onStateChange?.();
    wakeViewportScheduler();
  };

  private tick(delta: number): number | false {
    if (!this.worldView || delta === 0) return delta;
    this.orbit.update(delta);
    const camera = this.orbit.camera;
    camera.updateMatrix();
    this.idleTime = camera.matrix.equals(this.lastView) ? this.idleTime + Math.min(delta, 0.05) : 0;
    this.lastView.copy(camera.matrix);
    // After the post transition, animate the full graph at 20 Hz (every third
    // 60 Hz refresh). Allow 1 ms of rAF jitter so a short tick costs no frame.
    this.deferredTime += delta;
    if (this.idleTime > 0.3 && this.deferredTime + 0.001 < 1 / 20) return false;
    const elapsed = this.deferredTime;
    this.deferredTime = 0;
    return elapsed;
  }

  private renderFrame(delta: number, r: THREE.WebGLRenderer): void {
    const cam = this.orbit.camera;
    const dt = this.worldView ? delta : Math.min(delta, 0.05);
    const wasPlaying = this.playback.getState().playing;
    this.playback.update(dt);
    if (!this.worldView || delta === 0) this.orbit.update(delta);
    this.opts.onBeforeRender?.(dt, cam);
    if (this.opts.renderScene) this.opts.renderScene(this.scene, cam, r);
    else if (this.environment) this.environment.render(cam, dt);
    else r.render(this.scene, cam);
    this.renderedFrames += 1;
    this.opts.onAfterRender?.({ wasPlaying, playback: this.playback.getState() });
  }

  get renderer() {
    return this.viewport.renderer;
  }
  get camera() {
    return this.orbit.camera;
  }
  renderIfLive = (): void => {
    if (!this.disposed && !this.contextLost && this.ready) this.viewport.renderNow(0);
  };
  isCurrentLoad = (token: number): boolean => !this.disposed && this.loadToken === token;
  renderNow = (delta = 0): void => {
    if (this.worldView && delta > 0) this.orbit.update(delta);
    this.viewport.renderNow(delta);
  };
  getPose = () => this.orbit.getPose();

  beginLoad() {
    const token = ++this.loadToken;
    this.abortCtrl?.abort();
    this.abortCtrl = new AbortController();
    return { token, signal: this.abortCtrl.signal, isCurrent: () => this.isCurrentLoad(token) };
  }

  clearContent(nextScene?: THREE.Scene, nextDispose?: () => void): void {
    this.storeys = [];
    this.storeyId = null;
    this.clearCut();
    this.playback.dispose();
    this.environment?.dispose();
    this.environment = null;
    if (this.sceneBaseline) {
      restoreScene(this.scene, this.sceneBaseline);
      this.sceneBaseline = null;
    }
    if (this.rendererBaseline) {
      restoreRenderer(this.viewport.renderer, this.rendererBaseline);
      this.rendererBaseline = null;
    }
    if (this.activeRoot) this.scene.remove(this.activeRoot);
    this.activeRoot = null;
    const prev = this.disposeContent;
    this.disposeContent = nextDispose ?? (() => {});
    prev();
    if (nextScene) this.scene = nextScene;
    this.ready = false;
    this.renderedFrames = 0;
  }

  commitContent(spec: CommitAssetSpec): THREE.Box3 {
    const domain = spec.domain ?? 'model';
    const scene = spec.scene ?? this.scene;
    const bounds = spec.bounds ?? computeAssetBounds(spec.root, domain);
    const renderer = this.viewport.renderer;
    let nextEnv: StudioEnvironment | null = null;
    let nextBaseline: SceneSnapshot | null = null;
    let nextRendererBaseline: RendererSnapshot | null = null;
    let nextActive: SceneSnapshot | null = null;
    let nextRendererActive: RendererSnapshot | null = null;
    if (spec.look) {
      const sameScene = scene === this.scene;
      nextBaseline = sameScene && this.sceneBaseline ? this.sceneBaseline : snapshotScene(scene);
      nextRendererBaseline = this.rendererBaseline ?? snapshotRenderer(renderer);
      const prevActive = sameScene && this.environment ? snapshotScene(scene) : null;
      const prevRendererActive = this.environment ? snapshotRenderer(renderer) : null;
      if (prevActive) restoreScene(scene, nextBaseline);
      if (prevRendererActive) restoreRenderer(renderer, nextRendererBaseline);
      const makeStudio = this.opts.createStudioEnvironment ?? defaultCreateStudioEnvironment;
      try {
        nextEnv = makeStudio(renderer, scene, this.orbit.camera, {
          look: spec.look,
          backdrop: 'sky',
          quality: 'balanced',
        });
        nextEnv.prepare(spec.root);
        nextActive = snapshotScene(scene);
        nextRendererActive = snapshotRenderer(renderer);
      } catch (error) {
        nextEnv?.dispose();
        restoreScene(scene, prevActive ?? nextBaseline);
        restoreRenderer(renderer, prevRendererActive ?? nextRendererBaseline);
        spec.dispose?.();
        throw error;
      }
    }
    this.clearContent(scene, spec.dispose);
    this.worldView = domain === 'world';
    this.idleTime = this.deferredTime = 0;
    this.environment = nextEnv;
    this.sceneBaseline = nextBaseline;
    this.rendererBaseline = nextRendererBaseline;
    if (nextActive) {
      restoreScene(scene, nextActive);
      fitDirectionalShadowBounds(scene, bounds);
    }
    if (nextRendererActive) restoreRenderer(renderer, nextRendererActive);
    if (spec.addToScene !== false) scene.add((this.activeRoot = spec.root));
    this.storeys = structureStoreys(spec.structure);
    if (!spec.framed) {
      this.orbit.frameBounds(bounds, { domain, ...spec.frameOptions });
      this.orbit.resize();
    }
    if (spec.externalTimeline) this.playback.attachExternal(spec.externalTimeline);
    else this.playback.attach(spec.animationRoot ?? spec.root, spec.animations, spec.previewClip);
    this.ready = true;
    this.orbit.attachInput();
    this.viewport.setPaused(false);
    this.viewport.renderNow(0);
    return bounds;
  }

  private clearCut(): void {
    for (const [material, previous] of this.clipped) Object.assign(material, previous);
    this.clipped.clear();
    this.viewport.setLocalClipping(false);
  }

  /** Select a published floor level, or restore the exterior camera with null. */
  setStorey = (id: number | null): void => {
    const root = this.activeRoot;
    if (!root || id === this.storeyId) return;
    const storey = this.storeys.find((floor) => floor.id === id);
    if (id !== null && !storey) throw new RangeError('Unknown storey');
    const bounds = storey ? computeSectionBounds(root, storey.id, storey.cutY) : null;
    if (bounds?.isEmpty()) throw new RangeError('Empty storey');
    if (storey) this.cut.constant = storey.cutY - 0.05;
    if (!storey) this.clearCut();
    else if (this.storeyId === null) {
      root.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
          if (this.clipped.has(mat)) continue;
          const { clippingPlanes, clipShadows } = mat;
          this.clipped.set(mat, { clippingPlanes, clipShadows });
          mat.clippingPlanes = [...(clippingPlanes ?? []), this.cut];
          mat.clipShadows = true;
        }
      });
      this.viewport.setLocalClipping(true);
    }
    this.storeyId = id;
    this.orbit.frameSection(bounds);
    this.renderIfLive();
    this.opts.onStateChange?.();
  };

  private mutate<T>(fn: () => T): T {
    const res = fn();
    this.renderIfLive();
    return res;
  }
  setCameraPreset = (preset: string, instant = false): string =>
    this.mutate(() => this.orbit.setPreset(preset, instant));
  setClip = (name: string | null, start = true, instant = false): string | null =>
    this.mutate(() => this.playback.select(name, start, instant));
  setPlaying = (playing: boolean): void => this.mutate(() => this.playback.setPlaying(playing));
  seek = (norm01: number): void => this.mutate(() => this.playback.seek(norm01));
  seekTime = (seconds: number): void => this.mutate(() => this.playback.seekTime(seconds));

  getState = () => ({
    storeys: this.storeys,
    storeyId: this.storeyId,
    ready: this.ready,
    visible: this.viewport.isVisible,
    contextLost: this.contextLost,
    renderedFrames: this.renderedFrames,
    ...this.playback.getState(),
    ...this.orbit.getState(),
  });

  stop(): void {
    if (this.disposed) return;
    this.loadToken += 1;
    this.abortCtrl?.abort();
    this.orbit.detachInput();
    this.playback.setPlaying(false);
    this.viewport.setPaused(true);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.loadToken += 1;
    this.abortCtrl?.abort();
    this.rq.removeEventListener?.('change', this.onReducedChange);
    this.clearContent();
    this.viewport.dispose();
    this.orbit.dispose();
  }
}

export const createAssetViewer = (host: HTMLElement, options: AssetViewerOptions = {}) =>
  new AssetViewer(host, options);
