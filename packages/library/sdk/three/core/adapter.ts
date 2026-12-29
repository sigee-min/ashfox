import type { ArtDirectionMaterialSpec } from '../../spec/artDirection';
import type { SurfaceFamily } from '../../spec/surface';
import * as THREE from 'three';
import type { CSM } from 'three/examples/jsm/csm/CSM.js';
import type { GLTF, GLTFLoaderPlugin, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { AmbientTuningSpec } from '../../spec/ambient';
import type { LookQualitySpec } from '../../spec/look';
import type { WaterTuningSpec } from '../../spec/water';
import type { WorldLightBakeSpec } from '../../spec/lightBake';

export let sdkModuleBaseUrl =
  typeof document !== 'undefined' && (document.currentScript as HTMLScriptElement | null)?.src
    ? (document.currentScript as HTMLScriptElement).src
    : '';

/** Sets the SDK module base URL for the sibling voxel module and Basis transcoder. */
export const setThreeModuleBaseUrl = (url: string): void => {
  if (url) sdkModuleBaseUrl = url;
};

/** Capacity of the per-world terrain surface layer table uniform (`uAshfoxSurfaceLayers`). */
export const MAX_ASHFOX_SURFACE_LAYERS = 255;

/** Cascaded shadow map controller of the bound revision. */
export type ThreeCsm = CSM;
/** glTF result, parser and loader plugin shapes of the bound revision. */
export type ThreeGltf = GLTF;
export type ThreeGltfParser = GLTFParser;
export type ThreeGltfLoaderPlugin = GLTFLoaderPlugin;

/** Per-load options passed explicitly to GLB loaders without overloading Three's `onProgress` slot. */
export interface AshfoxGlbLoadOptions {
  readonly signal?: AbortSignal;
  readonly skipTextureUrls?: readonly string[];
}

export interface AshfoxGltfLoaderLike {
  loadAsync(url: string): Promise<GLTF>;
  loadScopedAsync?(url: string, opts?: AshfoxGlbLoadOptions): Promise<GLTF>;
  parseAsync?(data: ArrayBuffer | string, path: string): Promise<GLTF>;
  manager?: THREE.LoadingManager;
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
  /** Starts the programs that the face passes of a prepared cube ask for, without drawing. */
  compileCasters(
    renderer: THREE.WebGLRenderer,
    light: THREE.PointLight,
    casters: readonly ThreePointShadowCaster[],
    camera: THREE.Camera,
  ): Set<THREE.Material> | undefined;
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

/** Renderer and texture-encoding primitives of one Three.js revision. */
export interface ThreeRendererBridge {
  readonly halfFloatType: THREE.TextureDataType;
  createPointShadowRenderer(): ThreePointShadowRenderer;
  setColorSpace(texture: THREE.Texture, srgb: boolean): void;
}

/** Reusable sky-environment cubemap + PMREM baker owned by one atmosphere instance. */
export interface ThreeSkyEnvironmentBaker {
  prepare(): THREE.Material[];
  bake(scene: THREE.Scene): THREE.WebGLRenderTarget;
  dispose(): void;
}

export type TerrainAtlasImageSource =
  | TexImageSource
  | {
      readonly data: ArrayBufferView;
      readonly width: number;
      readonly height: number;
    };

export interface TerrainArrayUploadSpec {
  readonly source: TerrainAtlasImageSource;
  readonly srcWidth: number;
  readonly srcHeight: number;
  readonly cols: number;
  readonly rows: number;
  readonly tilePx: number;
  readonly layerCount: number;
  readonly srgb: boolean;
  readonly flipY: boolean;
  readonly premultiplyAlpha: boolean;
  readonly unpackAlignment: number;
  readonly version: string;
}

export interface ThreeArrayTextureHandle {
  readonly texture: THREE.DataArrayTexture;
  upload(renderer: THREE.WebGLRenderer, spec: TerrainArrayUploadSpec): boolean;
  isUploaded(renderer: THREE.WebGLRenderer): boolean;
  dispose(): void;
}

/** Material program hooks, environment prefiltering, cascaded shadows and array textures. */
export interface ThreeMaterialHookBridge {
  voxelPane(material: ArtDirectionMaterialSpec): THREE.Material;
  bindPaint(material: THREE.Material): void;
  read(material: THREE.Material): ThreeProgramHook;
  readDefaults(): ThreeProgramHook;
  install(material: THREE.Material, hook: ThreeProgramHook): void;
  createSkyEnvironmentBaker(renderer: THREE.WebGLRenderer): ThreeSkyEnvironmentBaker;
  createCsm(params: ConstructorParameters<typeof CSM>[0]): CSM;
  createArrayTexture(size: number, layers: number, srgb: boolean): ThreeArrayTextureHandle;
}

/** Where the Basis transcoder is, if not beside the SDK module, and how many workers run it. */
export interface ThreeKtx2Transcoder {
  readonly jsUrl?: string;
  readonly wasmUrl?: string;
  readonly maxWorkers?: number;
}

/** Turns KTX2 files into textures in a block format of the GPU, on its own workers. */
export interface ThreeKtx2Reader {
  /** `layers` makes an array texture of that depth, one layer included. */
  read(
    bytes: Uint8Array,
    as: { readonly srgb: boolean; readonly layers?: number },
  ): Promise<THREE.CompressedTexture>;
  dispose(): void;
}

/** glTF loader construction with the revision's decoders wired in. */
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
  readonly waterMedium: string;
  readonly surfaceFilm: string;
  readonly vertPars: string;
  readonly vertBody: string;
  readonly fragPars: string;
  readonly weather: string;
  readonly weatherPars: string;
  closeWorldSurface(source: string): string;
  readonly lightsBody: string;
  readonly fragBody: string;
}

/** Flora sway, distance fade and foliage lighting chunks. */
export interface ThreeFloraChunks {
  patchMap(shader: THREE.WebGLProgramParametersWithUniforms): void;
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
    families?: readonly SurfaceFamily[],
  ): ThreeShaderSources;
  patchTerrainArray(
    vertexShader: string,
    fragmentShader: string,
    water?: WaterTuningSpec,
    quality?: LookQualitySpec,
    families?: readonly SurfaceFamily[],
  ): ThreeShaderSources;
}

/** Shader dialect of the Three.js material programs. */
export type AshfoxShaderDialect = 'glsl';

/** Uniform payload for Three.js shader hooks. */
export type AshfoxUniformValue = number | readonly number[];

/** Renderer uniforms for Three.js material hooks. */
export interface AshfoxRendererAdapter {
  readonly dialect: AshfoxShaderDialect;
  setGlobalUniform(name: string, value: AshfoxUniformValue): void;
}

/** Splices shader-core modules into engine materials without owning engine I/O. */
export interface AshfoxMaterialHookAdapter<TMaterial> {
  attach(material: TMaterial, modules: readonly string[]): TMaterial;
  detach(material: TMaterial): void;
}

/**
 * Revision bridge a Layer 3 Three.js adapter (`packages/library/sdk/three/adapters/v<rev>/`) implements.
 * The version-agnostic Layer 2 runtime (`packages/library/sdk/three/core/`) reaches renderer, material
 * hook, loader and shader-dialect primitives only through this surface, so a Three.js revision
 * bump replaces one adapter instead of touching the runtime.
 */
export interface ThreeVersionAdapter<TRenderer, TMaterialHooks, TLoader, TShaders> {
  readonly revision: number;
  /** Distinct Three.js layer indices reserved by the host before creating any worlds. */
  readonly layers: {
    readonly water: number;
    readonly motion: number;
    readonly continuation: number;
  };
  readonly dialect: AshfoxShaderDialect;
  readonly renderer: TRenderer;
  readonly materialHooks: TMaterialHooks;
  readonly loader: TLoader;
  readonly shaders: TShaders;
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
  if (String(adapter.revision) !== THREE.REVISION) {
    throw new Error(
      `Unsupported Three.js revision ${THREE.REVISION} for adapter r${adapter.revision}`,
    );
  }
  if (adapter.dialect !== 'glsl') {
    throw new Error(`Unsupported Three.js shader dialect ${adapter.dialect}`);
  }
  const layers = Object.freeze({ ...adapter.layers });
  const indices = [layers.water, layers.motion, layers.continuation];
  if (
    indices.some((n) => !Number.isInteger(n) || n < 1 || n > 31) ||
    new Set(indices).size !== indices.length
  ) {
    throw new Error('Three.js water, motion and continuation require distinct layers from 1 to 31');
  }
  boundThreeAdapter = Object.freeze({ ...adapter, layers });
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

/** Runs `fn` synchronously, restoring exact target/face/mip, autoClear, toneMapping, exposure and optional scene background. */
export function withRenderState<T>(
  renderer: THREE.WebGLRenderer,
  fn: () => T,
  scene?: THREE.Scene | null,
): T {
  const target = renderer.getRenderTarget();
  const face = renderer.getActiveCubeFace();
  const mip = renderer.getActiveMipmapLevel();
  const autoClear = renderer.autoClear;
  const toneMapping = renderer.toneMapping;
  const exposure = renderer.toneMappingExposure;
  const bg = scene ? scene.background : null;
  try {
    return fn();
  } finally {
    if (scene) scene.background = bg;
    renderer.autoClear = autoClear;
    renderer.toneMapping = toneMapping;
    renderer.toneMappingExposure = exposure;
    if (
      renderer.getRenderTarget() !== target ||
      renderer.getActiveCubeFace() !== face ||
      renderer.getActiveMipmapLevel() !== mip
    ) {
      renderer.setRenderTarget(target, face, mip);
    }
  }
}
