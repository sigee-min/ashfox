import * as THREE from 'three';
import {
  compileWorldPass,
  disposeWorldPassMaterial,
  verifyWorldPrograms,
} from '../regionalPrograms';
import type { LookQualityTier } from '../../../spec/look';
import {
  SUN_VISIBILITY_DEFAULT_ANGULAR_RADIUS_RAD,
  SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M,
  SUN_VISIBILITY_MAX_PENUMBRA_M,
  SUN_VISIBILITY_MIN_PENUMBRA_TEXELS,
  SUN_VISIBILITY_SHAFT_ANISOTROPY_G,
  SUN_VISIBILITY_SHAFT_EXTINCTION,
  SUN_VISIBILITY_SHAFT_MAX_DIST_M,
  SUN_VISIBILITY_TIERS,
  type SunVisibilityTierSpec,
} from '../../../spec/sunVisibility/index';
import type { ThreeCsm } from '../adapter';
import {
  ensureTargetFramebuffer,
  resolveTargetFramebuffer,
  withDepthBlitState,
  withRenderPassState,
} from '../depthSurface/index';
import { CLOUD_VOLUME_CONFIG, computeCloudFieldWindow } from '../cloudVolume';
import cloudDensityGlsl from '../../adapters/v185/shaders/cloudDensity.glsl';
import fullscreenVertGlsl from '../../adapters/v185/shaders/sunVisibility/fullscreen.vert.glsl';
import sunVisibilityCoreGlsl from '../../adapters/v185/shaders/sunVisibility/sunVisibility.glsl';
import shaftsFragGlsl from '../../adapters/v185/shaders/sunVisibility/shafts.frag.glsl';
import shaftUpsampleFragGlsl from '../../adapters/v185/shaders/sunVisibility/shaftUpsample.frag.glsl';

const buildCloudFieldFragGlsl = (): string => `
varying vec2 vUv;
uniform vec4 uAshfoxCloudFieldWindow;
uniform vec4 uAshfoxCloudShadow;
uniform vec4 uAshfoxCloudWind;
uniform vec4 uAshfoxCloudAdvect;
uniform vec4 uAshfoxSunVisDir;
void main() {
  vec2 hitXZ = (vUv - 0.5) / max(uAshfoxCloudFieldWindow.z, 0.00001) + uAshfoxCloudFieldWindow.xy;
  vec3 worldPos = vec3(hitXZ.x, uAshfoxCloudFieldWindow.w, hitXZ.y);
  vec3 sunDir = normalize(uAshfoxSunVisDir.xyz);
  float t = ashfoxCloudTransmittance(
    worldPos,
    sunDir,
    uAshfoxCloudShadow.x,
    uAshfoxCloudShadow.y,
    uAshfoxCloudShadow.z,
    uAshfoxCloudAdvect.w,
    uAshfoxCloudWind.z,
    uAshfoxCloudShadow.w,
    uAshfoxCloudAdvect.xy,
    uAshfoxCloudAdvect.z,
    ${CLOUD_VOLUME_CONFIG.fieldLightSteps}
  );
  gl_FragColor = vec4(t, t, t, 1.0);
}
`;

interface SunVisibilityUniforms {
  readonly uAshfoxSunDepthAtlas: { value: THREE.Texture | null };
  readonly uAshfoxSunVisReady: { value: number };
  readonly uAshfoxSunVisTier: { value: THREE.Vector4 };
  readonly uAshfoxSunVisParams: { value: THREE.Vector4 };
  readonly uAshfoxCascadeOrtho: { value: THREE.Vector4[] };
  readonly uAshfoxCascadeSplits: { value: THREE.Vector4 };
  readonly uAshfoxCloudShadow: { value: THREE.Vector4 };
  readonly uAshfoxCloudWind: { value: THREE.Vector4 };
  readonly uAshfoxCloudAdvect: { value: THREE.Vector4 };
  readonly uAshfoxCloudFieldWindow: { value: THREE.Vector4 };
  readonly uAshfoxCloudFieldTex: { value: THREE.Texture | null };
  readonly uAshfoxCloudFieldReady: { value: number };
  readonly uAshfoxSunVisDir: { value: THREE.Vector4 };
  readonly uAshfoxSunVisSunColor: { value: THREE.Color };
  readonly uAshfoxShaftParams: { value: THREE.Vector4 };
}

interface SunVisibilityMetrics {
  readonly tier: LookQualityTier;
  readonly active: boolean;
  readonly cascades: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly atlasBytes: number;
  readonly shaftWidth: number;
  readonly shaftHeight: number;
  readonly shaftBytes: number;
  readonly shaftDepthBytes: number;
  readonly cloudFieldWidth: number;
  readonly cloudFieldHeight: number;
  readonly cloudFieldBytes: number;
  readonly totalBytes: number;
  readonly depthSyncCount: number;
  readonly shaftRenderCount: number;
  readonly cloudFieldBakeCount: number;
  readonly resizes: number;
}

interface SunVisibilityCloudInput {
  readonly altitudeM: number;
  readonly coverage: number;
  readonly density: number;
  readonly contrast?: number;
  readonly storm: number;
  readonly clockS: number;
  readonly windScaleX: number;
  readonly windScaleZ: number;
  readonly windDirX?: number;
  readonly windDirZ?: number;
  readonly windSpeedMps?: number;
  readonly camPos?: THREE.Vector3;
  readonly cloudLayers: number;
}

interface SunVisibilityShaftOptions {
  readonly intensity?: number;
  readonly extinction?: number;
  readonly anisotropyG?: number;
  readonly maxDistM?: number;
  readonly depthRejectSigmaM?: number;
}

const SUN_VIS_MAX_CASCADES = 4;
const SUN_VIS_BYTES_PER_DEPTH24 = 4;
const SUN_VIS_BYTES_PER_RGBA16F = 8;
const SUN_VIS_BYTES_PER_RGBA8 = 4;
const ZERO_CAM_POS = new THREE.Vector3(0, 0, 0);
const defaultWindDir = (): readonly [number, number] => {
  const len = Math.hypot(CLOUD_VOLUME_CONFIG.baseWindDirX, CLOUD_VOLUME_CONFIG.baseWindDirZ);
  return [CLOUD_VOLUME_CONFIG.baseWindDirX / len, CLOUD_VOLUME_CONFIG.baseWindDirZ / len];
};

export function createSunVisUniforms(tierSpec: SunVisibilityTierSpec): SunVisibilityUniforms {
  return {
    uAshfoxSunDepthAtlas: { value: null },
    uAshfoxSunVisReady: { value: 0 },
    uAshfoxSunVisTier: {
      value: new THREE.Vector4(tierSpec.blockerTaps, tierSpec.filterTaps, tierSpec.shaftSteps, 1),
    },
    uAshfoxSunVisParams: {
      value: new THREE.Vector4(
        SUN_VISIBILITY_DEFAULT_ANGULAR_RADIUS_RAD,
        SUN_VISIBILITY_MAX_PENUMBRA_M,
        SUN_VISIBILITY_MIN_PENUMBRA_TEXELS,
        tierSpec.maxPenumbraTexels,
      ),
    },
    uAshfoxCascadeOrtho: {
      value: Array.from(
        { length: SUN_VIS_MAX_CASCADES },
        () => new THREE.Vector4(40, 40, 0.5, 400),
      ),
    },
    uAshfoxCascadeSplits: { value: new THREE.Vector4(32, 90, 160, 220) },
    uAshfoxCloudShadow: { value: new THREE.Vector4(220, 0, 0, 0) },
    uAshfoxCloudWind: { value: new THREE.Vector4(1, 1, 0, tierSpec.cloudLayers) },
    uAshfoxCloudAdvect: {
      value: new THREE.Vector4(...defaultWindDir(), CLOUD_VOLUME_CONFIG.baseWindSpeedMps, 1),
    },
    uAshfoxCloudFieldWindow: {
      value: new THREE.Vector4(0, 0, 1 / CLOUD_VOLUME_CONFIG.fieldSpanM, 220),
    },
    uAshfoxCloudFieldTex: { value: null },
    uAshfoxCloudFieldReady: { value: 0 },
    uAshfoxSunVisDir: { value: new THREE.Vector4(0, 1, 0, 1) },
    uAshfoxSunVisSunColor: { value: new THREE.Color(1, 1, 1) },
    uAshfoxShaftParams: {
      value: new THREE.Vector4(
        SUN_VISIBILITY_SHAFT_EXTINCTION,
        Math.max(SUN_VISIBILITY_SHAFT_ANISOTROPY_G, 0.84),
        SUN_VISIBILITY_SHAFT_MAX_DIST_M,
        SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M,
      ),
    },
  };
}

export function syncSunVisUniformValues(
  target: SunVisibilityUniforms,
  source: SunVisibilityUniforms,
): void {
  target.uAshfoxSunDepthAtlas.value = source.uAshfoxSunDepthAtlas.value;
  target.uAshfoxSunVisReady.value = source.uAshfoxSunVisReady.value;
  target.uAshfoxSunVisTier.value.copy(source.uAshfoxSunVisTier.value);
  target.uAshfoxSunVisParams.value.copy(source.uAshfoxSunVisParams.value);
  for (let i = 0; i < SUN_VIS_MAX_CASCADES; i++) {
    target.uAshfoxCascadeOrtho.value[i]!.copy(source.uAshfoxCascadeOrtho.value[i]!);
  }
  target.uAshfoxCascadeSplits.value.copy(source.uAshfoxCascadeSplits.value);
  target.uAshfoxCloudShadow.value.copy(source.uAshfoxCloudShadow.value);
  target.uAshfoxCloudWind.value.copy(source.uAshfoxCloudWind.value);
  target.uAshfoxCloudAdvect.value.copy(source.uAshfoxCloudAdvect.value);
  target.uAshfoxCloudFieldWindow.value.copy(source.uAshfoxCloudFieldWindow.value);
  target.uAshfoxCloudFieldTex.value = source.uAshfoxCloudFieldTex.value;
  target.uAshfoxCloudFieldReady.value = source.uAshfoxCloudFieldReady.value;
  target.uAshfoxSunVisDir.value.copy(source.uAshfoxSunVisDir.value);
  target.uAshfoxSunVisSunColor.value.copy(source.uAshfoxSunVisSunColor.value);
  target.uAshfoxShaftParams.value.copy(source.uAshfoxShaftParams.value);
}

const WORLD_SUN_VISIBILITY_PASSES = new WeakMap<THREE.Object3D, SunVisibilityPass>();

/** Registers the world-owned `SunVisibilityPass` producer for shared reuse. */
export function registerWorldSunVisibilityPass(
  root: THREE.Object3D,
  pass: SunVisibilityPass,
): void {
  pass.setPostManaged(true);
  WORLD_SUN_VISIBILITY_PASSES.set(root, pass);
}

/** Returns the active world-owned `SunVisibilityPass` registered on `root`, if any. */
export function getWorldSunVisibilityPass(root: THREE.Object3D): SunVisibilityPass | undefined {
  const pass = WORLD_SUN_VISIBILITY_PASSES.get(root);
  return pass && !pass.isDisposed() ? pass : undefined;
}

/**
 * Owns preallocated raw cascade depth atlas (for exact linear PCSS blocker search),
 * half-resolution volumetric light shaft target, full-resolution scene depth copy,
 * and post-sky / pre-metering additive bilateral upsample inside the HDR scene target.
 * Zero steady-state allocations and zero shader recompiles after warmup.
 */
const isContextLostOf = (renderer: THREE.WebGLRenderer): boolean => {
  const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
  return Boolean(gl && typeof gl.isContextLost === 'function' && gl.isContextLost());
};

const eventCanvasOf = (renderer: THREE.WebGLRenderer): EventTarget | null => {
  const dom = (renderer as { domElement?: unknown }).domElement;
  return dom && typeof (dom as EventTarget).addEventListener === 'function'
    ? (dom as EventTarget)
    : null;
};

export class SunVisibilityPass {
  readonly tier: LookQualityTier;
  readonly tierSpec: SunVisibilityTierSpec;
  readonly uniforms: SunVisibilityUniforms;
  readonly active: boolean;

  private readonly isSkyVisible: () => boolean;
  private readonly cascadeMatrices: THREE.Matrix4[] = Array.from(
    { length: SUN_VIS_MAX_CASCADES },
    () => new THREE.Matrix4(),
  );
  private readonly invProjection = new THREE.Matrix4();
  private readonly nearFar = new THREE.Vector2(0.25, 600);
  private readonly halfTexel = new THREE.Vector2(1 / 960, 1 / 540);
  private readonly depthSyncHook: THREE.Mesh;
  private readonly syncGeo: THREE.BufferGeometry;
  private readonly syncMat: THREE.MeshBasicMaterial;
  private readonly quadGeo: THREE.PlaneGeometry;
  private readonly fallbackDepth: THREE.DataTexture;
  private readonly upsampleMat: THREE.ShaderMaterial;
  private readonly compositeMat: THREE.ShaderMaterial;
  private readonly compositeCam: THREE.OrthographicCamera;
  private readonly compositeScene: THREE.Scene;
  private readonly shaftCompositeMesh: THREE.Mesh;

  private disposed = false;
  private uniformMirror: SunVisibilityUniforms | null = null;
  private atlasTarget: THREE.WebGLRenderTarget | null = null;
  private atlasFbo: WebGLFramebuffer | null = null;
  private atlasTileSize = 0;
  private atlasCascades = 0;
  private atlasW = 0;
  private atlasH = 0;
  private boundRenderer: THREE.WebGLRenderer | null = null;
  private depthSyncedOnce = false;
  private syncedMaps: (THREE.RenderTarget | null)[] = Array.from(
    { length: SUN_VIS_MAX_CASCADES },
    () => null,
  );
  private srcFbos = new WeakMap<THREE.RenderTarget, WebGLFramebuffer>();
  private verifiedSceneMaps = new WeakSet<THREE.RenderTarget>();
  private contextCanvas: EventTarget | null = null;
  private contextLost = false;
  private contextGen = 0;
  private prewarmPromise: Promise<void> | null = null;
  private prewarmKey = '';
  private readonly onContextLost = (): void => {
    this.contextLost = true;
    this.invalidateForContext();
  };
  private readonly onContextRestored = (): void => {
    this.contextLost = false;
    this.invalidateForContext();
  };
  private depthSyncCount = 0;
  private shaftRenderCount = 0;
  private cloudFieldBakeCount = 0;
  private resizes = 0;
  private lastCsm: ThreeCsm | null = null;
  private pendingDirtyMask = 0b1111;
  private inShaftPass = false;
  private shaftIntensity = 0.85;
  private cloudFieldTarget: THREE.WebGLRenderTarget | null = null;
  private cloudFieldMat: THREE.ShaderMaterial | null = null;
  private cloudFieldScene: THREE.Scene | null = null;
  private cloudFieldCam: THREE.OrthographicCamera | null = null;
  private cloudFieldRenderer: THREE.WebGLRenderer | null = null;
  private cloudFieldKey = '';
  private cloudFieldDirty = true;
  private readonly cloudCamScratch = new THREE.Vector3();

  private shaftDepthTarget: THREE.WebGLRenderTarget | null = null;
  private shaftDepthFbo: WebGLFramebuffer | null = null;
  private shaftDepthW = 0;
  private shaftDepthH = 0;
  private shaftDepthRenderer: THREE.WebGLRenderer | null = null;

  private shaftTarget: THREE.WebGLRenderTarget | null = null;
  private shaftW = 0;
  private shaftH = 0;
  private shaftMat: THREE.ShaderMaterial | null = null;
  private shaftScene: THREE.Scene | null = null;
  private shaftCam: THREE.OrthographicCamera | null = null;

  constructor(tier: LookQualityTier, isSkyVisible: () => boolean = () => true) {
    this.tier = tier;
    this.tierSpec = SUN_VISIBILITY_TIERS[tier];
    this.active = tier !== 'mobile';
    this.isSkyVisible = isSkyVisible;
    this.uniforms = createSunVisUniforms(this.tierSpec);

    // Zero-draw-call render hook executed immediately after shadowMap.render() and before opaque draws.
    this.syncGeo = new THREE.BufferGeometry();
    this.syncGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0]), 3),
    );
    this.syncGeo.setDrawRange(0, 0);
    this.syncMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      depthTest: false,
    });
    this.depthSyncHook = new THREE.Mesh(this.syncGeo, this.syncMat);
    this.depthSyncHook.name = 'ashfoxSunDepthSync';
    this.depthSyncHook.frustumCulled = false;
    this.depthSyncHook.castShadow = false;
    this.depthSyncHook.receiveShadow = false;
    this.depthSyncHook.renderOrder = -1000;
    this.depthSyncHook.userData = { ashfoxRole: 'vfx' };
    this.depthSyncHook.onBeforeRender = (renderer) => {
      if (!this.active) return;
      this.bakeCloudField(renderer);
      if (!this.lastCsm) return;
      if (this.syncCascadeDepth(renderer, this.lastCsm, this.pendingDirtyMask) > 0) {
        this.pendingDirtyMask = 0;
      }
    };

    const data = new Uint8Array([255, 255, 255, 255]);
    this.fallbackDepth = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
    this.fallbackDepth.needsUpdate = true;
    this.uniforms.uAshfoxCloudFieldTex.value = this.fallbackDepth;
    this.quadGeo = new THREE.PlaneGeometry(2, 2);
    this.upsampleMat = new THREE.ShaderMaterial({
      name: 'ashfox_sun_shafts_upsample',
      depthTest: false,
      depthWrite: false,
      transparent: true,
      toneMapped: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      vertexShader: fullscreenVertGlsl,
      fragmentShader: `${sunVisibilityCoreGlsl}\n${shaftUpsampleFragGlsl}`,
      uniforms: {
        uDepthTex: { value: this.fallbackDepth },
        uShaftTex: { value: this.fallbackDepth },
        uColorTex: { value: this.fallbackDepth },
        uHasColor: { value: 0 },
        uHalfTexel: { value: this.halfTexel },
        uCameraNearFar: { value: this.nearFar },
        uDepthRejectSigmaM: { value: SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M },
        uShaftIntensity: { value: 0 },
      },
    });
    this.compositeMat = new THREE.ShaderMaterial({
      name: 'ashfox_sun_shafts_composite',
      depthTest: false,
      depthWrite: false,
      transparent: false,
      toneMapped: false,
      blending: THREE.NoBlending,
      vertexShader: fullscreenVertGlsl,
      fragmentShader: `${sunVisibilityCoreGlsl}\n${shaftUpsampleFragGlsl}`,
      uniforms: {
        uDepthTex: { value: this.fallbackDepth },
        uShaftTex: { value: this.fallbackDepth },
        uColorTex: { value: this.fallbackDepth },
        uHasColor: { value: 1 },
        uHalfTexel: { value: this.halfTexel },
        uCameraNearFar: { value: this.nearFar },
        uDepthRejectSigmaM: { value: SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M },
        uShaftIntensity: { value: 0 },
      },
    });
    this.compositeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const compositeQuad = new THREE.Mesh(this.quadGeo, this.compositeMat);
    compositeQuad.frustumCulled = false;
    this.compositeScene = new THREE.Scene();
    this.compositeScene.add(compositeQuad);
    // Runs inside the linear HDR scene target after opaque, water, and sky (900),
    // before auto-exposure metering, TAA, bloom, AgX, and UI.
    this.shaftCompositeMesh = new THREE.Mesh(this.quadGeo, this.upsampleMat);
    this.shaftCompositeMesh.name = 'ashfoxSunShaftsComposite';
    this.shaftCompositeMesh.frustumCulled = false;
    this.shaftCompositeMesh.castShadow = false;
    this.shaftCompositeMesh.receiveShadow = false;
    this.shaftCompositeMesh.renderOrder = 950;
    this.shaftCompositeMesh.userData = { ashfoxRole: 'vfx' };
    this.shaftCompositeMesh.onBeforeRender = (renderer, _scene, camera) => {
      this.upsampleMat.uniforms.uShaftIntensity!.value = 0;
      if (!this.active || !this.lastCsm || this.inShaftPass) return;
      if (this.uniforms.uAshfoxSunVisDir.value.w <= 0.001 || !this.isSkyVisible()) return;
      if (!(camera instanceof THREE.PerspectiveCamera)) return;
      const target = renderer.getRenderTarget();
      if (!(target instanceof THREE.WebGLRenderTarget) || !target.depthBuffer) return;
      if (target.textures.length !== 1) return;
      this.inShaftPass = true;
      try {
        if (!this.copySceneDepth(renderer, target) || !this.shaftDepthTarget?.depthTexture) return;
        const shaftRt = this.renderShafts(
          renderer,
          camera,
          this.shaftDepthTarget.depthTexture,
          target.width,
          target.height,
        );
        if (!shaftRt) return;
        this.upsampleMat.uniforms.uDepthTex!.value = this.shaftDepthTarget.depthTexture;
        this.upsampleMat.uniforms.uShaftTex!.value = shaftRt.texture;
        this.upsampleMat.uniforms.uDepthRejectSigmaM!.value =
          this.uniforms.uAshfoxShaftParams.value.w;
        this.upsampleMat.uniforms.uShaftIntensity!.value = this.shaftIntensity;
      } finally {
        this.inShaftPass = false;
      }
    };

    if (!this.active) {
      this.depthSyncHook.visible = false;
      this.shaftCompositeMesh.visible = false;
    }
  }

  get hookObject(): THREE.Mesh {
    return this.depthSyncHook;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  getShaftTarget(): THREE.WebGLRenderTarget | null {
    return this.shaftTarget;
  }

  setUniformMirror(mirror: SunVisibilityUniforms | null): void {
    this.uniformMirror = mirror;
    if (mirror) syncSunVisUniformValues(mirror, this.uniforms);
  }

  setPostManaged(managed: boolean): void {
    this.shaftCompositeMesh.visible = !managed && this.active;
  }

  detachCsm(csm: ThreeCsm | null): void {
    if (csm && this.lastCsm === csm) this.lastCsm = null;
  }

  attachToGroup(group: THREE.Group): void {
    if (this.depthSyncHook.parent !== group) group.add(this.depthSyncHook);
    if (this.shaftCompositeMesh.parent !== group) group.add(this.shaftCompositeMesh);
  }

  private trackContext(renderer: THREE.WebGLRenderer): boolean {
    const next = eventCanvasOf(renderer);
    if (next !== this.contextCanvas) {
      this.contextCanvas?.removeEventListener('webglcontextlost', this.onContextLost);
      this.contextCanvas?.removeEventListener('webglcontextrestored', this.onContextRestored);
      this.contextCanvas = next;
      this.contextCanvas?.addEventListener('webglcontextlost', this.onContextLost);
      this.contextCanvas?.addEventListener('webglcontextrestored', this.onContextRestored);
    }
    return this.contextLost || isContextLostOf(renderer);
  }

  private invalidateForContext(): void {
    this.contextGen += 1;
    this.prewarmPromise = null;
    this.prewarmKey = '';
    this.srcFbos = new WeakMap();
    this.verifiedSceneMaps = new WeakSet();
    this.disposeAtlas();
    this.disposeSceneDepthCopy();
    this.disposeCloudField();
    this.shaftTarget?.dispose();
    this.shaftTarget = null;
    this.shaftW = 0;
    this.shaftH = 0;
    this.upsampleMat.uniforms.uShaftTex!.value = this.fallbackDepth;
    this.pendingDirtyMask = 0b1111;
  }

  private ensureCloudFieldResources(renderer: THREE.WebGLRenderer): boolean {
    if (this.cloudFieldTarget && this.cloudFieldRenderer === renderer && this.cloudFieldMat) {
      return true;
    }
    this.disposeCloudField();
    this.cloudFieldRenderer = renderer;
    const size = CLOUD_VOLUME_CONFIG.fieldSize;
    this.cloudFieldTarget = new THREE.WebGLRenderTarget(size, size, {
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    this.cloudFieldTarget.texture.name = 'ashfoxCloudTransmittanceField';
    const gl = renderer.getContext() as WebGL2RenderingContext;
    withRenderPassState(renderer, () => {
      renderer.setRenderTarget(this.cloudFieldTarget);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        gl.clearBufferfv(gl.COLOR, 0, [1.0, 1.0, 1.0, 1.0]);
      }
    });
    this.cloudFieldCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.cloudFieldMat = new THREE.ShaderMaterial({
      name: 'ashfox_cloud_transmittance_field',
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      vertexShader: fullscreenVertGlsl,
      fragmentShader: `${cloudDensityGlsl}\n${buildCloudFieldFragGlsl()}`,
      uniforms: {
        uAshfoxCloudFieldWindow: this.uniforms.uAshfoxCloudFieldWindow,
        uAshfoxCloudShadow: this.uniforms.uAshfoxCloudShadow,
        uAshfoxCloudWind: this.uniforms.uAshfoxCloudWind,
        uAshfoxCloudAdvect: this.uniforms.uAshfoxCloudAdvect,
        uAshfoxSunVisDir: this.uniforms.uAshfoxSunVisDir,
      },
    });
    const quad = new THREE.Mesh(this.quadGeo, this.cloudFieldMat);
    quad.frustumCulled = false;
    this.cloudFieldScene = new THREE.Scene();
    this.cloudFieldScene.add(quad);
    return true;
  }

  private computeCloudFieldKey(): string {
    const s = this.uniforms.uAshfoxCloudShadow.value;
    const w = this.uniforms.uAshfoxCloudWind.value;
    const a = this.uniforms.uAshfoxCloudAdvect.value;
    const win = this.uniforms.uAshfoxCloudFieldWindow.value;
    const d = this.uniforms.uAshfoxSunVisDir.value;
    return `${s.x.toFixed(1)}|${s.y.toFixed(3)}|${s.z.toFixed(3)}|${s.w.toFixed(2)}|${w.z.toFixed(3)}|${a.x.toFixed(3)}|${a.y.toFixed(3)}|${a.z.toFixed(2)}|${a.w.toFixed(3)}|${win.x}|${win.y}|${d.x.toFixed(3)}|${d.y.toFixed(3)}|${d.z.toFixed(3)}`;
  }

  /** Bakes the bounded world-space 3D cloud transmittance cache only when cloud/sun/window state changes. */
  bakeCloudField(renderer: THREE.WebGLRenderer): boolean {
    if (!this.active || this.trackContext(renderer)) return false;
    this.ensureCloudFieldResources(renderer);
    const cs = this.uniforms.uAshfoxCloudShadow.value;
    const sd = this.uniforms.uAshfoxSunVisDir.value;
    if (cs.y <= 0.001 || cs.z <= 0.001 || sd.y <= 0.004) {
      this.uniforms.uAshfoxCloudFieldTex.value = this.fallbackDepth;
      this.uniforms.uAshfoxCloudFieldReady.value = 0;
      if (this.uniformMirror) {
        this.uniformMirror.uAshfoxCloudFieldTex.value = this.fallbackDepth;
        this.uniformMirror.uAshfoxCloudFieldReady.value = 0;
      }
      return false;
    }
    const key = this.computeCloudFieldKey();
    if (
      !this.cloudFieldDirty &&
      this.cloudFieldRenderer === renderer &&
      this.cloudFieldTarget &&
      key === this.cloudFieldKey
    ) {
      this.uniforms.uAshfoxCloudFieldTex.value = this.cloudFieldTarget.texture;
      this.uniforms.uAshfoxCloudFieldReady.value = 1;
      if (this.uniformMirror) {
        this.uniformMirror.uAshfoxCloudFieldTex.value = this.cloudFieldTarget.texture;
        this.uniformMirror.uAshfoxCloudFieldReady.value = 1;
      }
      return false;
    }
    if (!this.cloudFieldTarget || !this.cloudFieldScene || !this.cloudFieldCam) return false;
    const target = this.cloudFieldTarget;
    const scene = this.cloudFieldScene;
    const cam = this.cloudFieldCam;
    withRenderPassState(renderer, () => {
      renderer.autoClear = false;
      renderer.setRenderTarget(target);
      // The sky bake can draw before the asynchronous prewarm settles.
      if (!this.cloudFieldKey) verifyWorldPrograms(renderer, renderer.compile(scene, cam));
      renderer.render(scene, cam);
    });
    this.cloudFieldKey = key;
    this.cloudFieldDirty = false;
    this.cloudFieldBakeCount += 1;
    this.uniforms.uAshfoxCloudFieldTex.value = target.texture;
    this.uniforms.uAshfoxCloudFieldReady.value = 1;
    if (this.uniformMirror) {
      this.uniformMirror.uAshfoxCloudFieldTex.value = target.texture;
      this.uniformMirror.uAshfoxCloudFieldReady.value = 1;
    }
    return true;
  }

  /** Preallocates the single non-compare raw depth atlas once for this CSM configuration. */
  ensureAtlas(renderer: THREE.WebGLRenderer, csm: ThreeCsm): void {
    if (!this.active || this.trackContext(renderer)) return;
    const cascades = Math.min(SUN_VIS_MAX_CASCADES, Math.max(1, csm.lights.length));
    const tileSize = Math.max(128, Math.floor(csm.shadowMapSize * this.tierSpec.depthAtlasScale));
    if (
      this.atlasTarget &&
      this.boundRenderer === renderer &&
      this.atlasTileSize === tileSize &&
      this.atlasCascades === cascades
    ) {
      return;
    }
    this.disposeAtlas();
    this.boundRenderer = renderer;
    this.atlasTileSize = tileSize;
    this.atlasCascades = cascades;
    this.atlasW = tileSize * cascades;
    this.atlasH = tileSize;
    const depthTex = new THREE.DepthTexture(this.atlasW, this.atlasH, THREE.UnsignedIntType);
    depthTex.name = 'ashfoxSunDepthAtlas';
    depthTex.format = THREE.DepthFormat;
    depthTex.compareFunction = null;
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = THREE.ClampToEdgeWrapping;
    depthTex.wrapT = THREE.ClampToEdgeWrapping;
    this.atlasTarget = new THREE.WebGLRenderTarget(this.atlasW, this.atlasH, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
      depthTexture: depthTex,
    });
    const gl = renderer.getContext() as WebGL2RenderingContext;
    withRenderPassState(renderer, () => {
      renderer.setRenderTarget(this.atlasTarget);
      this.atlasFbo = resolveTargetFramebuffer(renderer, this.atlasTarget, 0, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) this.atlasFbo = null;
      else gl.clearBufferfv(gl.DEPTH, 0, [1.0]);
    });
    this.uniforms.uAshfoxSunDepthAtlas.value = depthTex;
    this.uniforms.uAshfoxSunVisTier.value.w = cascades;
    this.depthSyncedOnce = false;
    this.pendingDirtyMask = (1 << cascades) - 1;
    this.syncedMaps.fill(null);
  }

  /** Updates cascade matrices/ortho/splits and cloud/sun uniforms with zero allocations. */
  updateFromAtmosphere(
    csm: ThreeCsm | null,
    dirtyMask: number,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    clouds: SunVisibilityCloudInput,
    renderer?: THREE.WebGLRenderer,
  ): void {
    if (csm) this.lastCsm = csm;
    this.uniforms.uAshfoxCloudShadow.value.set(
      clouds.altitudeM,
      clouds.coverage,
      clouds.density,
      clouds.clockS,
    );
    this.uniforms.uAshfoxCloudWind.value.set(
      clouds.windScaleX,
      clouds.windScaleZ,
      clouds.storm,
      clouds.cloudLayers,
    );
    const [defWindX, defWindZ] = defaultWindDir();
    const windDirX = clouds.windDirX ?? defWindX;
    const windDirZ = clouds.windDirZ ?? defWindZ;
    const windSpeed = clouds.windSpeedMps ?? CLOUD_VOLUME_CONFIG.baseWindSpeedMps;
    const contrast = clouds.contrast ?? 1;
    this.uniforms.uAshfoxCloudAdvect.value.set(windDirX, windDirZ, windSpeed, contrast);
    const camPos = clouds.camPos ? this.cloudCamScratch.copy(clouds.camPos) : ZERO_CAM_POS;
    computeCloudFieldWindow(
      camPos,
      sunDir,
      clouds.altitudeM,
      this.uniforms.uAshfoxCloudFieldWindow.value,
    );
    const daylightGate = Math.min(1, Math.max(0, (sunDir.y + 0.04) / 0.16));
    this.uniforms.uAshfoxSunVisDir.value.set(sunDir.x, sunDir.y, sunDir.z, daylightGate);
    this.uniforms.uAshfoxSunVisSunColor.value
      .copy(sunColor)
      .multiplyScalar(Math.max(0, sunIntensity));
    if (renderer && this.active) {
      this.bakeCloudField(renderer);
    } else {
      this.cloudFieldDirty = true;
    }
    if (!this.active || !csm) return;
    if (renderer) this.ensureAtlas(renderer, csm);
    const count = Math.min(SUN_VIS_MAX_CASCADES, csm.lights.length);
    this.uniforms.uAshfoxSunVisTier.value.w = count;
    const splits = this.uniforms.uAshfoxCascadeSplits.value;
    const splitArr = [splits.x, splits.y, splits.z, splits.w];
    for (let i = 0; i < count; i++) {
      const light = csm.lights[i]!;
      const cam = light.shadow.camera;
      this.uniforms.uAshfoxCascadeOrtho.value[i]!.set(
        Math.abs(cam.right - cam.left),
        Math.abs(cam.top - cam.bottom),
        cam.near,
        cam.far,
      );
      this.cascadeMatrices[i]!.copy(light.shadow.matrix);
      const frac = csm.breaks[i];
      if (typeof frac === 'number') splitArr[i] = frac * csm.maxFar;
    }
    splits.set(splitArr[0]!, splitArr[1]!, splitArr[2]!, splitArr[3]!);
    this.pendingDirtyMask |= dirtyMask | (this.depthSyncedOnce ? 0 : (1 << count) - 1);
  }

  private blitCascadeDepths(
    renderer: THREE.WebGLRenderer,
    gl: WebGL2RenderingContext,
    csm: ThreeCsm,
    atlasFbo: WebGLFramebuffer,
    count: number,
    dirtyMask: number,
  ): number {
    let synced = 0;
    for (let i = 0; i < count; i++) {
      const srcMap = csm.lights[i]!.shadow.map;
      if (!(srcMap instanceof THREE.WebGLRenderTarget)) continue;
      const need =
        !this.depthSyncedOnce || this.syncedMaps[i] !== srcMap || (dirtyMask & (1 << i)) !== 0;
      if (!need) continue;
      let srcFbo = this.srcFbos.get(srcMap) ?? null;
      if (!srcFbo) {
        const candidate = ensureTargetFramebuffer(renderer, srcMap);
        if (!candidate) continue;
        const ok = withRenderPassState(renderer, () => {
          renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, candidate);
          return gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        });
        if (!ok) continue;
        this.srcFbos.set(srcMap, candidate);
        srcFbo = candidate;
      }
      const dstX = i * this.atlasTileSize;
      withDepthBlitState(renderer, gl, srcFbo, atlasFbo, () => {
        gl.blitFramebuffer(
          0,
          0,
          srcMap.width,
          srcMap.height,
          dstX,
          0,
          dstX + this.atlasTileSize,
          this.atlasTileSize,
          gl.DEPTH_BUFFER_BIT,
          gl.NEAREST,
        );
      });
      this.syncedMaps[i] = srcMap;
      synced += 1;
    }
    return synced;
  }

  /** Blits dirty cascade depth buffers into the preallocated raw non-compare atlas. */
  syncCascadeDepth(
    renderer: THREE.WebGLRenderer,
    csm: ThreeCsm,
    dirtyMask = this.pendingDirtyMask,
  ): number {
    if (!this.active || this.trackContext(renderer)) return 0;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (typeof gl.blitFramebuffer !== 'function') return 0;
    const synced = withRenderPassState(renderer, () => {
      this.ensureAtlas(renderer, csm);
      const atlasFbo = this.atlasFbo;
      if (!atlasFbo || !this.atlasTarget) return 0;
      const count = Math.min(SUN_VIS_MAX_CASCADES, csm.lights.length, this.atlasCascades);
      return this.blitCascadeDepths(renderer, gl, csm, atlasFbo, count, dirtyMask);
    });
    if (synced > 0) {
      this.depthSyncedOnce = true;
      this.depthSyncCount += synced;
      this.uniforms.uAshfoxSunVisReady.value = 1;
      if (this.uniformMirror) {
        this.uniformMirror.uAshfoxSunDepthAtlas.value = this.uniforms.uAshfoxSunDepthAtlas.value;
        this.uniformMirror.uAshfoxSunVisReady.value = 1;
      }
    }
    return synced;
  }

  private ensureSceneDepthCopy(renderer: THREE.WebGLRenderer, width: number, height: number): void {
    if (this.trackContext(renderer)) return;
    if (
      this.shaftDepthTarget &&
      this.shaftDepthRenderer === renderer &&
      this.shaftDepthW === width &&
      this.shaftDepthH === height
    ) {
      return;
    }
    this.disposeSceneDepthCopy();
    this.shaftDepthRenderer = renderer;
    this.shaftDepthW = width;
    this.shaftDepthH = height;
    const depthTex = new THREE.DepthTexture(width, height, THREE.UnsignedIntType);
    depthTex.name = 'ashfoxShaftSceneDepthCopy';
    depthTex.format = THREE.DepthFormat;
    depthTex.compareFunction = null;
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = THREE.ClampToEdgeWrapping;
    depthTex.wrapT = THREE.ClampToEdgeWrapping;
    this.shaftDepthTarget = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
      depthTexture: depthTex,
    });
    const gl = renderer.getContext() as WebGL2RenderingContext;
    withRenderPassState(renderer, () => {
      renderer.setRenderTarget(this.shaftDepthTarget);
      this.shaftDepthFbo = resolveTargetFramebuffer(renderer, this.shaftDepthTarget, 0, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        this.shaftDepthFbo = null;
      }
    });
  }

  private copySceneDepth(
    renderer: THREE.WebGLRenderer,
    srcTarget: THREE.WebGLRenderTarget,
  ): boolean {
    if (this.trackContext(renderer)) return false;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (typeof gl.blitFramebuffer !== 'function') return false;
    return withRenderPassState(renderer, () => {
      this.ensureSceneDepthCopy(renderer, srcTarget.width, srcTarget.height);
      const dstFbo = this.shaftDepthFbo;
      if (!dstFbo || !this.shaftDepthTarget) return false;
      const srcFbo = ensureTargetFramebuffer(renderer, srcTarget);
      if (!srcFbo) return false;
      return withDepthBlitState(renderer, gl, srcFbo, dstFbo, () => {
        let ready = this.verifiedSceneMaps.has(srcTarget);
        if (!ready) {
          ready = gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
          if (ready) this.verifiedSceneMaps.add(srcTarget);
        }
        if (!ready) return false;
        gl.blitFramebuffer(
          0,
          0,
          srcTarget.width,
          srcTarget.height,
          0,
          0,
          this.shaftDepthW,
          this.shaftDepthH,
          gl.DEPTH_BUFFER_BIT,
          gl.NEAREST,
        );
        return true;
      });
    });
  }

  private ensureShaftResources(width: number, height: number): void {
    const hw = Math.max(1, Math.floor(width * this.tierSpec.shaftScale));
    const hh = Math.max(1, Math.floor(height * this.tierSpec.shaftScale));
    if (!this.shaftTarget || this.shaftW !== hw || this.shaftH !== hh) {
      if (this.shaftTarget) this.resizes += 1;
      this.shaftTarget?.dispose();
      this.shaftW = hw;
      this.shaftH = hh;
      this.shaftTarget = new THREE.WebGLRenderTarget(hw, hh, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false,
        colorSpace: THREE.LinearSRGBColorSpace,
      });
      this.shaftTarget.texture.name = 'ashfoxSunShaftsHalf';
      this.halfTexel.set(1 / hw, 1 / hh);
    }
    if (!this.shaftMat) {
      this.shaftCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this.shaftMat = new THREE.ShaderMaterial({
        name: 'ashfox_sun_shafts_half',
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
        vertexShader: fullscreenVertGlsl,
        fragmentShader: `${cloudDensityGlsl}\n${sunVisibilityCoreGlsl}\n${shaftsFragGlsl}`,
        uniforms: {
          uDepthTex: { value: this.fallbackDepth },
          uAshfoxSunDepthAtlas: this.uniforms.uAshfoxSunDepthAtlas,
          uAshfoxSunVisReady: this.uniforms.uAshfoxSunVisReady,
          uAshfoxSunVisTier: this.uniforms.uAshfoxSunVisTier,
          uAshfoxCascadeOrtho: this.uniforms.uAshfoxCascadeOrtho,
          uAshfoxCascadeSplits: this.uniforms.uAshfoxCascadeSplits,
          uAshfoxCascadeMatrices: { value: this.cascadeMatrices },
          uAshfoxCloudShadow: this.uniforms.uAshfoxCloudShadow,
          uAshfoxCloudWind: this.uniforms.uAshfoxCloudWind,
          uAshfoxCloudAdvect: this.uniforms.uAshfoxCloudAdvect,
          uAshfoxCloudFieldWindow: this.uniforms.uAshfoxCloudFieldWindow,
          uAshfoxCloudFieldTex: this.uniforms.uAshfoxCloudFieldTex,
          uAshfoxCloudFieldReady: this.uniforms.uAshfoxCloudFieldReady,
          uAshfoxSunVisDir: this.uniforms.uAshfoxSunVisDir,
          uAshfoxSunVisSunColor: this.uniforms.uAshfoxSunVisSunColor,
          uAshfoxShaftParams: this.uniforms.uAshfoxShaftParams,
          uInvProjection: { value: this.invProjection },
          uCameraMatrixWorld: { value: new THREE.Matrix4() },
          uCameraNearFar: { value: this.nearFar },
        },
      });
      const shaftQuad = new THREE.Mesh(this.quadGeo, this.shaftMat);
      shaftQuad.frustumCulled = false;
      this.shaftScene = new THREE.Scene();
      this.shaftScene.add(shaftQuad);
    }
    this.upsampleMat.uniforms.uShaftTex!.value = this.shaftTarget.texture;
  }

  /** Renders half-resolution volumetric light shafts reconstructed to opaque/water depth. */
  renderShafts(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    depthTexture: THREE.Texture,
    fullWidth: number,
    fullHeight: number,
    options?: SunVisibilityShaftOptions,
  ): THREE.WebGLRenderTarget | null {
    if (!this.active || this.trackContext(renderer)) return null;
    this.ensureShaftResources(fullWidth, fullHeight);
    if (!this.shaftTarget || !this.shaftMat || !this.shaftScene || !this.shaftCam) return null;
    const p = this.uniforms.uAshfoxShaftParams.value;
    if (options?.intensity !== undefined) this.shaftIntensity = options.intensity;
    if (options?.extinction !== undefined) p.x = options.extinction;
    if (options?.anisotropyG !== undefined) p.y = options.anisotropyG;
    if (options?.maxDistM !== undefined) p.z = options.maxDistM;
    if (options?.depthRejectSigmaM !== undefined) p.w = options.depthRejectSigmaM;
    this.invProjection.copy(camera.projectionMatrix).invert();
    (this.shaftMat.uniforms.uCameraMatrixWorld!.value as THREE.Matrix4).copy(camera.matrixWorld);
    this.shaftMat.uniforms.uDepthTex!.value = depthTexture;
    this.nearFar.set(camera.near, camera.far);

    const { shaftTarget, shaftScene, shaftCam } = this;
    withRenderPassState(renderer, () => {
      renderer.autoClear = false;
      renderer.setRenderTarget(shaftTarget);
      renderer.render(shaftScene, shaftCam);
      this.shaftRenderCount += 1;
    });
    return shaftTarget;
  }

  /** Prewarms cloud field, volumetric shaft, and composite shaders without blocking interactive switches. */
  prewarm(renderer: THREE.WebGLRenderer, width: number, height: number): Promise<void> {
    if (!this.active || this.disposed || this.trackContext(renderer)) return Promise.resolve();
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    const key = `${this.contextGen}|${w}x${h}`;
    if (this.prewarmPromise && this.prewarmKey === key) return this.prewarmPromise;
    this.ensureCloudFieldResources(renderer);
    this.ensureShaftResources(w, h);
    if (typeof renderer.compileAsync !== 'function') return Promise.resolve();
    const gen = this.contextGen;
    const tasks: Promise<unknown>[] = [];
    // Three keys programs by output colour space. Both passes draw into linear targets.
    withRenderPassState(renderer, () => {
      if (this.cloudFieldScene && this.cloudFieldCam) {
        renderer.setRenderTarget(this.cloudFieldTarget);
        tasks.push(compileWorldPass(renderer, this.cloudFieldScene, this.cloudFieldCam));
      }
      if (this.shaftScene && this.shaftCam) {
        renderer.setRenderTarget(this.shaftTarget);
        tasks.push(compileWorldPass(renderer, this.shaftScene, this.shaftCam));
      }
    });
    tasks.push(compileWorldPass(renderer, this.compositeScene, this.compositeCam));
    this.prewarmKey = key;
    const pending = Promise.all(tasks).then(
      () => {
        if (this.disposed || this.contextGen !== gen) return;
      },
      (err: unknown) => {
        if (this.prewarmKey === key) this.prewarmPromise = null;
        if (!this.disposed && this.contextGen === gen && !this.trackContext(renderer)) throw err;
      },
    );
    this.prewarmPromise = pending;
    return pending;
  }

  /** Composites half-resolution volumetric shafts onto `colorTexture` into `destination`. */
  compositeShafts(
    renderer: THREE.WebGLRenderer,
    destination: THREE.WebGLRenderTarget | null,
    colorTexture: THREE.Texture,
    depthTexture: THREE.Texture,
    intensity?: number,
  ): void {
    this.shaftCompositeMesh.visible = false;
    const u = this.compositeMat.uniforms;
    const ready =
      this.active &&
      this.shaftTarget !== null &&
      this.uniforms.uAshfoxSunVisReady.value > 0.5 &&
      this.uniforms.uAshfoxSunVisDir.value.w > 0.001;
    u.uColorTex!.value = colorTexture;
    u.uDepthTex!.value = depthTexture;
    u.uShaftTex!.value = this.shaftTarget?.texture ?? this.fallbackDepth;
    u.uDepthRejectSigmaM!.value = this.uniforms.uAshfoxShaftParams.value.w;
    u.uShaftIntensity!.value = ready ? Math.max(0, intensity ?? this.shaftIntensity) : 0;
    withRenderPassState(renderer, () => {
      renderer.autoClear = false;
      renderer.setRenderTarget(destination);
      renderer.render(this.compositeScene, this.compositeCam);
    });
  }

  getMetrics(): SunVisibilityMetrics {
    const atlasBytes = this.atlasW * this.atlasH * SUN_VIS_BYTES_PER_DEPTH24;
    const shaftBytes = this.shaftW * this.shaftH * SUN_VIS_BYTES_PER_RGBA16F;
    const shaftDepthBytes = this.shaftDepthW * this.shaftDepthH * SUN_VIS_BYTES_PER_DEPTH24;
    const cloudFieldWidth = this.cloudFieldTarget ? CLOUD_VOLUME_CONFIG.fieldSize : 0;
    const cloudFieldHeight = this.cloudFieldTarget ? CLOUD_VOLUME_CONFIG.fieldSize : 0;
    const cloudFieldBytes = cloudFieldWidth * cloudFieldHeight * SUN_VIS_BYTES_PER_RGBA8;
    return {
      tier: this.tier,
      active: this.active,
      cascades: this.atlasCascades,
      atlasWidth: this.atlasW,
      atlasHeight: this.atlasH,
      atlasBytes,
      shaftWidth: this.shaftW,
      shaftHeight: this.shaftH,
      shaftBytes,
      shaftDepthBytes,
      cloudFieldWidth,
      cloudFieldHeight,
      cloudFieldBytes,
      totalBytes: atlasBytes + shaftBytes + shaftDepthBytes + cloudFieldBytes,
      depthSyncCount: this.depthSyncCount,
      shaftRenderCount: this.shaftRenderCount,
      cloudFieldBakeCount: this.cloudFieldBakeCount,
      resizes: this.resizes,
    };
  }

  private disposeCloudField(): void {
    this.uniforms.uAshfoxCloudFieldTex.value = this.fallbackDepth;
    this.uniforms.uAshfoxCloudFieldReady.value = 0;
    if (this.uniformMirror) {
      this.uniformMirror.uAshfoxCloudFieldTex.value = this.fallbackDepth;
      this.uniformMirror.uAshfoxCloudFieldReady.value = 0;
    }
    this.cloudFieldTarget?.dispose();
    this.cloudFieldTarget = null;
    if (this.cloudFieldMat) disposeWorldPassMaterial(this.cloudFieldMat);
    this.cloudFieldMat = null;
    this.cloudFieldScene = null;
    this.cloudFieldCam = null;
    this.cloudFieldRenderer = null;
    this.cloudFieldKey = '';
    this.cloudFieldDirty = true;
  }

  private disposeAtlas(): void {
    this.uniforms.uAshfoxSunDepthAtlas.value = null;
    this.uniforms.uAshfoxSunVisReady.value = 0;
    if (this.uniformMirror) {
      this.uniformMirror.uAshfoxSunDepthAtlas.value = null;
      this.uniformMirror.uAshfoxSunVisReady.value = 0;
    }
    this.atlasTarget?.depthTexture?.dispose();
    this.atlasTarget?.dispose();
    this.atlasTarget = null;
    this.atlasFbo = null;
    this.atlasTileSize = 0;
    this.atlasCascades = 0;
    this.atlasW = 0;
    this.atlasH = 0;
    this.depthSyncedOnce = false;
    this.syncedMaps.fill(null);
  }

  private disposeSceneDepthCopy(): void {
    this.shaftDepthTarget?.depthTexture?.dispose();
    this.shaftDepthTarget?.dispose();
    this.shaftDepthTarget = null;
    this.shaftDepthFbo = null;
    this.shaftDepthW = 0;
    this.shaftDepthH = 0;
    this.shaftDepthRenderer = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.contextGen += 1;
    this.prewarmPromise = null;
    this.prewarmKey = '';
    this.contextCanvas?.removeEventListener('webglcontextlost', this.onContextLost);
    this.contextCanvas?.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.contextCanvas = null;
    this.disposeAtlas();
    this.disposeSceneDepthCopy();
    this.disposeCloudField();
    this.shaftTarget?.dispose();
    this.shaftTarget = null;
    this.shaftW = 0;
    this.shaftH = 0;
    this.quadGeo.dispose();
    if (this.shaftMat) disposeWorldPassMaterial(this.shaftMat);
    this.shaftMat = null;
    this.upsampleMat.dispose();
    disposeWorldPassMaterial(this.compositeMat);
    this.fallbackDepth.dispose();
    this.shaftScene = null;
    this.shaftCam = null;
    this.depthSyncHook.removeFromParent();
    this.shaftCompositeMesh.removeFromParent();
    this.syncGeo.dispose();
    this.syncMat.dispose();
    this.lastCsm = null;
    this.boundRenderer = null;
    this.uniformMirror = null;
  }
}
