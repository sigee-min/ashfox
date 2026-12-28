import { RENDER_QUALITY, type StudioOptions } from '../observation/contract';
import { createLodController } from '../lodController';
import { loadGlbFromCache } from '../glbCache';
import { disposeGlbTree } from '../glbLoad';
import type { StructureProduct } from '@ashfox/engine-core';
import { computeSectionBounds } from './sectionBounds';
import * as THREE from 'three';
import {
  type AshfoxRegionalWorldHandle,
  type WorldMetaView,
  computeWorldFrustumPlanes,
  applyWorldInitialLod0,
  createAshfoxAssetFetch,
  createAshfoxRuntime,
  computePlayableWorldBounds,
  computeRenderedSceneBounds,
} from '../../../../packages/library/sdk/three/adapters/v185';
import {
  type StudioEnvironment,
  createStudioEnvironment as defaultCreateStudioEnvironment,
  fitDirectionalShadowBounds,
  glbLook,
  prepareStudioLighting,
  configureStudioRenderer,
  createGroundContactShadow,
} from '../viewportEnvironment';
import {
  type FrameBoundsOptions,
  type OrbitControllerOptions,
  type ReducedMotionLike,
  createOrbitController,
  fitBoxDistance,
} from './orbit';
import {
  type ExternalTimelineSpec,
  type PlaybackState,
  createPlaybackController,
  poseAssetForThumbnail,
} from './playback';
import {
  type ViewportHostOptions,
  createViewportHost,
  runWithSharedRenderer,
  withViewportRenderer,
} from './viewportHost';

interface MediaQueryLike extends ReducedMotionLike {
  readonly addEventListener?: (type: 'change', fn: () => void) => void;
  readonly removeEventListener?: (type: 'change', fn: () => void) => void;
}

type AssetViewerOptions = Partial<
  Omit<ViewportHostOptions, 'canDraw' | 'onTick' | 'onFrame' | 'onContextLost'>
> &
  Partial<Omit<OrbitControllerOptions, 'host' | 'reducedMotionQuery' | 'onWake'>> & {
    readonly createStudioEnvironment?: typeof defaultCreateStudioEnvironment;
    readonly reducedMotionQuery?: MediaQueryLike;
    readonly onAfterRender?: (info: {
      readonly lodChanged: boolean;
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
  readonly world?: AshfoxRegionalWorldHandle;
  readonly groundBounds?: THREE.Box3;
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
  private loadToken = 0;
  private abortCtrl: AbortController | null = null;
  private renderedFrames = 0;
  private world?: AshfoxRegionalWorldHandle;
  private ground?: ReturnType<typeof createGroundContactShadow>;
  private groundBounds?: THREE.Box3;
  private background?: THREE.Color;
  private readonly lod = createLodController();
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
      canDraw: () => this.ready,
      onResize: (w, h) => {
        const next = this.orbit.resize(w, h);
        opts.onResize?.(next.w, next.h);
      },
      onTick: (delta) => this.tick(delta),
      onFrame: (delta, r) => this.renderFrame(delta, r),
      onContextLost: () => {
        opts.onStateChange?.();
      },
      onContextRestored: () => {
        this.environment?.rebake();
        this.world?.atmosphere?.rebake();
        opts.onContextRestored?.();
        opts.onStateChange?.();
      },
    });
    try {
      this.orbit = createOrbitController({
        ...opts,
        host,
        reducedMotionQuery: this.rq,
        onWake: this.renderIfLive,
      });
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
    this.renderIfLive();
  };

  private tick(delta: number): number | false {
    if (!this.world || delta === 0) return delta;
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
    const dt = this.world ? delta : Math.min(delta, 0.05);
    const wasPlaying = this.playback.getState().playing;
    this.playback.update(dt);
    const moving = (!this.world || delta === 0) && this.orbit.update(delta);
    this.world?.update(dt, cam);
    const lodChanged = this.lod.update(cam, { renderer: r });
    if (this.world) renderWorld(this.world, cam);
    else if (this.environment) this.environment.render(cam, dt);
    else r.render(this.scene, cam);
    this.renderedFrames += 1;
    const playback = this.playback.getState();
    if (this.world || moving || playback.playing) this.viewport.requestFrame();
    this.opts.onAfterRender?.({ lodChanged, wasPlaying, playback });
  }

  get renderer() {
    return this.viewport.renderer;
  }
  get camera() {
    return this.orbit.camera;
  }
  renderIfLive = (): void => {
    if (this.ready) this.viewport.requestFrame();
  };
  isCurrentLoad = (token: number): boolean => !this.disposed && this.loadToken === token;
  renderNow = (delta = 0): void => {
    if (this.world && delta > 0) this.orbit.update(delta);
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
    this.world = undefined;
    this.lod.reset();
    this.groundBounds = undefined;
    this.clearGround();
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
    this.world = spec.world;
    this.viewport.setWorldView(Boolean(this.world));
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
    this.groundBounds = spec.groundBounds;
    this.setBackdrop(this.background);
    if (!spec.framed) {
      this.orbit.frameBounds(bounds, { domain, ...spec.frameOptions });
      this.orbit.resize();
    }
    this.lod.attachModel(spec.root, bounds, this.camera, { renderer });
    if (spec.externalTimeline) this.playback.attachExternal(spec.externalTimeline);
    else this.playback.attach(spec.animationRoot ?? spec.root, spec.animations, spec.previewClip);
    this.ready = true;
    this.orbit.attachInput();
    this.viewport.setPaused(false);
    return bounds;
  }

  private clearGround(): void {
    this.ground?.object.removeFromParent();
    this.ground?.dispose();
    this.ground = undefined;
  }

  setBackdrop(color?: THREE.Color): void {
    if (this.ground && this.background === color) return;
    this.background = color;
    this.renderIfLive();
    this.environment?.setBackdrop(color ? 'neutral' : 'sky', color);
    if (this.world) {
      const sky = this.scene.getObjectByName('ashfoxWorldSky');
      if (sky) sky.visible = !color;
      this.scene.background = color ?? null;
    }
    if (!this.groundBounds) return;
    this.clearGround();
    this.ground = createGroundContactShadow(this.groundBounds, { studioStage: !color });
    this.scene.add(this.ground.object);
  }

  setLod = (mode: string): void => {
    this.lod.setLod(mode);
    this.renderIfLive();
  };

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
    contextLost: this.viewport.contextLost,
    renderedFrames: this.renderedFrames,
    ...this.lod.getState(),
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

interface WorldSession {
  readonly controller: AbortController;
  readonly fetchFn: typeof fetch;
  refs: number;
  ready: boolean;
}

// Retain only completed loads across same-page re-entry. A navigation releases all files.
const sessions = new Map<string, WorldSession>();
let activeLeases = 0;
let totalCreated = 0;
let totalReused = 0;
let manifestFetches = 0;

export const getWorldAcquisitionStats = () => ({
  activeLeases,
  warmSessions: sessions.size,
  totalCreated,
  totalReused,
  manifestFetches,
});

export const disposeWorldSessions = (): void => {
  for (const session of sessions.values()) session.controller.abort();
  sessions.clear();
};

const openSession = (): WorldSession => {
  const controller = new AbortController();
  return {
    controller,
    fetchFn: createAshfoxAssetFetch(controller.signal, (input, init) => {
      if (String(input).split('?')[0]!.endsWith('/current.json')) manifestFetches++;
      return fetch(input, init);
    }),
    refs: 0,
    ready: false,
  };
};

export const acquireWorldSession = (src: string) => {
  const session = sessions.get(src) ?? openSession();
  if (sessions.delete(src)) totalReused++;
  else totalCreated++;
  sessions.set(src, session);
  session.refs++;
  activeLeases++;
  let released = false;
  return {
    fetchFn: session.fetchFn,
    loaded: () => {
      session.ready = true;
    },
    release: () => {
      if (released) return;
      released = true;
      session.refs--;
      activeLeases--;
      for (const [url, idle] of sessions) {
        if (idle.refs || (idle.ready && sessions.size <= 2)) continue;
        sessions.delete(url);
        idle.controller.abort();
      }
    },
  };
};

/** Open the standard regional product against the same renderer that will present it. */
const loadWorldRuntime = async ({
  scene,
  renderer,
  camera,
  src,
  signal,
}: {
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  src: string;
  signal?: AbortSignal;
}) => {
  signal?.throwIfAborted();
  const lease = acquireWorldSession(src);
  signal?.addEventListener('abort', lease.release, { once: true });
  let runtime: ReturnType<typeof createAshfoxRuntime> | undefined;
  const dispose = () => {
    signal?.removeEventListener('abort', lease.release);
    runtime?.dispose();
    lease.release();
  };
  try {
    runtime = createAshfoxRuntime({ scene, renderer, camera, fetchFn: lease.fetchFn });
    const world = await runtime.loadWorld(src, { signal });
    world.setCamera(world.world.start.camera);
    lease.loaded();
    return { world, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
};

const renderWorld = (world: AshfoxRegionalWorldHandle, camera: THREE.Camera): void => {
  if (!world.render(camera)) throw new Error('World frame unavailable');
};

export interface PreviewLooks {
  readonly model: StudioOptions['look'];
  readonly vfx: StudioOptions['look'];
}

const previewLook = (gltf: Parameters<typeof glbLook>[0], domain: string, looks: PreviewLooks) =>
  glbLook(gltf) ?? (domain === 'vfx' ? looks.vfx : looks.model);

/** Prepare a standalone published asset. The caller owns the result until commitContent. */
export const loadPreview = async (
  viewer: AssetViewer,
  src: string,
  domain: string,
  looks: PreviewLooks,
  signal: AbortSignal,
  frameOptions: FrameBoundsOptions,
  onProgress?: (ratio: number) => void,
): Promise<CommitAssetSpec> => {
  const scene = viewer.scene;
  const camera = viewer.camera;
  if (src.split('?')[0]!.endsWith('/current.json')) {
    onProgress?.(0.08);
    const { world, dispose } = await loadWorldRuntime({
      scene,
      renderer: viewer.renderer,
      camera,
      src,
      signal,
    });
    try {
      signal.throwIfAborted();
      const root = world.root;
      const bounds = computeAssetBounds(root, 'world');
      viewer.orbit.frameBounds(bounds, { ...frameOptions, domain: 'world', worldRoot: root });
      viewer.orbit.resize();
      onProgress?.(0.35);
      await streamView(world, camera);
      signal.throwIfAborted();
      onProgress?.(1);
      return { root, world, domain, bounds, dispose, framed: true, addToScene: false };
    } catch (error) {
      dispose();
      throw error;
    }
  }
  const gltf = await loadGlbFromCache(src, { signal, onProgress });
  const root = gltf.scene;
  const preparation = new AbortController();
  let release: (() => void) | undefined;
  const dispose = () => {
    preparation.abort();
    release?.();
    disposeGlbTree(root);
  };
  try {
    const look = previewLook(gltf, domain, looks);
    const [structure] = await Promise.all([
      domain === 'structure' ? loadStructureMeta(src, signal) : undefined,
      prepareStudioLighting(
        viewer.renderer,
        scene,
        camera,
        root,
        look,
        'balanced',
        AbortSignal.any([signal, preparation.signal]),
        runWithSharedRenderer,
      ).then((done) => {
        release = done;
      }),
    ]);
    signal.throwIfAborted();
    const bounds = computeAssetBounds(root, domain);
    return {
      root,
      domain,
      structure,
      dispose,
      frameOptions,
      animations: gltf.animations,
      bounds,
      look,
      groundBounds: domain === 'vfx' ? undefined : bounds,
    };
  } catch (error) {
    dispose();
    throw error;
  }
};

interface ThumbnailSpec {
  readonly src: string;
  readonly domain: string;
  readonly peakTimeSec?: number;
}

/** Capture the prepared pose synchronously before the visible viewport reclaims its canvas. */
const capturePreview = (
  ctx: CanvasRenderingContext2D,
  draw: (renderer: THREE.WebGLRenderer) => void,
) =>
  runWithSharedRenderer((renderer) => {
    const { width, height } = ctx.canvas;
    configureStudioRenderer(renderer);
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    renderer.setRenderTarget(null);
    renderer.setViewport(0, 0, width, height);
    renderer.setScissorTest(false);
    draw(renderer);
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(renderer.domElement, 0, 0);
  });

/** One output canvas, one borrowed renderer, and the same products and camera fit as live previews. */
export const renderThumbnail = async (
  ctx: CanvasRenderingContext2D,
  spec: ThumbnailSpec,
  looks: PreviewLooks,
): Promise<void> => {
  const { src, domain } = spec;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, ctx.canvas.width / ctx.canvas.height, 0.05, 500);
  if (domain === 'world') {
    return withViewportRenderer(async (renderer) => {
      const { world, dispose } = await loadWorldRuntime({ scene, renderer, camera, src });
      try {
        frameStart(world, camera);
        await streamView(world, camera);
        await capturePreview(ctx, () => {
          world.updateStill(camera, 1.2);
          renderWorld(world, camera);
        });
      } finally {
        dispose();
      }
    });
  }
  const gltf = await loadGlbFromCache(src);
  const root = gltf.scene;
  let pose: ReturnType<typeof poseAssetForThumbnail> | undefined;
  try {
    scene.add(root);
    applyWorldInitialLod0(root);
    pose = poseAssetForThumbnail(root, gltf.animations, domain, spec.peakTimeSec);
    const bounds = computeAssetBounds(root, domain);
    const target = bounds.getCenter(new THREE.Vector3());
    const arm = new THREE.Vector3().setFromSphericalCoords(
      1,
      Math.PI / 2 - (domain === 'structure' ? 0.42 : 0.34),
      Math.PI + (domain === 'vfx' ? 0.58 : 0.65),
    );
    const distance = fitBoxDistance(camera, bounds, target, arm);
    camera.position.copy(target).addScaledVector(arm, distance);
    camera.far = Math.max(200, distance * 8);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    const look = previewLook(gltf, domain, looks);
    await withViewportRenderer(async (renderer) => {
      const release = await prepareStudioLighting(
        renderer,
        scene,
        camera,
        root,
        look,
        RENDER_QUALITY,
        new AbortController().signal,
        runWithSharedRenderer,
      );
      try {
        await capturePreview(ctx, (renderer) => {
          const studio = defaultCreateStudioEnvironment(renderer, scene, camera, {
            quality: RENDER_QUALITY,
            backdrop: 'neutral',
            look,
          });
          try {
            studio.prepare(root);
            fitDirectionalShadowBounds(scene, bounds);
            studio.setBackdrop('neutral', new THREE.Color(0x151a21));
            studio.render(camera);
          } finally {
            studio.dispose();
          }
        });
      } finally {
        release();
      }
    });
  } finally {
    pose?.dispose();
    disposeGlbTree(root);
  }
};

const frameStart = (world: AshfoxRegionalWorldHandle, camera: THREE.PerspectiveCamera) => {
  const spawn = (world.root.userData.worldMeta as WorldMetaView).cameraSpawn!;
  const { near, far, size } = computeWorldFrustumPlanes(world.root);
  Object.assign(camera, { near, far, fov: spawn.fovDeg });
  camera.position.fromArray(spawn.position);
  const target = new THREE.Vector3().fromArray(spawn.target);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return { target, size };
};

const streamView = async (world: AshfoxRegionalWorldHandle, camera: THREE.Camera) => {
  const { failed, lastError } = await world.streamAround(camera);
  if (failed) throw new Error(`World ${world.id} did not load: ${lastError}`);
};

interface BackdropOptions extends Pick<
  ViewportHostOptions,
  'visibilityRootMargin' | 'visibilityThreshold'
> {
  readonly onReady?: (ready: boolean) => void;
  readonly onError?: (error: unknown) => void;
  readonly place?: (
    camera: THREE.PerspectiveCamera,
    target: THREE.Vector3,
    size: number,
    delta: number,
  ) => void;
}

/** A visible, non-interactive view. Scroll-out cancels even an unfinished load. */
export const mountWorldBackdrop = async (
  host: HTMLElement,
  src: string,
  opts: BackdropOptions = {},
) => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  let current: AbortController | undefined;
  let active: Awaited<ReturnType<typeof loadWorldRuntime>> | undefined;
  let framing: ReturnType<typeof frameStart>;
  let disposed = false;
  const release = () => {
    current?.abort();
    current = undefined;
    active?.dispose();
    active = undefined;
    opts.onReady?.(false);
  };
  const resize = (w: number, h: number) => {
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  const place = (delta: number) => {
    opts.place?.(camera, framing.target, framing.size, delta);
    camera.updateMatrixWorld(true);
  };
  const vp = createViewportHost(host, {
    isBackdrop: true,
    prepend: true,
    ariaHidden: true,
    visibilityRootMargin: opts.visibilityRootMargin,
    visibilityThreshold: opts.visibilityThreshold,
    canDraw: () => Boolean(active),
    onResize: resize,
    onVisibilityChange: (visible) => {
      if (disposed) return;
      if (!visible) release();
      else if (host.isConnected) void load();
    },
    onContextRestored: () => active?.world.atmosphere?.rebake(),
    onFrame: (delta) => {
      if (!active) return;
      place(delta);
      active.world.update(delta, camera);
      renderWorld(active.world, camera);
      vp.requestFrame();
    },
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    release();
    vp.dispose();
  };
  const load = async () => {
    const { signal } = (current = new AbortController());
    let loaded: typeof active;
    try {
      loaded = await loadWorldRuntime({ scene, camera, src, signal, renderer: vp.renderer });
      signal.throwIfAborted();
      const { w, h } = vp.getSize();
      resize(w, h);
      framing = frameStart(loaded.world, camera);
      place(0);
      await streamView(loaded.world, camera);
      signal.throwIfAborted();
    } catch (error) {
      loaded?.dispose();
      if (signal.aborted) return;
      dispose();
      if (!(error instanceof DOMException && error.name === 'AbortError')) opts.onError?.(error);
      return;
    }
    active = loaded;
    vp.renderNow();
    opts.onReady?.(true);
  };
  if (vp.isVisible) await load();
  return disposed ? null : { dispose, renderNow: vp.renderNow };
};
