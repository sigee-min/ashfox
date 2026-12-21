import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { environment } from '../../../packages/library/sdk/spec/ambient';
import { atmosphereFromLook } from '../../../packages/library/sdk/spec/lookAtmosphere';
import { puddleTargetFor } from '../../../packages/library/sdk/spec/wetness';
import { setWorldCamera, setWorldQuality } from '../../library/sdk/three/core/worldIntent';
import {
  computeWorldFrustumPlanes,
  createAshfoxRuntime,
  type AshfoxRuntime,
  type AshfoxWorldHandle,
  type AshfoxWorldStateMeta,
} from '../../../packages/library/sdk/three/adapters/v185';
import { captureWorldState } from './captureStages';
import { attachMeshoptDecoder } from './meshoptDecoder';
import type { WorldObservationLook, WorldObservationPayload } from './observation/contract';
import { LookPostOutput, type LookPostRenderOptions } from './lookPost';

const createWorldRenderer = (
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
): THREE.WebGLRenderer => {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
    alpha: true,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  // Linear HDR scene pass; LookPostOutput applies AgX tone mapping and sRGB encode exactly once.
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  return renderer;
};

const createWorldGlbLoader = (): GLTFLoader => {
  const loader = new GLTFLoader();
  loader.setCrossOrigin('anonymous');
  if (typeof location !== 'undefined' && location.protocol === 'about:') {
    loader.register((parser) => {
      parser.textureLoader = new THREE.ImageBitmapLoader(parser.options.manager).setOptions({
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
      });
      return { name: 'ashfox_about_blank_textures' };
    });
  }
  return loader;
};

const buildObservationCamera = (
  worldRoot: THREE.Object3D,
  payload: WorldObservationPayload,
  aspect: number,
): THREE.PerspectiveCamera => {
  const frustum = computeWorldFrustumPlanes(worldRoot);
  const camera = new THREE.PerspectiveCamera(
    payload.resolvedCamera.fov,
    aspect,
    frustum.near,
    frustum.far,
  );
  camera.position.set(payload.camPos[0], payload.camPos[1], payload.camPos[2]);
  camera.lookAt(payload.lookAt[0], payload.lookAt[1], payload.lookAt[2]);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return camera;
};

// Three carries the last explicit material precision into subsequent program
// lookups. A mediump post pass must not change the next still's world shaders.
const pinWorldPrecision = (root: THREE.Object3D): void => {
  const pin = (material: THREE.Material) => {
    material.precision ??= 'highp';
  };
  root.traverse((object) => {
    if (!('material' in object)) return;
    const { material } = object;
    if (Array.isArray(material)) material.forEach(pin);
    else if (material instanceof THREE.Material) pin(material);
  });
};

type WorldPreparedHook = (frame: {
  readonly worldRoot: THREE.Group;
  readonly lifeGroup: THREE.Group;
  readonly weatherGroup?: THREE.Group;
  readonly world: AshfoxWorldHandle;
}) => void;

interface CaptureHooks {
  readonly onPrepared?: WorldPreparedHook;
  readonly post?: Pick<
    LookPostRenderOptions,
    | 'passes'
    | 'debugView'
    | 'cameraCut'
    | 'historyValid'
    | 'exposureMode'
    | 'autoExposure'
    | 'taa'
    | 'dtSeconds'
    | 'invalidHistory'
    | 'windTime'
    | 'waveTime'
  >;
}

interface WorldRenderHost {
  readonly quality: WorldObservationLook['quality'];
  readonly scene: THREE.Scene;
  readonly renderer: THREE.WebGLRenderer;
  readonly runtime: AshfoxRuntime;
  readonly output: LookPostOutput;
}

const structureKey = (payload: WorldObservationPayload): string =>
  JSON.stringify(Object.entries(payload.structures ?? {}).sort(([a], [b]) => a.localeCompare(b)));

const withObservationWeather = (
  presets: AshfoxWorldStateMeta['weatherPresets'],
): AshfoxWorldStateMeta['weatherPresets'] => {
  const existing = new Set(presets.map((p) => p.preset));
  const extra = Object.values(environment.profiles).filter((p) => !existing.has(p.preset));
  return extra.length ? [...presets, ...extra] : presets;
};

class ObservationWorld {
  private activeLook?: string;
  private readonly originalMeta: Readonly<Record<string, unknown>>;
  private activeState?: AshfoxWorldStateMeta;
  private attached = false;
  private lastShadowView?: string;
  private readonly staticShadows: boolean;

  constructor(
    readonly manifestUrl: string,
    readonly structuresKey: string,
    private readonly host: WorldRenderHost,
    private readonly handle: AshfoxWorldHandle,
  ) {
    const meta = (handle?.root?.userData as { worldMeta?: Record<string, unknown> } | undefined)
      ?.worldMeta;
    if (!meta || typeof meta !== 'object') {
      throw new Error(`World manifest ${manifestUrl} produced invalid root worldMeta`);
    }
    this.originalMeta = meta;
    this.activeState = handle.manifest.worldState;
    const life = this.activeState?.life;
    this.staticShadows =
      !life?.residents.length && !life?.animals.length && !life?.vehicles?.length;
  }

  static async load(
    host: WorldRenderHost,
    payload: WorldObservationPayload,
  ): Promise<ObservationWorld> {
    const handle = await host.runtime.loadWorld(payload.manifestUrl, {
      quality: host.quality,
      structures: payload.structures,
      enableAtmosphere: false,
      streamSidecars: true,
    });
    try {
      await Promise.all(handle.manifest.chunks.map((c) => handle.loadChunk(c.cx, c.cz)));
      return new ObservationWorld(payload.manifestUrl, structureKey(payload), host, handle);
    } catch (error) {
      handle.dispose();
      throw error;
    }
  }

  private selectLook(payload: WorldObservationPayload): boolean {
    const look = payload.resolvedLook;
    const key = JSON.stringify(look);
    if (this.activeLook === key) return false;
    this.activeLook = key;
    const baseState = this.handle.manifest.worldState;
    const staged = baseState && captureWorldState(baseState, look);
    this.activeState = staged && {
      ...staged,
      weatherPresets: withObservationWeather(staged.weatherPresets),
    };
    this.handle.root.userData.worldMeta = {
      ...this.originalMeta,
      atmosphere: atmosphereFromLook(look),
      worldState: this.activeState,
    };
    this.lastShadowView = undefined;
    if (this.attached) this.handle.atmosphere?.resetStage();
    return true;
  }

  private applyStageAndWeather(payload: WorldObservationPayload, lookChanged: boolean): string {
    const targetStage = payload.stage ?? this.activeState?.defaultStage ?? '';
    if (targetStage) {
      const stage = this.handle.setTimeStage(targetStage);
      if (lookChanged && stage) this.handle.atmosphere?.setStage(stage, { bake: true });
    }
    const { look } = payload;
    this.handle.setWeather(look.weather);
    this.handle.setWetness({
      surfaceWetness: look.wetness,
      rainIntensity: look.rain,
      puddleCoverage: puddleTargetFor(look.wetness),
    });
    return targetStage;
  }

  async render(
    payload: WorldObservationPayload,
    aspect: number,
    hooks?: CaptureHooks,
  ): Promise<void> {
    const onPrepared = hooks?.onPrepared;
    const { renderer, output } = this.host;
    const lookChanged = this.selectLook(payload);
    const camera = buildObservationCamera(this.handle.root, payload, aspect);
    this.handle.setCamera(payload.resolvedCamera);
    setWorldCamera(this.handle.root, payload.resolvedCamera, camera, payload.lookAt);
    const first = !this.attached;
    if (first) {
      this.handle.attachAtmosphere(renderer, camera);
      this.attached = true;
    }
    const stageName = this.applyStageAndWeather(payload, lookChanged);
    this.handle.updateStill(camera, 1);
    await this.handle.producers?.whenGiSettled(this.host.scene);
    const lifeGroup =
      (this.handle.root.getObjectByName('ashfoxWorldLife') as THREE.Group | undefined) ??
      new THREE.Group();
    const weatherGroup = this.handle.weather?.group;
    const prevLifeVis = lifeGroup.visible;
    const prevWeatherVis = weatherGroup?.visible;
    try {
      onPrepared?.({ worldRoot: this.handle.root, lifeGroup, weatherGroup, world: this.handle });
      if (first || onPrepared) pinWorldPrecision(this.handle.root);
      const shadowView = JSON.stringify([
        camera.matrixWorld.elements,
        camera.projectionMatrix.elements,
        stageName,
      ]);
      const viewChanged = shadowView !== this.lastShadowView;
      renderer.shadowMap.autoUpdate = Boolean(onPrepared) || !this.staticShadows || viewChanged;
      const wet = this.handle.getWetness();
      const waterEnv = this.handle.atmosphere?.getWaterEnv();
      const sky = payload.resolvedLook.sky;
      const envHorizon = waterEnv
        ? waterEnv.horizonColor.clone()
        : new THREE.Color(
            sky.horizonRgb[0] / 255,
            sky.horizonRgb[1] / 255,
            sky.horizonRgb[2] / 255,
          ).convertSRGBToLinear();
      const envZenith = waterEnv
        ? waterEnv.skyColor.clone()
        : new THREE.Color(
            sky.zenithRgb[0] / 255,
            sky.zenithRgb[1] / 255,
            sky.zenithRgb[2] / 255,
          ).convertSRGBToLinear();
      const exposureEv = Math.log2(Math.max(renderer.toneMappingExposure, 1e-4));
      output.render(camera, {
        transparent: Boolean(payload.transparent),
        exposureEv,
        worldKey: this.manifestUrl,
        surfaceWetness: wet.surfaceWetness,
        puddleCoverage: wet.puddleCoverage,
        rainIntensity: wet.rainIntensity,
        rippleTime: waterEnv?.rippleTime ?? 0,
        envHorizon,
        envZenith,
        envStorm: waterEnv?.cloudStorm ?? 0,
        envCloudCover: waterEnv?.cloudCoverage ?? 0,
        envDaylight: waterEnv?.daylight ?? 1,
        cameraCut: viewChanged,
        producers: this.handle.producers,
        ...hooks?.post,
      });
      this.lastShadowView = shadowView;
    } finally {
      lifeGroup.visible = prevLifeVis;
      if (weatherGroup && prevWeatherVis !== undefined) weatherGroup.visible = prevWeatherVis;
      renderer.shadowMap.autoUpdate = true;
    }
  }

  dispose(): void {
    this.handle.dispose();
  }
}

/** Owns WebGL resources for consecutive captures; the tier and asset URLs identify a scope. */
export class WorldObservationRenderer {
  private readonly canvas = document.createElement('canvas');
  private readonly loader = createWorldGlbLoader();
  private readonly renderer: THREE.WebGLRenderer;
  private host?: WorldRenderHost;
  private world?: ObservationWorld;

  constructor(width: number, height: number) {
    this.renderer = createWorldRenderer(this.canvas, width, height);
  }

  private setQuality(quality: WorldObservationLook['quality']): WorldRenderHost {
    if (this.host?.quality === quality) return this.host;
    this.releaseHost();
    const scene = new THREE.Scene();
    const runtime = createAshfoxRuntime({
      scene,
      renderer: this.renderer,
      quality,
      loader: this.loader,
      fetchFn: fetch,
    });
    const output = new LookPostOutput(this.renderer, scene, quality);
    this.host = { quality, scene, renderer: this.renderer, runtime, output };
    return this.host;
  }

  async capture(
    payload: WorldObservationPayload,
    width: number,
    height: number,
    options?: CaptureHooks,
  ): Promise<{ readonly mime: 'image/png'; readonly data: string }> {
    try {
      if (this.canvas.width !== width || this.canvas.height !== height)
        this.renderer.setSize(width, height, false);
      const host = setWorldQuality(payload.look.quality, (tier) => this.setQuality(tier));
      if (
        this.world?.manifestUrl !== payload.manifestUrl ||
        this.world.structuresKey !== structureKey(payload)
      ) {
        this.releaseWorld();
        await attachMeshoptDecoder(this.loader);
        this.world = await ObservationWorld.load(host, payload);
      }
      await this.world.render(payload, width / height, options);
      return {
        mime: 'image/png',
        data: this.canvas.toDataURL('image/png').split(',')[1]!,
      };
    } catch (error) {
      this.releaseHost();
      throw error;
    }
  }

  private releaseWorld(): void {
    if (!this.host || !this.world) return;
    this.world.dispose();
    this.world = undefined;
    this.host.scene.userData = {};
  }

  private releaseHost(): void {
    if (!this.host) return;
    this.releaseWorld();
    this.host.output.dispose();
    this.host.runtime.dispose();
    this.host = undefined;
  }

  dispose(): void {
    this.releaseHost();
    this.renderer.dispose();
  }
}
