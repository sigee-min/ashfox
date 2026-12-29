import { STOCK_QUALITY } from '../../spec/quality';
/**
 * Three.js WebGL2 Look C post-processing graph orchestrator.
 */
import * as THREE from 'three';
import { cameraScale } from './worldAtmoMath';
import { sceneWaterMedium } from './worldUnderwater';
import type { LookQualityTier } from '../../spec/look';
import {
  DEFAULT_POST_PASS_FLAGS,
  POST_CONTRACT_VERSION,
  POST_PROJECTION_ERROR,
  isFiniteMatrix16,
  jitterOffsetPx,
  shouldResetPostHistory,
  validatePostFrameInput,
} from '../../spec/post';
import type { Phase2ProducerBundle } from './temporalCamera/frame/contracts';
import { ContinuationDepthResolver, withRenderPassState } from './depthSurface';
import {
  DEBUG_VIEW_INDEX,
  bindFilmGradeUniforms,
  makePostStats,
  passFlag,
  resolveAutoExposureConfig,
  uniformsOf,
  type PostFrameStats,
  type ExposureFrame,
  type PostRenderOptions,
} from './post/config';
import {
  PostPipeline,
  collectVisibleWaterMeshes,
  renderContinuationPass,
  renderWaterDepthPass,
  resolveUiObjects,
} from './post/passes';

export type { PostFrameStats, PostRenderOptions } from './post/config';

const usesAutoExposure = (tier: LookQualityTier, options?: PostRenderOptions) =>
  STOCK_QUALITY[tier].post.enabled &&
  (options?.exposureMode === 'auto' ||
    (options?.exposureMode !== 'manual' &&
      (Boolean(options?.autoExposure) || Boolean(options?.passes?.autoExposure))));

const prewarmObjectIds = new WeakMap<object, number>();
let nextPrewarmObjectId = 1;
const prewarmId = (value: object | undefined): number => {
  if (!value) return 0;
  let id = prewarmObjectIds.get(value);
  if (id === undefined) {
    id = nextPrewarmObjectId++;
    prewarmObjectIds.set(value, id);
  }
  return id;
};

const isDescendantOf = (ancestor: THREE.Object3D, node: THREE.Object3D | undefined): boolean => {
  let cur: THREE.Object3D | null = node ?? null;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
};

const rendererCanvasOf = (renderer: THREE.WebGLRenderer): EventTarget | undefined => {
  const dom = (renderer as { domElement?: unknown }).domElement;
  return dom && typeof (dom as EventTarget).addEventListener === 'function'
    ? (dom as EventTarget)
    : undefined;
};

interface PrewarmSlot {
  key: string;
  gen: number;
  promise: Promise<void> | null;
}

const makePrewarmSlot = (): PrewarmSlot => ({ key: '', gen: 0, promise: null });
const resetPrewarmSlot = (slot: PrewarmSlot): void => {
  if (!slot.promise && !slot.key) return;
  slot.gen += 1;
  slot.key = '';
  slot.promise = null;
};

/** Reusable zero-alloc-per-frame Look C post graph for Three.js WebGL2. */
export class AshfoxPostGraph {
  private readonly pipe: PostPipeline;
  private tier: LookQualityTier;
  private historyResets = 0;
  private underwater = false;
  private targetAllocations = 0;
  private lastScene?: THREE.Scene;
  private lastCamera?: THREE.Camera;
  private lastWorldKey?: string;
  private lastProducers?: Phase2ProducerBundle;
  private disposed = false;

  private readonly waterMeshesTmp: THREE.Mesh[] = [];
  private readonly waterSetTmp = new Set<THREE.Object3D>();
  private readonly waterMatsTmp: THREE.ShaderMaterial[] = [];
  private readonly savedLayerObjs: THREE.Object3D[] = [];
  private readonly savedLayerMasks: number[] = [];
  private readonly savedWaterDepthWrite: boolean[] = [];
  private readonly softDepthMatsTmp: THREE.ShaderMaterial[] = [];
  private readonly continuationDepth = new ContinuationDepthResolver();
  private readonly softResTmp = new THREE.Vector2();
  private readonly uiObjects: THREE.Object3D[] = [];
  private readonly uiRoots = new Set<THREE.Object3D>();
  private readonly clearColorTmp = new THREE.Color();
  private readonly savedCameraProj = new THREE.Matrix4();
  private readonly savedCameraInvProj = new THREE.Matrix4();
  private exposure?: ExposureFrame;
  private readonly readExpBuf = new Uint16Array(4);
  private lastValidW = 0;
  private lastValidH = 0;
  private lastValidNear = 0;
  private lastValidFar = 0;
  private lastValidEv = Number.NaN;
  private lastSurfaceWetness = 0;
  private lastPuddleCoverage = 0;
  private readonly prewarmPasses = makePrewarmSlot();
  private readonly prewarmSun = makePrewarmSlot();
  private readonly prewarmWeather = makePrewarmSlot();
  private readonly prewarmPoint = makePrewarmSlot();
  private prewarmCtxGen = 0;
  private prewarmCtxLost = false;
  private prewarmLastGl: unknown;
  private prewarmCanvas?: EventTarget;
  private prewarmWeatherGroup?: THREE.Object3D;
  private readonly onPrewarmLost = (): void => {
    this.prewarmCtxLost = true;
    this.pipe.targets.release();
    this.invalidatePrewarm(true);
  };
  private readonly onPrewarmRestored = (): void => {
    this.prewarmCtxLost = false;
    this.resetHistory();
    this.invalidatePrewarm(true);
  };
  private stats: PostFrameStats;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    tier: LookQualityTier = 'high',
  ) {
    this.tier = tier;
    this.pipe = new PostPipeline(renderer);
    this.stats = makePostStats(
      this.pipe.targets.memory,
      tier,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      STOCK_QUALITY[tier].sampling.jitterFrames,
    );
    this.syncPrewarmContext();
  }

  getStats(): PostFrameStats {
    return this.stats;
  }

  setTier(tier: LookQualityTier): void {
    if (this.tier === tier) return;
    this.tier = tier;
    this.invalidatePrewarm(false);
    this.pipe.targets.release();
    uniformsOf(this.pipe.mats.composite).uEmissiveTex!.value = this.pipe.emptyEmissiveTex;
    this.resetHistory();
  }

  resetHistory(): void {
    this.pipe.historyHasData = this.pipe.taaHistoryHasData = this.pipe.exposureHasData = false;
    this.exposure = undefined;
    this.pipe.frameIndex = 0;
    this.lastSurfaceWetness = 0;
    this.lastPuddleCoverage = 0;
    this.pipe.invalidateTemporal();
    this.historyResets += 1;
  }

  readExposureState() {
    return this.exposure ?? null;
  }

  private freezeExposure(
    scene: THREE.Scene,
    ev: number,
    auto: boolean,
    ae: ReturnType<typeof resolveAutoExposureConfig>,
    reset: boolean,
  ): ExposureFrame {
    const stage = scene.userData.__ashfoxStageEv as number | undefined;
    const anchor = auto && stage === undefined ? THREE.MathUtils.clamp(ev, ae.minEv, ae.maxEv) : ev;
    let adaptedEv = anchor;
    let targetEv = anchor;
    // Only the completed previous view can drive this frame. The first view
    // after a cut starts at the authored or physically metered anchor.
    if (auto && !reset && this.pipe.exposureHasData) {
      const rt =
        this.pipe.exposureRead === 0 ? this.pipe.targets.exposureA! : this.pipe.targets.exposureB!;
      this.renderer.readRenderTargetPixels(rt, 0, 0, 1, 1, this.readExpBuf);
      const offset = stage === undefined ? 0 : anchor;
      adaptedEv = offset + THREE.DataUtils.fromHalfFloat(this.readExpBuf[0]!);
      targetEv = offset + THREE.DataUtils.fromHalfFloat(this.readExpBuf[1]!);
    }
    const exposureMul = cameraScale(stage, adaptedEv);
    if (!Number.isFinite(exposureMul) || exposureMul <= 0) throw new RangeError('Invalid exposure');
    const previous = reset ? undefined : this.exposure;
    const prevExposureMul = previous?.exposureMul ?? exposureMul;
    const meterEv = stage === undefined ? anchor : 0;
    const meterScale = cameraScale(stage, stage === undefined ? 0 : anchor) / exposureMul;
    return Object.freeze({
      adaptedEv,
      targetEv,
      exposureMul,
      prevExposureMul,
      meterEv,
      meterScale,
    });
  }

  private renderMainScene(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    width: number,
    height: number,
    producers: Phase2ProducerBundle | undefined,
    useWaterDepth: boolean,
    transparent: boolean,
    useSsr: boolean,
    ssrReset: boolean,
    resetMotion: boolean,
    options?: PostRenderOptions,
  ): { readonly precomputedSsrSwaps: number; readonly hasWater: boolean } {
    if (producers?.depthSurface && !producers.isDisposed() && useWaterDepth && !transparent) {
      collectVisibleWaterMeshes(scene, this.waterMeshesTmp, this.waterSetTmp, this.waterMatsTmp);
    }
    if (producers?.depthSurface && this.waterMeshesTmp.length > 0) {
      const ds = producers.depthSurface;
      ds.ensureSize(width, height);
      ds.capture(this.renderer, scene, camera, this.waterMeshesTmp);
      producers.trackWaterMaterials(this.waterMatsTmp);
      this.renderer.setRenderTarget(this.pipe.targets.scene!);
      this.renderer.clear(true, true, false);
      ds.presentOpaque(this.renderer);
      let precomputedSsrSwaps = -1;
      let handoff: {
        readonly texture: THREE.Texture | null;
        readonly weight: number;
      } = {
        texture: null,
        weight: 0,
      };
      const opaqueTex = ds.getTexture();
      if (useSsr && opaqueTex) {
        const prevShadowAuto = this.renderer.shadowMap.autoUpdate;
        const prevShadowNeeds = this.renderer.shadowMap.needsUpdate;
        let prepass: ReturnType<PostPipeline['runWaterSsrPrepass']>;
        try {
          // ds.capture already refreshed shadow maps for this frame; G-buffer proxies must not overwrite them.
          this.renderer.shadowMap.autoUpdate = false;
          this.renderer.shadowMap.needsUpdate = false;
          prepass = this.pipe.runWaterSsrPrepass(
            scene,
            camera,
            this.tier,
            width,
            height,
            this.savedCameraProj,
            this.savedCameraInvProj,
            ssrReset,
            resetMotion,
            opaqueTex,
            options,
            producers,
          );
        } finally {
          this.renderer.shadowMap.autoUpdate = prevShadowAuto;
          this.renderer.shadowMap.needsUpdate = prevShadowNeeds;
        }
        precomputedSsrSwaps = prepass.gbufferSwaps;
        handoff = { texture: prepass.texture, weight: options?.effectWeight ?? 1 };
      }
      try {
        ds.bindMaterials(this.waterMatsTmp, camera, handoff);
        this.renderer.setRenderTarget(this.pipe.targets.scene!);
        renderWaterDepthPass(
          this.renderer,
          scene,
          camera,
          this.waterSetTmp,
          this.waterMatsTmp,
          this.savedLayerObjs,
          this.savedLayerMasks,
          this.savedWaterDepthWrite,
        );
        this.bindSoftParticleDepth(scene, camera, width, height);
        try {
          renderContinuationPass(
            this.renderer,
            scene,
            camera,
            false,
            this.uiRoots,
            this.waterSetTmp,
            this.savedLayerObjs,
            this.savedLayerMasks,
          );
        } finally {
          this.unbindSoftParticleDepth();
        }
      } finally {
        ds.unbindMaterials(this.waterMatsTmp);
      }
      return { precomputedSsrSwaps, hasWater: true };
    }
    this.renderer.setRenderTarget(this.pipe.targets.scene!);
    if (!transparent) {
      this.renderer.clear(true, true, false);
      this.renderer.render(scene, camera);
      return { precomputedSsrSwaps: -1, hasWater: false };
    }
    const prevAlpha = this.renderer.getClearAlpha();
    this.renderer.getClearColor(this.clearColorTmp);
    try {
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.clear(true, true, false);
      this.renderer.render(scene, camera);
    } finally {
      this.renderer.setClearColor(this.clearColorTmp, prevAlpha);
    }
    return { precomputedSsrSwaps: -1, hasWater: false };
  }

  private ensureValidFrameInput(
    camera: THREE.PerspectiveCamera,
    width: number,
    height: number,
    ev: number,
    historyValid: boolean,
  ): void {
    const projection = camera.projectionMatrix.elements;
    if (
      this.lastValidW === width &&
      this.lastValidH === height &&
      this.lastValidNear === camera.near &&
      this.lastValidFar === camera.far &&
      this.lastValidEv === ev
    ) {
      if (!isFiniteMatrix16(projection)) {
        throw new Error(`Invalid post frame input: ${POST_PROJECTION_ERROR}`);
      }
      return;
    }
    const check = validatePostFrameInput({
      version: POST_CONTRACT_VERSION,
      width,
      height,
      nearM: camera.near,
      farM: camera.far,
      exposureEv: ev,
      linearColor: true,
      normalSpace: 'view',
      depthConvention: 'ndc-gl',
      projection,
      historyValid,
    });
    if (!check.ok)
      throw new Error(
        `Invalid post frame input: ${check.diagnostics.map((d) => d.message).join('; ')}`,
      );
    this.lastValidW = width;
    this.lastValidH = height;
    this.lastValidNear = camera.near;
    this.lastValidFar = camera.far;
    this.lastValidEv = ev;
  }

  private renderBypassComposite(options?: PostRenderOptions): void {
    const cu = uniformsOf(this.pipe.mats.composite);
    cu.uSceneColorTex!.value = this.pipe.targets.scene!.texture;
    cu.uEmissiveTex!.value = this.pipe.emptyEmissiveTex;
    cu.uVignetteStrength!.value = 0;
    cu.uUseGtao!.value =
      cu.uUseSsr!.value =
      cu.uUseBloom!.value =
      cu.uUseTaa!.value =
      cu.uUseShafts!.value =
        0;
    cu.uUseAgx!.value = (options?.passes?.agx ?? DEFAULT_POST_PASS_FLAGS.agx) ? 1 : 0;
    bindFilmGradeUniforms(cu, options?.filmGrade);
    cu.uDebugView!.value = DEBUG_VIEW_INDEX[options?.debugView ?? 'final'];
    this.pipe.drawQuad(this.pipe.mats.composite, null);
  }

  private prepareFrameResets(
    runScreenPasses: boolean,
    useTaa: boolean,
    useAutoExp: boolean,
    resized: boolean,
    worldChanged: boolean,
    scene: THREE.Scene,
    ae: ReturnType<typeof resolveAutoExposureConfig>,
    options?: PostRenderOptions,
  ): {
    readonly exposure: ExposureFrame;
    readonly frameReset: boolean;
    readonly ssrReset: boolean;
    readonly taaReset: boolean;
    readonly resetMotion: boolean;
  } {
    const currWet = options?.surfaceWetness ?? 0;
    const currPuddle = options?.puddleCoverage ?? 0;
    const wetToDry =
      (this.lastSurfaceWetness > 0.001 && currWet <= 0.001) ||
      (this.lastPuddleCoverage > 0.001 && currPuddle <= 0.001);
    const frameReset = shouldResetPostHistory({
      historyValid: options?.historyValid ?? true,
      resized,
      tierChanged: false,
      cameraCut: Boolean(options?.cameraCut),
      worldChanged,
      invalidHistory: Boolean(options?.invalidHistory),
    });
    const exposure = this.freezeExposure(
      scene,
      options?.exposureEv ?? 0,
      useAutoExp,
      ae,
      frameReset,
    );
    const ratio = exposure.exposureMul / exposure.prevExposureMul;
    const resetRadiance = frameReset || ratio > 4 || ratio < 0.25;
    this.pipe.historyRatio = resetRadiance ? 1 : ratio;
    if (resetRadiance) {
      if (this.pipe.historyHasData || this.pipe.taaHistoryHasData || this.pipe.exposureHasData)
        this.historyResets += 1;
    }
    if (resetRadiance || !runScreenPasses) {
      this.pipe.historyHasData = this.pipe.taaHistoryHasData = false;
      this.pipe.invalidateTemporal();
    }
    if (!(options?.passes?.ssr ?? DEFAULT_POST_PASS_FLAGS.ssr) || wetToDry)
      this.pipe.historyHasData = false;
    if (!useTaa) this.pipe.taaHistoryHasData = false;
    if (frameReset || !useAutoExp) this.pipe.exposureHasData = false;
    const ssrReset = !this.pipe.historyHasData;
    const taaReset = !this.pipe.taaHistoryHasData;
    const resetMotion = this.pipe.motionNeedsReset();
    return { exposure, frameReset, ssrReset, taaReset, resetMotion };
  }

  private recordWetState(options?: PostRenderOptions): void {
    this.lastSurfaceWetness = options?.surfaceWetness ?? 0;
    this.lastPuddleCoverage = options?.puddleCoverage ?? 0;
  }

  private ensureTargets(width: number, height: number): void {
    const gl = this.renderer.getContext();
    if (
      width > this.renderer.capabilities.maxTextureSize ||
      height > this.renderer.capabilities.maxTextureSize ||
      width !== gl.drawingBufferWidth ||
      height !== gl.drawingBufferHeight
    )
      throw new RangeError('Post targets exceed the available drawing buffer');
    if (this.pipe.targets.ensure(width, height, this.tier)) {
      uniformsOf(this.pipe.mats.composite).uEmissiveTex!.value = this.pipe.emptyEmissiveTex;
      this.pipe.taaHistoryRead = 0;
      this.pipe.historyHasData = this.pipe.taaHistoryHasData = this.pipe.exposureHasData = false;
      this.pipe.invalidateTemporal();
      this.historyResets += 1;
      this.targetAllocations += 1;
    }
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera, options?: PostRenderOptions): void {
    if (this.disposed) return;
    const hooks = scene.userData.__ashfoxBeforeRender as
      | ((renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) => void)[]
      | undefined;
    for (const hook of hooks ?? []) hook(this.renderer, scene, camera);
    const sky = options?.transparent ? scene.getObjectByName('ashfoxWorldSky') : undefined;
    const visible = sky?.visible;
    if (sky) sky.visible = false;
    try {
      this.renderFrame(scene, camera, options);
    } finally {
      if (sky && visible !== undefined) sky.visible = visible;
    }
  }

  private renderFrame(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    options?: PostRenderOptions,
  ): void {
    const size = this.renderer.getDrawingBufferSize(this.pipe.texelTmp);
    const [width, height, ev] = [
      Math.max(1, Math.floor(size.x)),
      Math.max(1, Math.floor(size.y)),
      options?.exposureEv ?? 0,
    ];
    this.ensureValidFrameInput(camera, width, height, ev, options?.historyValid ?? true);
    const producers =
      options?.producers ??
      (scene.userData as { __ashfoxPhase2Producers?: Phase2ProducerBundle })
        .__ashfoxPhase2Producers;
    const resized = this.pipe.targets.width !== width || this.pipe.targets.height !== height;
    const underwater = Boolean(sceneWaterMedium(scene)?.uAshfoxUnderwater.value);
    const worldChanged =
      this.underwater !== underwater ||
      this.lastProducers !== producers ||
      (this.lastCamera !== undefined && this.lastCamera !== camera) ||
      (this.lastScene !== undefined && this.lastScene !== scene) ||
      (this.lastWorldKey !== undefined &&
        options?.worldKey !== undefined &&
        this.lastWorldKey !== options.worldKey);
    this.ensureTargets(width, height);
    const runScreenPasses = STOCK_QUALITY[this.tier].post.enabled && options?.effectWeight !== 0;
    const camSpec = STOCK_QUALITY[options?.sampling ?? this.tier].sampling;
    const useTaa = Boolean(
      runScreenPasses &&
      camSpec.enabled &&
      !options?.transparent &&
      (options?.taa ?? passFlag(options, 'taa')),
    );
    const useAutoExp = usesAutoExposure(this.tier, options);
    const ae = resolveAutoExposureConfig(options?.autoExposure);
    const { exposure, frameReset, ssrReset, taaReset, resetMotion } = this.prepareFrameResets(
      runScreenPasses,
      useTaa,
      useAutoExp,
      resized,
      worldChanged,
      scene,
      ae,
      options,
    );
    const jitterIndex = useTaa ? this.pipe.frameIndex : 0;

    // Save caller render state and unjittered camera matrices before running passes.
    this.savedCameraProj.copy(camera.projectionMatrix);
    this.savedCameraInvProj.copy(camera.projectionMatrixInverse);
    this.pipe.currUnjitteredViewProj.multiplyMatrices(
      this.savedCameraProj,
      camera.matrixWorldInverse,
    );
    if (resetMotion) this.pipe.prevUnjitteredViewProj.copy(this.pipe.currUnjitteredViewProj);
    withRenderPassState(this.renderer, () =>
      this.renderWithState(
        scene,
        camera,
        width,
        height,
        runScreenPasses,
        camSpec.jitterFrames,
        ae,
        useTaa,
        useAutoExp,
        frameReset,
        ssrReset,
        taaReset,
        resetMotion,
        jitterIndex,
        exposure,
        producers,
        options,
      ),
    );
    this.underwater = underwater;
    if (runScreenPasses) void this.prewarm(scene, camera, options).catch(() => undefined);
  }

  private renderWithState(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    width: number,
    height: number,
    runScreenPasses: boolean,
    jitterFrames: number,
    ae: ReturnType<typeof resolveAutoExposureConfig>,
    useTaa: boolean,
    useAutoExp: boolean,
    frameReset: boolean,
    ssrReset: boolean,
    taaReset: boolean,
    resetMotion: boolean,
    jitterIndex: number,
    exposure: ExposureFrame,
    producers: Phase2ProducerBundle | undefined,
    options?: PostRenderOptions,
  ): void {
    const prevToneMapping = this.renderer.toneMapping;
    const prevExposure = this.renderer.toneMappingExposure;
    try {
      try {
        if (useTaa && jitterFrames > 0 && !taaReset) {
          const [jx, jy] = jitterOffsetPx(jitterIndex, jitterFrames);
          this.pipe.jitterUv.set(jx / width, jy / height);
          camera.projectionMatrix.elements[8] += (2 * jx) / width;
          camera.projectionMatrix.elements[9] += (2 * jy) / height;
          camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
        } else {
          this.pipe.jitterUv.set(0, 0);
        }
        resolveUiObjects(scene, this.uiObjects, this.uiRoots);
        for (let i = 0; i < this.uiObjects.length; i += 1) this.uiObjects[i]!.visible = false;
        this.renderer.toneMapping = THREE.NoToneMapping;
        this.renderer.toneMappingExposure = exposure.exposureMul;
        if (producers && !producers.isDisposed()) {
          producers.syncGi(scene);
          producers.syncSun(this.renderer, scene, options?.csm ?? null);
        }
        const { precomputedSsrSwaps, hasWater } = this.renderMainScene(
          scene,
          camera,
          width,
          height,
          producers,
          STOCK_QUALITY[this.tier].post.enabled,
          Boolean(options?.transparent),
          runScreenPasses && passFlag(options, 'ssr'),
          ssrReset,
          resetMotion,
          options,
        );
        if (runScreenPasses) {
          this.stats = this.pipe.execute(
            scene,
            camera,
            this.tier,
            width,
            height,
            exposure,
            this.savedCameraProj,
            this.savedCameraInvProj,
            ae,
            useTaa,
            useAutoExp,
            frameReset,
            ssrReset,
            taaReset,
            resetMotion,
            jitterIndex,
            this.historyResets,
            this.targetAllocations,
            options,
            producers,
            precomputedSsrSwaps,
            hasWater,
          );
        } else {
          const meterPasses = useAutoExp
            ? this.pipe.runAutoExposure(
                ae,
                this.pipe.targets.scene!.texture,
                exposure,
                frameReset,
                options?.dtSeconds,
              )
            : 0;
          this.renderBypassComposite(options);
          this.stats = makePostStats(
            this.pipe.targets.memory,
            this.tier,
            width,
            height,
            this.historyResets,
            this.targetAllocations,
            2 + meterPasses,
            exposure.adaptedEv,
            0,
            0,
            0,
            useAutoExp,
          );
        }
        this.exposure = exposure;
        this.lastCamera = camera;
        this.lastScene = scene;
        this.lastWorldKey = options?.worldKey;
        this.lastProducers = producers;
        this.recordWetState(options);
      } catch (err) {
        this.exposure = undefined;
        this.pipe.onRenderFailed();
        this.historyResets += 1;
        throw err;
      } finally {
        this.waterMeshesTmp.length = this.waterMatsTmp.length = 0;
        this.waterSetTmp.clear();
        camera.projectionMatrix.copy(this.savedCameraProj);
        camera.projectionMatrixInverse.copy(this.savedCameraInvProj);
        for (let i = 0; i < this.uiObjects.length; i += 1) this.uiObjects[i]!.visible = true;
        this.renderer.setRenderTarget(null);
        this.renderer.toneMapping = prevToneMapping;
        this.renderer.toneMappingExposure = prevExposure;
      }
      if (this.uiObjects.length > 0) {
        renderContinuationPass(
          this.renderer,
          scene,
          camera,
          true,
          this.uiRoots,
          this.waterSetTmp,
          this.savedLayerObjs,
          this.savedLayerMasks,
        );
      }
    } finally {
      this.uiRoots.clear();
      this.uiObjects.length = 0;
    }
  }

  private invalidatePrewarm(bumpCtx: boolean): void {
    resetPrewarmSlot(this.prewarmPasses);
    resetPrewarmSlot(this.prewarmSun);
    resetPrewarmSlot(this.prewarmWeather);
    resetPrewarmSlot(this.prewarmPoint);
    if (bumpCtx) this.prewarmCtxGen += 1;
  }

  private runPrewarmSlot(
    slot: PrewarmSlot,
    key: string,
    ctxGen: number,
    start: () => Promise<void>,
  ): Promise<void> {
    if (slot.promise && slot.key === key) return slot.promise;
    const gen = (slot.gen += 1);
    slot.key = key;
    slot.promise = null;
    const pending = start().then(
      () => undefined,
      (err: unknown) => {
        if (slot.gen === gen && slot.key === key) {
          slot.promise = null;
          slot.key = '';
        }
        if (slot === this.prewarmPasses) throw err;
        if (
          !this.disposed &&
          slot.gen === gen &&
          this.prewarmCtxGen === ctxGen &&
          !this.syncPrewarmContext()
        ) {
          throw err;
        }
      },
    );
    slot.promise = pending;
    return pending;
  }

  private syncPrewarmContext(): boolean {
    const canvas = rendererCanvasOf(this.renderer);
    if (canvas !== this.prewarmCanvas) {
      this.prewarmCanvas?.removeEventListener('webglcontextlost', this.onPrewarmLost);
      this.prewarmCanvas?.removeEventListener('webglcontextrestored', this.onPrewarmRestored);
      this.prewarmCanvas = canvas;
      canvas?.addEventListener('webglcontextlost', this.onPrewarmLost);
      canvas?.addEventListener('webglcontextrestored', this.onPrewarmRestored);
    }
    const gl = typeof this.renderer.getContext === 'function' ? this.renderer.getContext() : null;
    const glLost = Boolean(gl?.isContextLost?.());
    if (glLost) {
      if (!this.prewarmCtxLost || (this.prewarmLastGl !== undefined && gl !== this.prewarmLastGl)) {
        this.invalidatePrewarm(true);
      }
      this.prewarmCtxLost = true;
      this.prewarmLastGl = gl;
      return true;
    }
    if (this.prewarmCtxLost || (this.prewarmLastGl !== undefined && gl !== this.prewarmLastGl)) {
      this.prewarmCtxLost = false;
      this.invalidatePrewarm(true);
    }
    this.prewarmLastGl = gl;
    return false;
  }

  private findWeatherGroup(scene: THREE.Scene): THREE.Object3D | undefined {
    const cached = this.prewarmWeatherGroup;
    const group =
      cached && cached.name === 'ashfoxWorldWeather' && isDescendantOf(scene, cached)
        ? cached
        : scene.getObjectByName('ashfoxWorldWeather');
    this.prewarmWeatherGroup = group;
    return group;
  }

  // The scene's depth attachment belongs to a different history target.
  // A warm-up may be the only use before disposal, so use an independent target.
  private warmTarget() {
    return this.pipe.targets.sceneLit ?? this.pipe.targets.scene!;
  }

  private compilePasses(w: number, h: number, exposure: boolean) {
    this.ensureTargets(w, h);
    return withRenderPassState(this.renderer, () =>
      this.pipe.compilePasses(this.warmTarget(), exposure),
    );
  }

  private prewarmKey(scene: THREE.Scene, w: number, h: number) {
    const fogVariant = scene.fog ? (scene.fog instanceof THREE.FogExp2 ? 2 : 1) : 0;
    const shadowVariant = this.renderer.shadowMap.enabled ? this.renderer.shadowMap.type : -1;
    const revDepth = this.renderer.capabilities?.reversedDepthBuffer ? 1 : 0;
    const ctxGen = this.prewarmCtxGen;
    return `${ctxGen}|${scene.uuid}|${this.tier}|${w}x${h}|${fogVariant}|${shadowVariant}|${revDepth}`;
  }

  /** One asynchronous preparation for fullscreen programs, live producers
   * and the incoming object's material variants. */
  prewarm(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    options?: PostRenderOptions,
    incoming?: {
      holder: THREE.Object3D;
      sky?: THREE.Mesh;
      water?: Phase2ProducerBundle['depthSurface'];
      track: (materials: Iterable<THREE.Material>) => void;
    },
  ): Promise<void> {
    if (this.disposed || this.syncPrewarmContext()) return Promise.resolve();
    const size = this.renderer.getDrawingBufferSize(this.pipe.texelTmp);
    const w = Math.max(1, Math.floor(size.x));
    const h = Math.max(1, Math.floor(size.y));
    if (incoming) {
      this.ensureTargets(w, h);
      withRenderPassState(this.renderer, () => {
        this.renderer.setRenderTarget(this.warmTarget());
        if (incoming.water) incoming.track(incoming.water.compileOpaque(this.renderer));
        if (incoming.sky) incoming.track(this.renderer.compile(incoming.sky, camera, scene));
        incoming.track(this.pipe.compileSurfaces(incoming.holder, scene, camera));
      });
      // The regional owner polls these programs with the tile's cancellation token.
      return Promise.resolve();
    }
    const producers =
      options?.producers ??
      (scene.userData as { __ashfoxPhase2Producers?: Phase2ProducerBundle })
        .__ashfoxPhase2Producers;
    const liveProducers = producers && !producers.isDisposed() ? producers : undefined;
    const sun = liveProducers?.sunVisibility as
      | { prewarm?: (r: THREE.WebGLRenderer, width: number, height: number) => Promise<void> }
      | undefined;
    const weatherHook = (
      this.findWeatherGroup(scene)?.userData as
        | {
            __ashfoxWeatherPrewarm?: (
              r: THREE.WebGLRenderer,
              c: THREE.Camera,
              targetScene?: THREE.Scene,
            ) => Promise<void>;
          }
        | undefined
    )?.__ashfoxWeatherPrewarm;
    const pointShadowHook = (
      scene.userData as
        | {
            __ashfoxPointShadowPrewarm?: (r: THREE.WebGLRenderer, c: THREE.Camera) => Promise<void>;
          }
        | undefined
    )?.__ashfoxPointShadowPrewarm;
    const ctxGen = this.prewarmCtxGen;
    const baseKey = this.prewarmKey(scene, w, h);
    const tasks: Promise<void>[] = [];
    if ('isWebGLRenderer' in this.renderer) {
      const exposure = usesAutoExposure(this.tier, options);
      tasks.push(
        this.runPrewarmSlot(this.prewarmPasses, baseKey + '|' + exposure, ctxGen, () =>
          this.compilePasses(w, h, exposure),
        ),
      );
    }
    if (sun?.prewarm) {
      const sunKey = `${baseKey}|${prewarmId(liveProducers)}|${prewarmId(sun)}|${prewarmId(sun.prewarm)}`;
      tasks.push(
        this.runPrewarmSlot(this.prewarmSun, sunKey, ctxGen, () =>
          sun.prewarm!(this.renderer, w, h),
        ),
      );
    } else {
      resetPrewarmSlot(this.prewarmSun);
    }
    if (weatherHook) {
      const weatherKey = `${baseKey}|${prewarmId(weatherHook)}`;
      tasks.push(
        this.runPrewarmSlot(this.prewarmWeather, weatherKey, ctxGen, () => {
          this.ensureTargets(w, h);
          const sceneTarget = this.warmTarget();
          return withRenderPassState(this.renderer, () => {
            this.renderer.toneMapping = THREE.NoToneMapping;
            this.renderer.toneMappingExposure = 1;
            if (sceneTarget) this.renderer.setRenderTarget(sceneTarget);
            return weatherHook(this.renderer, camera, scene);
          });
        }),
      );
    } else {
      resetPrewarmSlot(this.prewarmWeather);
    }
    if (pointShadowHook) {
      const pointKey = `${baseKey}|${prewarmId(pointShadowHook)}`;
      tasks.push(
        this.runPrewarmSlot(this.prewarmPoint, pointKey, ctxGen, () =>
          pointShadowHook(this.renderer, camera),
        ),
      );
    } else {
      resetPrewarmSlot(this.prewarmPoint);
    }
    if (tasks.length === 0) return Promise.resolve();
    return tasks.length === 1 ? tasks[0]! : Promise.all(tasks).then(() => undefined);
  }

  private bindSoftParticleDepth(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    width: number,
    height: number,
  ): void {
    this.softDepthMatsTmp.length = 0;
    scene.traverseVisible((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || this.waterSetTmp.has(obj)) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const sm = m as THREE.ShaderMaterial;
        const u = sm?.uniforms;
        if (!sm?.isShaderMaterial || !u?.uHasSceneDepth || !u.uSceneDepthTex) continue;
        this.softDepthMatsTmp.push(sm);
      }
    });
    if (!this.softDepthMatsTmp.length) return;
    const depthTex = this.continuationDepth.resolve(
      this.renderer,
      this.pipe.targets.scene!,
      width,
      height,
    );
    if (!depthTex) return;
    const reversed = this.renderer.capabilities.reversedDepthBuffer ? 1 : 0;
    this.softResTmp.set(width, height);
    for (const { uniforms: u } of this.softDepthMatsTmp) {
      u.uHasSceneDepth!.value = 1;
      u.uSceneDepthTex!.value = depthTex;
      if (u.uSceneProjectionInverse)
        (u.uSceneProjectionInverse.value as THREE.Matrix4).copy(camera.projectionMatrixInverse);
      if (u.uResolution) (u.uResolution.value as THREE.Vector2).copy(this.softResTmp);
      if (u.uReversedDepth) u.uReversedDepth.value = reversed;
    }
  }

  private unbindSoftParticleDepth(): void {
    for (let i = 0; i < this.softDepthMatsTmp.length; i += 1) {
      const u = this.softDepthMatsTmp[i]!.uniforms;
      if (u.uHasSceneDepth) u.uHasSceneDepth.value = 0;
      if (u.uSceneDepthTex) u.uSceneDepthTex.value = null;
    }
    this.softDepthMatsTmp.length = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.prewarmCanvas?.removeEventListener('webglcontextlost', this.onPrewarmLost);
    this.prewarmCanvas?.removeEventListener('webglcontextrestored', this.onPrewarmRestored);
    this.prewarmCanvas = undefined;
    this.prewarmWeatherGroup = undefined;
    this.invalidatePrewarm(true);
    this.continuationDepth.dispose();
    this.pipe.dispose();
  }
}

export const createPostGraph = (
  renderer: THREE.WebGLRenderer,
  tier: LookQualityTier = 'high',
): AshfoxPostGraph => new AshfoxPostGraph(renderer, tier);
