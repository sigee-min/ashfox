import { particleQuad, particleMesh } from './worldParticlePass';
import * as THREE from 'three';
import { compileWorldPass, disposeWorldPassMaterial } from './regionalPrograms';
import {
  environment,
  WEATHER_TUNING,
  WORLD_AMBIENT_TUNING,
  WEATHER_VOLUME,
  type WorldAmbientPreset,
  type WorldAmbientPresetMap,
} from '../../spec/ambient';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { type WetnessController, type WorldPrecipKind } from '../../spec/wetness';
import { threeAdapter } from './adapter';
import { resolveTargetFramebuffer, withRenderPassState } from './depthSurface/index';
import { refreshWorldTransform, WorldFrameClock } from './worldFrame';
import type { LifeGroundPoint } from './worldLifeWalk';
import { createWorldParticleBudget, type WorldParticleBudget } from './worldParticles';
import type {
  AshfoxWorldStateMeta,
  AshfoxWorldWeatherPreset,
  AshfoxWorldWeatherController,
  AshfoxWorldWeatherStats,
} from './worldTypes';
import {
  WEATHER_OCCLUSION_RES,
  WEATHER_OCCLUSION_SPAN_M,
  WeatherOcclusionMap,
  type WeatherOcclusionHeightQuery,
} from './worldWeatherOcc';

interface AshfoxWorldWeatherOptions {
  readonly quality?: LookQualityTier;
  readonly wetness: WetnessController;
  readonly particleBudget?: WorldParticleBudget;
  readonly worldState?: AshfoxWorldStateMeta;
  readonly heightRange?: readonly [number, number];
  readonly queryColumnHeight?: WeatherOcclusionHeightQuery;
  readonly occlusionResolution?: number;
  readonly occlusionSpanM?: number;
}

const CALM_WIND: LifeGroundPoint = {
  x: WEATHER_TUNING.calmWindX,
  z: WEATHER_TUNING.calmWindZ,
};

interface WeatherLayer {
  readonly geometry: THREE.InstancedBufferGeometry;
  readonly material: THREE.ShaderMaterial;
  readonly mesh: THREE.Mesh;
}

interface WeatherUniforms {
  readonly time: WorldFrameClock;
  readonly wind: { readonly value: THREE.Vector2 };
  readonly volumeOrigin: { readonly value: THREE.Vector3 };
  readonly volumeSize: { readonly value: THREE.Vector3 };
  readonly skyTint: { readonly value: THREE.Vector3 };
  readonly occlusionMap: { value: THREE.DataTexture | null };
  readonly occlusionBounds: { readonly value: THREE.Vector4 };
  readonly occlusionRange: { readonly value: THREE.Vector2 };
  readonly lampPos: { readonly value: THREE.Vector3[] };
  readonly lampColor: { readonly value: THREE.Vector3[] };
  readonly lampCount: { value: number };
}

const WEATHER_MAX_LAMPS = 8;

function createWeatherLayer(name: string, shared: WeatherUniforms, mode: number): WeatherLayer {
  const { shaders } = threeAdapter();
  const geometry = particleQuad();
  const mesh = particleMesh(geometry, name, 6, false, {
    vertexShader: shaders.worldWeatherVert,
    fragmentShader: shaders.worldWeatherFrag,
    uniforms: Object.assign(THREE.UniformsUtils.clone(THREE.UniformsLib.fog), {
      uTime: shared.time,
      uSoftFade: { value: WEATHER_TUNING.defaultSoftFade },
      uMode: { value: mode },
      uIntensity: { value: 0 },
      uVolumeOrigin: shared.volumeOrigin,
      uVolumeSize: shared.volumeSize,
      uWind: shared.wind,
      uFallSpeed: { value: WEATHER_TUNING.rainFallSpeed },
      uWindCoupling: { value: WEATHER_TUNING.rainWindCoupling },
      uCurlStrength: { value: WEATHER_TUNING.rainCurlStrength },
      uSize: {
        value: new THREE.Vector2(WEATHER_TUNING.rainWidth, WEATHER_TUNING.rainHeight),
      },
      uColor: { value: new THREE.Color(WEATHER_TUNING.rainColorHex) },
      uAlpha: { value: WEATHER_TUNING.rainAlpha },
      uSkyTint: shared.skyTint,
      uOcclusionMap: shared.occlusionMap,
      uOcclusionBounds: shared.occlusionBounds,
      uOcclusionRange: shared.occlusionRange,
      uLampPos: shared.lampPos,
      uLampColor: shared.lampColor,
      uLampCount: shared.lampCount,
    }),
  });
  return { geometry, material: mesh.material, mesh };
}

class WorldWeatherRuntime implements AshfoxWorldWeatherController {
  readonly group: THREE.Group;
  readonly occlusion: WeatherOcclusionMap;
  private readonly wetness: WetnessController;
  private readonly budget: WorldParticleBudget;
  private readonly unsubscribeBudget: () => void;
  private readonly presets?: WorldAmbientPresetMap;
  private readonly effects: Partial<Record<WorldPrecipKind, WorldAmbientPreset | null>> = {};
  private readonly shared: WeatherUniforms;
  private readonly localScratch = new THREE.Vector3();
  private readonly lampPosScratch = new THREE.Vector3();
  private readonly lampDistScratch = new Float64Array(WEATHER_MAX_LAMPS);
  private readonly invGroupScratch = new THREE.Matrix4();
  private tier: LookQualityTier;
  private tierSpec: LookQualitySpec;
  private precipLayer: WeatherLayer | undefined;
  private splashLayer: WeatherLayer | undefined;
  private activeKind: WorldPrecipKind = 'none';
  private appliedKind: Exclude<WorldPrecipKind, 'none'> | '' = '';
  private activeIntensity = 0;
  private visibleParticles = 0;
  private visibleSplashes = 0;
  private drawCalls = 0;
  private lastTintStage = '';
  private lastTintR = NaN;
  private lastTintG = NaN;
  private lastTintB = NaN;
  private prewarmPromise: Promise<void> | null = null;
  private prewarmGen = 0;
  private prewarmKey = '';
  private prewarmCtxGen = 0;
  private prewarmCtxLost = false;
  private prewarmLastGl: unknown;
  private prewarmCanvas?: EventTarget;
  private prewarmedRenderer: THREE.WebGLRenderer | null = null;
  private disposed = false;
  private readonly onPrewarmLost = (): void => {
    this.precipLayer?.geometry.dispose();
    this.splashLayer?.geometry.dispose();
    this.occlusion.dispose();
    this.prewarmCtxLost = true;
    this.prewarmCtxGen += 1;
    this.clearPrewarm();
  };
  private readonly onPrewarmRestored = (): void => {
    this.prewarmCtxLost = false;
    this.prewarmCtxGen += 1;
    this.clearPrewarm();
  };

  constructor(parent: THREE.Object3D, options: AshfoxWorldWeatherOptions) {
    this.budget =
      options.particleBudget ?? createWorldParticleBudget(options.quality ?? 'balanced');
    this.tier = this.budget.tier;
    this.tierSpec = LOOK_QUALITY_TIERS[this.tier];
    this.wetness = options.wetness;
    const state = options.worldState;
    this.presets = state?.life?.ambientPresets;
    const active = state?.weatherPresets[0];
    for (const profile of state?.weatherPresets ?? Object.values(environment.profiles))
      if (profile !== active) this.registerProfile(profile);
    if (active) this.setProfile(active);
    this.group = new THREE.Group();
    this.group.name = 'ashfoxWorldWeather';
    (
      this.group.userData as {
        __ashfoxWeatherPrewarm?: (
          renderer: THREE.WebGLRenderer,
          camera: THREE.Camera,
          targetScene?: THREE.Scene,
        ) => Promise<void>;
      }
    ).__ashfoxWeatherPrewarm = (renderer, camera, targetScene) =>
      this.prewarm(renderer, camera, targetScene);
    parent.add(this.group);
    this.occlusion = new WeatherOcclusionMap({
      resolution: options.occlusionResolution ?? WEATHER_OCCLUSION_RES,
      spanM: options.occlusionSpanM ?? WEATHER_OCCLUSION_SPAN_M,
      heightRange: options.heightRange,
      queryHeight: options.queryColumnHeight,
    });
    const [heightMin, heightSpan] = this.occlusion.getHeightRange();
    this.shared = {
      time: new WorldFrameClock(WORLD_AMBIENT_TUNING.weatherPeriodS),
      wind: { value: new THREE.Vector2(CALM_WIND.x, CALM_WIND.z) },
      volumeOrigin: {
        value: new THREE.Vector3(
          -WEATHER_VOLUME.width * 0.5,
          -WEATHER_VOLUME.belowCamera,
          -WEATHER_VOLUME.width * 0.5,
        ),
      },
      volumeSize: {
        value: new THREE.Vector3(WEATHER_VOLUME.width, WEATHER_VOLUME.height, WEATHER_VOLUME.width),
      },
      skyTint: { value: new THREE.Vector3(1, 1, 1) },
      occlusionMap: { value: null },
      occlusionBounds: {
        value: new THREE.Vector4(0, 0, 1 / this.occlusion.getSpanM(), 0),
      },
      occlusionRange: { value: new THREE.Vector2(heightMin, heightSpan) },
      lampPos: {
        value: Array.from({ length: WEATHER_MAX_LAMPS }, () => new THREE.Vector3()),
      },
      lampColor: {
        value: Array.from({ length: WEATHER_MAX_LAMPS }, () => new THREE.Vector3()),
      },
      lampCount: { value: 0 },
    };
    this.unsubscribeBudget = this.budget.subscribe(() => this.syncQualityFromBudget());
  }

  setQuality(nextTier: LookQualityTier): void {
    if (this.disposed) return;
    this.budget.setQuality(nextTier);
    this.syncQualityFromBudget();
  }

  private syncQualityFromBudget(): void {
    if (this.disposed || this.budget.tier === this.tier) return;
    this.tier = this.budget.tier;
    this.tierSpec = LOOK_QUALITY_TIERS[this.tier];
    if (this.activeKind !== 'none' && this.effects[this.activeKind] !== null) {
      this.syncLayers(this.activeKind, this.activeIntensity);
    }
  }

  setProfile(row: AshfoxWorldWeatherPreset): void {
    this.registerProfile(row);
    this.wetness.applyProfile(row);
  }

  private registerProfile(row: AshfoxWorldWeatherPreset): void {
    const { precipKind, precipPreset } = row;
    if (precipKind === 'none') return;
    const effect = precipPreset === null ? null : this.presets?.[precipPreset];
    if (this.effects[precipKind] !== effect) this.appliedKind = '';
    this.effects[precipKind] = effect;
  }
  setOcclusionQuery(query: WeatherOcclusionHeightQuery | undefined): void {
    if (!this.disposed) this.occlusion.setQueryHeight(query);
  }

  markOcclusionDirty(): void {
    if (!this.disposed) this.occlusion.markDirty();
  }

  isOccludedAt(wx: number, wy: number, wz: number): boolean {
    const local = this.worldToLocalPoint(wx, wy, wz, this.localScratch);
    return this.occlusion.isOccludedAt(local.x, local.y, local.z);
  }

  update(
    dt: number,
    timeStage: string,
    wind: LifeGroundPoint = CALM_WIND,
    camera?: THREE.Camera,
    skyColor?: THREE.Color,
    precipKindHint?: WorldPrecipKind,
  ): void {
    if (this.disposed) return;
    const { kind, intensity } = this.wetness.resolvePrecipitation(
      precipKindHint,
      WORLD_AMBIENT_TUNING.intensityEpsilon,
    );
    this.activeKind = kind;
    this.activeIntensity = intensity;
    if (kind === 'none' || this.effects[kind] === null) {
      this.hideLayers();
      return;
    }
    const step = dt > 0 && Number.isFinite(dt) ? (dt > 1 ? 1 : dt) : 0;
    this.shared.time.advance(step);
    if (this.shared.wind.value.x !== wind.x || this.shared.wind.value.y !== wind.z) {
      this.shared.wind.value.set(wind.x, wind.z);
    }
    const r = skyColor ? skyColor.r : NaN;
    const g = skyColor ? skyColor.g : NaN;
    const b = skyColor ? skyColor.b : NaN;
    if (
      timeStage !== this.lastTintStage ||
      r !== this.lastTintR ||
      g !== this.lastTintG ||
      b !== this.lastTintB
    ) {
      const base =
        timeStage === 'night'
          ? WEATHER_TUNING.skyTintNightRgb
          : timeStage === 'dawn'
            ? WEATHER_TUNING.skyTintDawnRgb
            : timeStage === 'golden_hour'
              ? WEATHER_TUNING.skyTintGoldenHourRgb
              : undefined;
      let [tr, tg, tb] = base ? [base[0], base[1], base[2]] : [1, 1, 1];
      if (skyColor) {
        const lum = Math.max(
          WEATHER_TUNING.skyTintMinLuma,
          0.2126 * tr + 0.7152 * tg + 0.0722 * tb,
        );
        const k = WEATHER_TUNING.skyTintMix;
        tr = tr * (1 - k) + skyColor.r * lum * k;
        tg = tg * (1 - k) + skyColor.g * lum * k;
        tb = tb * (1 - k) + skyColor.b * lum * k;
      }
      this.shared.skyTint.value.set(tr, tg, tb);
      this.lastTintStage = timeStage;
      this.lastTintR = r;
      this.lastTintG = g;
      this.lastTintB = b;
    }
    this.syncVolumeAndOcclusion(camera);
    this.syncNearbyLamps(camera, kind);
    this.syncLayers(kind, intensity);
  }

  reset(): void {
    if (this.disposed) return;
    this.shared.time.value = 0;
    this.occlusion.reset();
    this.hideLayers();
  }

  getStats(): AshfoxWorldWeatherStats {
    const occ = this.occlusion.getStats();
    return {
      quality: this.tier,
      kind: this.activeKind,
      intensity: this.activeIntensity,
      maxParticles: this.tierSpec.weatherParticlesMax,
      splashesEnabled: this.visibleSplashes > 0,
      visibleParticles: this.visibleParticles,
      visibleSplashes: this.visibleSplashes,
      drawCalls: this.drawCalls,
      occlusionAllocated: occ.allocated,
      occlusionUpdates: occ.updates,
      occlusion: occ,
    };
  }

  private clearPrewarm(): void {
    this.prewarmGen += 1;
    this.prewarmPromise = null;
    this.prewarmKey = '';
    this.prewarmedRenderer = null;
  }

  private detachPrewarmContext(): void {
    this.prewarmCanvas?.removeEventListener('webglcontextlost', this.onPrewarmLost);
    this.prewarmCanvas?.removeEventListener('webglcontextrestored', this.onPrewarmRestored);
    this.prewarmCanvas = undefined;
  }

  private syncPrewarmContext(renderer: THREE.WebGLRenderer): boolean {
    const dom = (renderer as { domElement?: unknown }).domElement;
    const canvas =
      dom && typeof (dom as EventTarget).addEventListener === 'function'
        ? (dom as EventTarget)
        : undefined;
    if (canvas !== this.prewarmCanvas) {
      this.detachPrewarmContext();
      this.prewarmCanvas = canvas;
      canvas?.addEventListener('webglcontextlost', this.onPrewarmLost);
      canvas?.addEventListener('webglcontextrestored', this.onPrewarmRestored);
    }
    const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
    const glLost = Boolean(gl?.isContextLost?.());
    if (glLost) {
      if (!this.prewarmCtxLost || (this.prewarmLastGl !== undefined && gl !== this.prewarmLastGl)) {
        this.prewarmCtxGen += 1;
        this.clearPrewarm();
      }
      this.prewarmCtxLost = true;
      this.prewarmLastGl = gl;
      return true;
    }
    if (this.prewarmCtxLost || (this.prewarmLastGl !== undefined && gl !== this.prewarmLastGl)) {
      this.prewarmCtxLost = false;
      this.prewarmCtxGen += 1;
      this.clearPrewarm();
    }
    this.prewarmLastGl = gl;
    return false;
  }

  private drawWarmLayers(
    renderer: THREE.WebGLRenderer,
    warmScene: THREE.Scene,
    warmCam: THREE.Camera,
    warmRenderTarget: ReturnType<THREE.WebGLRenderer['getRenderTarget']>,
    warmToneMapping: THREE.ToneMapping,
    warmExposure: number,
  ): boolean {
    if (
      warmRenderTarget !== null &&
      resolveTargetFramebuffer(renderer, warmRenderTarget) === null
    ) {
      return false;
    }
    const precip = this.precipLayer;
    const splash = this.splashLayer;
    if (!precip || !splash) return false;
    const prevPrecipCount = precip.geometry.instanceCount;
    const prevSplashCount = splash.geometry.instanceCount;
    const prevPrecipColorWrite = precip.material.colorWrite;
    const prevPrecipDepthWrite = precip.material.depthWrite;
    const prevSplashColorWrite = splash.material.colorWrite;
    const prevSplashDepthWrite = splash.material.depthWrite;
    withRenderPassState(renderer, () => {
      const prevShadowAuto = renderer.shadowMap.autoUpdate;
      const prevShadowNeeds = renderer.shadowMap.needsUpdate;
      const prevShadowType = renderer.shadowMap.type;
      try {
        renderer.autoClear = false;
        renderer.shadowMap.autoUpdate = false;
        renderer.shadowMap.needsUpdate = false;
        if (prevShadowType === THREE.PCFSoftShadowMap) {
          renderer.shadowMap.type = THREE.PCFShadowMap;
        }
        renderer.toneMapping = warmToneMapping;
        renderer.toneMappingExposure = warmExposure;
        renderer.setRenderTarget(warmRenderTarget);
        precip.material.colorWrite = false;
        precip.material.depthWrite = false;
        splash.material.colorWrite = false;
        splash.material.depthWrite = false;
        precip.geometry.instanceCount = 1;
        splash.geometry.instanceCount = 1;
        renderer.render(warmScene, warmCam);
      } finally {
        precip.material.colorWrite = prevPrecipColorWrite;
        precip.material.depthWrite = prevPrecipDepthWrite;
        splash.material.colorWrite = prevSplashColorWrite;
        splash.material.depthWrite = prevSplashDepthWrite;
        precip.geometry.instanceCount = prevPrecipCount;
        splash.geometry.instanceCount = prevSplashCount;
        renderer.shadowMap.autoUpdate = prevShadowAuto;
        renderer.shadowMap.needsUpdate = prevShadowNeeds;
        renderer.shadowMap.type = prevShadowType;
      }
    });
    return true;
  }

  private weatherWarmKey(
    renderer: THREE.WebGLRenderer,
    sceneRoot: THREE.Scene | undefined,
    warmTarget: ReturnType<THREE.WebGLRenderer['getRenderTarget']>,
    warmTm: THREE.ToneMapping,
  ): string {
    const fogVariant = sceneRoot?.fog ? (sceneRoot.fog instanceof THREE.FogExp2 ? 2 : 1) : 0;
    const normShadowType =
      renderer.shadowMap.type === THREE.PCFSoftShadowMap
        ? THREE.PCFShadowMap
        : renderer.shadowMap.type;
    const shadowVariant = renderer.shadowMap.enabled ? normShadowType : -1;
    const revDepth = renderer.capabilities?.reversedDepthBuffer ? 1 : 0;
    const tmVariant = warmTarget ? 0 : warmTm;
    return `${this.prewarmCtxGen}|${fogVariant}|${warmTarget ? 1 : 0}|${tmVariant}|${shadowVariant}|${revDepth}`;
  }

  private settleWeatherPrewarm(
    renderer: THREE.WebGLRenderer,
    warmScene: THREE.Scene,
    warmCam: THREE.Camera,
    warmTarget: ReturnType<THREE.WebGLRenderer['getRenderTarget']>,
    warmTm: THREE.ToneMapping,
    warmExp: number,
    gen: number,
    ctxGen: number,
  ): void {
    try {
      const stale =
        this.disposed ||
        this.prewarmGen !== gen ||
        this.prewarmCtxGen !== ctxGen ||
        this.syncPrewarmContext(renderer);
      if (stale) return;
      if (
        !this.drawWarmLayers(renderer, warmScene, warmCam, warmTarget, warmTm, warmExp) &&
        this.prewarmGen === gen
      ) {
        this.clearPrewarm();
      }
    } catch (err) {
      if (this.prewarmGen === gen) this.clearPrewarm();
      throw err;
    } finally {
      warmScene.children.length = 0;
    }
  }

  prewarm(
    renderer: THREE.WebGLRenderer,
    camera?: THREE.Camera,
    targetScene?: THREE.Scene,
  ): Promise<void> {
    if (
      this.disposed ||
      this.syncPrewarmContext(renderer) ||
      typeof renderer.compile !== 'function'
    ) {
      return Promise.resolve();
    }
    let root: THREE.Object3D | null = targetScene ?? this.group.parent;
    while (root?.parent) root = root.parent;
    const sceneRoot = root && 'isScene' in root ? (root as THREE.Scene) : undefined;
    const warmTarget = renderer.getRenderTarget();
    const warmTm = renderer.toneMapping;
    const warmExp = renderer.toneMappingExposure;
    const key = this.weatherWarmKey(renderer, sceneRoot, warmTarget, warmTm);
    if (this.prewarmPromise && this.prewarmedRenderer === renderer && this.prewarmKey === key) {
      return this.prewarmPromise;
    }
    const gen = (this.prewarmGen += 1);
    const ctxGen = this.prewarmCtxGen;
    this.prewarmPromise = null;
    this.prewarmedRenderer = renderer;
    this.prewarmKey = key;
    this.createLayers();
    const warmScene = new THREE.Scene();
    const precipClone = new THREE.Mesh(this.precipLayer!.geometry, this.precipLayer!.material);
    const splashClone = new THREE.Mesh(this.splashLayer!.geometry, this.splashLayer!.material);
    precipClone.frustumCulled = splashClone.frustumCulled = false;
    warmScene.add(precipClone, splashClone);
    // Three keys even unlit particles on the light and shadow counts. Keep the
    // isolated draw on the live program without rendering any attached meshes.
    warmScene.fog = sceneRoot?.fog ?? null;
    sceneRoot?.traverseVisible((object) => {
      if (object instanceof THREE.Light) warmScene.add(object.clone(false));
    });
    const warmCam = camera ?? new THREE.PerspectiveCamera();
    const prevShadowType = renderer.shadowMap.type;
    if (prevShadowType === THREE.PCFSoftShadowMap) renderer.shadowMap.type = THREE.PCFShadowMap;
    let task: Promise<void>;
    try {
      task = compileWorldPass(renderer, warmScene, warmCam).then(
        () =>
          this.settleWeatherPrewarm(
            renderer,
            warmScene,
            warmCam,
            warmTarget,
            warmTm,
            warmExp,
            gen,
            ctxGen,
          ),
        (err: unknown) => {
          warmScene.children.length = 0;
          const wasCurrent = this.prewarmGen === gen;
          if (wasCurrent) this.clearPrewarm();
          const active =
            !this.disposed &&
            wasCurrent &&
            this.prewarmCtxGen === ctxGen &&
            !this.syncPrewarmContext(renderer);
          if (active) throw err;
        },
      );
    } finally {
      renderer.shadowMap.type = prevShadowType;
    }
    this.prewarmPromise = task;
    return task;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachPrewarmContext();
    this.prewarmLastGl = undefined;
    this.clearPrewarm();
    delete (this.group.userData as { __ashfoxWeatherPrewarm?: unknown }).__ashfoxWeatherPrewarm;
    this.unsubscribeBudget();
    this.budget.reserveWeather(0);
    for (const layer of [this.precipLayer, this.splashLayer]) {
      if (!layer) continue;
      layer.geometry.dispose();
      disposeWorldPassMaterial(layer.material);
    }
    this.precipLayer = undefined;
    this.splashLayer = undefined;
    this.occlusion.dispose();
    this.group.removeFromParent();
    this.group.clear();
  }

  private setLayerState(layer: WeatherLayer | undefined, intensity: number, count: number): void {
    if (!layer) return;
    layer.material.uniforms.uIntensity!.value = count > 0 ? intensity : 0;
    layer.geometry.instanceCount = count;
    layer.mesh.visible = count > 0;
  }

  private hideLayers(): void {
    this.budget.reserveWeather(0);
    this.setLayerState(this.precipLayer, 0, 0);
    this.setLayerState(this.splashLayer, 0, 0);
    this.shared.lampCount.value = 0;
    this.visibleParticles = this.visibleSplashes = this.drawCalls = 0;
  }

  private syncNearbyLamps(camera: THREE.Camera | undefined, kind: WorldPrecipKind): void {
    if (kind !== 'rain') {
      this.shared.lampCount.value = 0;
      return;
    }
    const posArr = this.shared.lampPos.value;
    const colArr = this.shared.lampColor.value;
    const distArr = this.lampDistScratch;
    let count = 0;
    let searchRoot: THREE.Object3D | null = this.group.parent;
    while (searchRoot?.parent) searchRoot = searchRoot.parent;
    if (!searchRoot) {
      this.shared.lampCount.value = 0;
      return;
    }
    const cx = camera ? camera.matrixWorld.elements[12]! : 0;
    const cy = camera ? camera.matrixWorld.elements[13]! : 0;
    const cz = camera ? camera.matrixWorld.elements[14]! : 0;
    searchRoot.traverseVisible((obj) => {
      const pl = obj as THREE.PointLight;
      if (!pl.isPointLight || pl.intensity <= 0.05) return;
      this.lampPosScratch.setFromMatrixPosition(pl.matrixWorld);
      const dx = this.lampPosScratch.x - cx;
      const dy = this.lampPosScratch.y - cy;
      const dz = this.lampPosScratch.z - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > 2500) return;
      if (count < WEATHER_MAX_LAMPS) {
        posArr[count]!.copy(this.lampPosScratch);
        colArr[count]!.set(
          pl.color.r * pl.intensity,
          pl.color.g * pl.intensity,
          pl.color.b * pl.intensity,
        );
        distArr[count] = d2;
        count += 1;
        return;
      }
      let worst = 0;
      for (let i = 1; i < WEATHER_MAX_LAMPS; i += 1) {
        if (distArr[i]! > distArr[worst]!) worst = i;
      }
      if (d2 < distArr[worst]!) {
        posArr[worst]!.copy(this.lampPosScratch);
        colArr[worst]!.set(
          pl.color.r * pl.intensity,
          pl.color.g * pl.intensity,
          pl.color.b * pl.intensity,
        );
        distArr[worst] = d2;
      }
    });
    this.shared.lampCount.value = count;
  }

  private worldToLocalPoint(wx: number, wy: number, wz: number, out: THREE.Vector3): THREE.Vector3 {
    refreshWorldTransform(this.group);
    this.invGroupScratch.copy(this.group.matrixWorld).invert();
    return out.set(wx, wy, wz).applyMatrix4(this.invGroupScratch);
  }

  private syncVolumeAndOcclusion(camera?: THREE.Camera): void {
    const local = camera
      ? (refreshWorldTransform(camera),
        this.worldToLocalPoint(
          camera.matrixWorld.elements[12]!,
          camera.matrixWorld.elements[13]!,
          camera.matrixWorld.elements[14]!,
          this.localScratch,
        ))
      : this.localScratch.set(0, 0, 0);
    this.shared.volumeOrigin.value.set(
      local.x - WEATHER_VOLUME.width * 0.5,
      local.y - WEATHER_VOLUME.belowCamera,
      local.z - WEATHER_VOLUME.width * 0.5,
    );
    if (this.occlusion.update(local.x, local.z) || !this.shared.occlusionMap.value) {
      this.shared.occlusionMap.value = this.occlusion.getTexture() ?? null;
      this.shared.occlusionBounds.value.set(
        this.occlusion.getOriginX(),
        this.occlusion.getOriginZ(),
        1 / this.occlusion.getSpanM(),
        0,
      );
      const [hMin, hSpan] = this.occlusion.getHeightRange();
      this.shared.occlusionRange.value.set(hMin, hSpan);
    }
  }

  private createLayers(): void {
    if (!this.precipLayer) {
      this.precipLayer = createWeatherLayer('ashfoxWorldWeather_precip', this.shared, 0);
    }
    if (!this.splashLayer) {
      this.splashLayer = createWeatherLayer('ashfoxWorldWeather_splashes', this.shared, 2);
      const su = this.splashLayer.material.uniforms;
      (su.uSize!.value as THREE.Vector2).set(
        WEATHER_TUNING.splashWidth * 0.72,
        WEATHER_TUNING.splashHeight * 0.72,
      );
      (su.uColor!.value as THREE.Color).set(WEATHER_TUNING.splashColorHex);
      su.uAlpha!.value = WEATHER_TUNING.splashAlpha * 0.55;
    }
  }

  private ensureLayers(): void {
    this.createLayers();
    if (this.precipLayer!.mesh.parent !== this.group) this.group.add(this.precipLayer!.mesh);
    if (this.splashLayer!.mesh.parent !== this.group) this.group.add(this.splashLayer!.mesh);
  }

  private applyPrecipPreset(kind: Exclude<WorldPrecipKind, 'none'>): void {
    const w = WEATHER_TUNING;
    const preset = this.effects[kind] ?? undefined;
    const u = this.precipLayer!.material.uniforms;
    const isRain = kind === 'rain';
    u.uSoftFade!.value = preset?.softFade ?? w.defaultSoftFade;
    u.uMode!.value = isRain ? 0 : 1;
    const fallFallback = isRain ? w.rainFallSpeed : w.snowFallSpeed;
    const maxBuoyancy = isRain ? w.rainMaxBuoyancy : w.snowMaxBuoyancy;
    u.uFallSpeed!.value = preset ? Math.min(maxBuoyancy, preset.buoyancy) : fallFallback;
    u.uWindCoupling!.value =
      preset?.windCoupling ?? (isRain ? w.rainWindCoupling : w.snowWindCoupling);
    u.uCurlStrength!.value =
      preset?.curlStrength ?? (isRain ? w.rainCurlStrength : w.snowCurlStrength);
    const size = u.uSize!.value as THREE.Vector2;
    if (isRain) size.set(0.011, 0.72);
    else size.set(preset?.sizeStart ?? w.snowSize, preset?.sizeStart ?? w.snowSize);
    (u.uColor!.value as THREE.Color).set(
      preset?.colorStart ?? (isRain ? w.rainColorHex : w.snowColorHex),
    );
    const alphaFallback = isRain ? w.rainAlpha : w.snowAlpha;
    const alpha = preset?.alphaStart ?? alphaFallback;
    u.uAlpha!.value = isRain && alpha > 0 ? Math.min(0.42, Math.max(0.24, alpha * 0.72)) : alpha;
  }

  private syncLayers(kind: Exclude<WorldPrecipKind, 'none'>, intensity: number): void {
    const total = this.budget.reserveWeather(
      Math.max(1, Math.round(this.budget.weatherMax * intensity)),
    );
    if (total <= 0) {
      this.hideLayers();
      return;
    }
    this.ensureLayers();
    if (this.appliedKind !== kind) {
      this.applyPrecipPreset(kind);
      this.appliedKind = kind;
    }
    const isRain = kind === 'rain';
    const splashCount =
      isRain && this.occlusion.isAllocated()
        ? Math.min(
            WORLD_AMBIENT_TUNING.splashMaxCount,
            Math.max(0, Math.floor(total * WORLD_AMBIENT_TUNING.splashShare)),
          )
        : 0;
    const precipCount = Math.max(1, total - splashCount);
    this.setLayerState(this.precipLayer!, intensity, precipCount);
    this.setLayerState(this.splashLayer, intensity, splashCount);
    this.visibleParticles = precipCount + splashCount;
    this.visibleSplashes = splashCount;
    this.drawCalls = splashCount > 0 ? 2 : 1;
  }
}

/** Camera-local rain/snow precipitation VFX with lazy top-down occlusion and splashes. */
export function createWorldWeatherController(
  parent: THREE.Object3D,
  options: AshfoxWorldWeatherOptions,
) {
  return new WorldWeatherRuntime(parent, options);
}
