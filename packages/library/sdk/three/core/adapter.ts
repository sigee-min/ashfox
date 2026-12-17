import type * as THREE from 'three';
import type { CSM } from 'three/examples/jsm/csm/CSM.js';
import type { GLTF, GLTFLoaderPlugin, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { AmbientTuningSpec } from '../../spec/ambient';
import type { LookQualitySpec } from '../../spec/look';
import type { ThreeVersionAdapter } from '../../spec/runtime';
import type { WaterTuningSpec } from '../../spec/water';
import type { WorldLightBakeSpec } from '../../spec/worldManifest';

/** Capacity of the per-world terrain surface layer table uniform (`uAshfoxSurfaceLayers`). */
export const MAX_ASHFOX_SURFACE_LAYERS = 255;
/** Fixed number of canonical surface optical classes in `SURFACE_CLASSES`. */
export const ASHFOX_SURFACE_CLASS_COUNT = 10;

/** Cascaded shadow map controller of the bound revision. */
export type ThreeCsm = CSM;
/** glTF parser and loader plugin shapes of the bound revision. */
export type ThreeGltfParser = GLTFParser;
export type ThreeGltfLoaderPlugin = GLTFLoaderPlugin;

export interface AshfoxGltfLoaderLike {
  loadAsync(url: string): Promise<GLTF>;
  setMeshoptDecoder?(decoder: unknown): unknown;
  register?(plugin: (parser: GLTFParser) => GLTFLoaderPlugin): unknown;
}

/** Shader program hooks a Three.js material carries (`onBeforeCompile` / program cache key). */
export interface ThreeProgramHook {
  readonly compile?: THREE.Material['onBeforeCompile'];
  readonly cacheKey?: THREE.Material['customProgramCacheKey'];
}

export type ThreePointShadowCaster = THREE.Mesh | THREE.Line | THREE.Points;

/** Point-cube face submission, isolated from the revision's all-faces shadow pass. */
export interface ThreePointShadowRenderer {
  prepareCube(renderer: THREE.WebGLRenderer, light: THREE.PointLight): void;
  releaseCube(light: THREE.PointLight): void;
  renderStaticFace(
    renderer: THREE.WebGLRenderer,
    light: THREE.PointLight,
    face: number,
    casters: readonly ThreePointShadowCaster[],
    camera: THREE.Camera,
  ): void;
  copyStaticFace(renderer: THREE.WebGLRenderer, light: THREE.PointLight, face: number): boolean;
  renderDynamicFace(
    renderer: THREE.WebGLRenderer,
    light: THREE.PointLight,
    face: number,
    casters: readonly ThreePointShadowCaster[],
    camera: THREE.Camera,
    clearFirst?: boolean,
  ): void;
  dispose(): void;
}

/** Renderer, render-target and texture-encoding primitives of one Three.js revision. */
export interface ThreeRendererBridge {
  readonly halfFloatType: THREE.TextureDataType;
  createPointShadowRenderer(): ThreePointShadowRenderer;
  selectHdrSamples(renderer: THREE.WebGLRenderer, requested: number): number;
  createHdrTarget(w: number, h: number, samples?: number): THREE.WebGLRenderTarget;
  drawResolvedColor(
    renderer: THREE.WebGLRenderer,
    target: THREE.WebGLRenderTarget,
    scene: THREE.Scene,
    camera: THREE.Camera,
    sampledDepth: THREE.DepthTexture,
  ): void;
  blitTargets(
    renderer: THREE.WebGLRenderer,
    src: THREE.WebGLRenderTarget,
    dst: THREE.WebGLRenderTarget,
  ): void;
  setColorSpace(texture: THREE.Texture, srgb: boolean): void;
}

/** Reusable sky-environment cubemap + PMREM baker owned by one atmosphere instance. */
export interface ThreeSkyEnvironmentBaker {
  bake(scene: THREE.Scene): THREE.WebGLRenderTarget;
  dispose(): void;
}

/** Material program hooks, environment prefiltering, cascaded shadows and array textures. */
export interface ThreeMaterialHookBridge {
  read(material: THREE.Material): ThreeProgramHook;
  readDefaults(): ThreeProgramHook;
  install(material: THREE.Material, hook: ThreeProgramHook): void;
  createSkyEnvironmentBaker(renderer: THREE.WebGLRenderer): ThreeSkyEnvironmentBaker;
  createCsm(params: ConstructorParameters<typeof CSM>[0]): CSM;
  createArrayTexture(data: Uint8Array, size: number, layers: number): THREE.DataArrayTexture;
}

/** glTF loader construction with the revision's mesh-compression decoder wired in. */
export interface ThreeLoaderBridge {
  createGltfLoader(): AshfoxGltfLoaderLike;
  attachMeshopt(loader: AshfoxGltfLoaderLike, allowWorkers?: boolean): void;
}

/** Vertex/fragment program pair a shader patch returns. */
export interface ThreeShaderSources {
  readonly vertexShader: string;
  readonly fragmentShader: string;
}

/** Aerial-perspective and global wetness chunks spliced into lit world materials. */
export interface ThreeAerialChunks {
  readonly vertPars: string;
  readonly vertBody: string;
  readonly fragPars: string;
  readonly wetnessBody: string;
  readonly lightsBody: string;
  readonly fragBody: string;
}

/** Flora sway, distance fade and foliage lighting chunks. */
export interface ThreeFloraChunks {
  readonly vertPars: string;
  readonly vertBody: string;
  readonly fadeVertPars: string;
  readonly fadeVertBody: string;
  readonly fadeFragPars: string;
  readonly fadeFragBody: string;
  readonly foliageNormFrag: string;
  readonly foliageSssFragPars: string;
  readonly foliageSssFragBody: string;
}

/** CSM PCSS filter and baked `_LIGHT_ST` irradiance/block-light chunks. */
export interface ThreeShadowBakeChunks {
  readonly pcssPars: string;
  readonly bakeVertPars: string;
  readonly bakeVertBody: string;
  readonly bakeFragPars: string;
  readonly bakeFragBody: string;
}

/** GLSL program sources, parsed chunks and tuning headers in the revision's shader dialect. */
export interface ThreeShaderBridge {
  readonly crowdSkin: string;
  readonly ssrDepth: string;
  readonly ssrTrace: string;
  readonly worldGradeVert: string;
  readonly worldGradeFrag: string;
  readonly worldGtaoFrag: string;
  readonly worldBloomFrag: string;
  readonly worldExposureMeter: string;
  readonly worldExposureAdapt: string;
  readonly worldDofDepth: string;
  readonly worldDofFocus: string;
  readonly worldDofLens: string;
  readonly worldDofSetup: string;
  readonly worldDofGather: string;
  readonly worldDofComposite: string;
  readonly worldVolumeFrag: string;
  readonly worldSkyVert: string;
  readonly worldSkyFrag: string;
  readonly worldWaterVert: string;
  readonly worldWaterFrag: string;
  readonly effectVert: string;
  readonly effectFrag: string;
  readonly worldParticlesVert: string;
  readonly worldParticlesFrag: string;
  readonly worldWeatherVert: string;
  readonly worldWeatherFrag: string;
  readonly aerial: ThreeAerialChunks;
  readonly flora: ThreeFloraChunks;
  readonly shadowBake: ThreeShadowBakeChunks;
  waterHeader(water: WaterTuningSpec): string;
  gradeHeader(water: WaterTuningSpec): string;
  particlesHeader(ambient: AmbientTuningSpec): string;
  lightBakeHeader(bake?: WorldLightBakeSpec): string;
  patchScatterGrid(
    shader: THREE.WebGLProgramParametersWithUniforms,
    grid: {
      source: readonly [number, number];
      packed: readonly [number, number];
      slots: readonly number[];
    },
  ): void;
  patchAtlasPom(
    vertexShader: string,
    fragmentShader: string,
    water: WaterTuningSpec,
    quality: LookQualitySpec,
    layers?: number,
  ): ThreeShaderSources;
  patchTerrainArray(
    vertexShader: string,
    fragmentShader: string,
    water?: WaterTuningSpec,
    quality?: LookQualitySpec,
  ): ThreeShaderSources;
}

export type ThreeRuntimeAdapter = ThreeVersionAdapter<
  ThreeRendererBridge,
  ThreeMaterialHookBridge,
  ThreeLoaderBridge,
  ThreeShaderBridge
>;

let boundThreeAdapter: ThreeRuntimeAdapter | null = null;

/** Binds the Layer 3 revision adapter the version-agnostic runtime resolves primitives through. */
export function bindThreeAdapter(adapter: ThreeRuntimeAdapter): void {
  boundThreeAdapter = adapter;
}

/** The bound revision adapter; fails closed when the runtime is loaded without one. */
export function threeAdapter(): ThreeRuntimeAdapter {
  if (!boundThreeAdapter) {
    throw new Error(
      'Ashfox Three.js runtime has no version adapter bound; load it through packages/library/sdk/three/adapters/<revision>/index.ts.',
    );
  }
  return boundThreeAdapter;
}
