import * as THREE from 'three';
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
import fullscreenVertGlsl from '../../adapters/v185/shaders/sunVisibility/fullscreen.vert.glsl';
import sunVisibilityCoreGlsl from '../../adapters/v185/shaders/sunVisibility/sunVisibility.glsl';
import shaftsFragGlsl from '../../adapters/v185/shaders/sunVisibility/shafts.frag.glsl';
import shaftUpsampleFragGlsl from '../../adapters/v185/shaders/sunVisibility/shaftUpsample.frag.glsl';

interface SunVisibilityUniforms {
  readonly uAshfoxSunDepthAtlas: { value: THREE.Texture | null };
  readonly uAshfoxSunVisReady: { value: number };
  readonly uAshfoxSunVisTier: { value: THREE.Vector4 };
  readonly uAshfoxSunVisParams: { value: THREE.Vector4 };
  readonly uAshfoxCascadeOrtho: { value: THREE.Vector4[] };
  readonly uAshfoxCascadeSplits: { value: THREE.Vector4 };
  readonly uAshfoxCloudShadow: { value: THREE.Vector4 };
  readonly uAshfoxCloudWind: { value: THREE.Vector4 };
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
  readonly totalBytes: number;
  readonly depthSyncCount: number;
  readonly shaftRenderCount: number;
  readonly resizes: number;
}

interface SunVisibilityCloudInput {
  readonly altitudeM: number;
  readonly coverage: number;
  readonly density: number;
  readonly storm: number;
  readonly clockS: number;
  readonly windScaleX: number;
  readonly windScaleZ: number;
  readonly cloudLayers: number;
}

interface SunVisibilityShaftOptions {
  readonly intensity?: number;
  readonly extinction?: number;
  readonly anisotropyG?: number;
  readonly maxDistM?: number;
  readonly depthRejectSigmaM?: number;
}

const MAX_CASCADES = 4;
const BYTES_PER_DEPTH24 = 4;
const BYTES_PER_RGBA16F = 8;

const worldPassRegistry = new WeakMap<object, SunVisibilityPass>();

export function registerWorldSunVisibilityPass(owner: object, pass: SunVisibilityPass): void {
  worldPassRegistry.set(owner, pass);
}

export function getWorldSunVisibilityPass(owner: object): SunVisibilityPass | undefined {
  return worldPassRegistry.get(owner);
}

function createUniforms(tierSpec: SunVisibilityTierSpec): SunVisibilityUniforms {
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
      value: Array.from({ length: MAX_CASCADES }, () => new THREE.Vector4(40, 40, 0.5, 400)),
    },
    uAshfoxCascadeSplits: { value: new THREE.Vector4(32, 90, 160, 220) },
    uAshfoxCloudShadow: { value: new THREE.Vector4(220, 0, 0, 0) },
    uAshfoxCloudWind: { value: new THREE.Vector4(1, 1, 0, tierSpec.cloudLayers) },
    uAshfoxSunVisDir: { value: new THREE.Vector4(0, 1, 0, 1) },
    uAshfoxSunVisSunColor: { value: new THREE.Color(1, 1, 1) },
    uAshfoxShaftParams: {
      value: new THREE.Vector4(
        SUN_VISIBILITY_SHAFT_EXTINCTION,
        SUN_VISIBILITY_SHAFT_ANISOTROPY_G,
        SUN_VISIBILITY_SHAFT_MAX_DIST_M,
        SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M,
      ),
    },
  };
}

/**
 * Owns preallocated raw cascade depth atlas (for exact linear PCSS blocker search),
 * half-resolution volumetric light shaft target, and depth-rejecting bilateral upsample.
 * Zero steady-state allocations and zero shader recompiles after warmup.
 */
export class SunVisibilityPass {
  readonly tier: LookQualityTier;
  readonly tierSpec: SunVisibilityTierSpec;
  readonly uniforms: SunVisibilityUniforms;
  readonly active: boolean;

  private readonly cascadeMatrices: THREE.Matrix4[] = Array.from(
    { length: MAX_CASCADES },
    () => new THREE.Matrix4(),
  );
  private readonly invProjection = new THREE.Matrix4();
  private readonly nearFar = new THREE.Vector2(0.25, 600);
  private readonly halfTexel = new THREE.Vector2(1 / 960, 1 / 540);
  private readonly depthSyncHook: THREE.Mesh;
  private readonly syncGeo: THREE.BufferGeometry;
  private readonly syncMat: THREE.MeshBasicMaterial;

  private atlasTarget: THREE.WebGLRenderTarget | null = null;
  private atlasFbo: WebGLFramebuffer | null = null;
  private atlasTileSize = 0;
  private atlasCascades = 0;
  private atlasW = 0;
  private atlasH = 0;
  private boundRenderer: THREE.WebGLRenderer | null = null;
  private depthSyncedOnce = false;
  private syncedMaps: (THREE.RenderTarget | null)[] = Array.from(
    { length: MAX_CASCADES },
    () => null,
  );
  private readonly verifiedSrcMaps = new WeakSet<THREE.RenderTarget>();
  private depthSyncCount = 0;
  private shaftRenderCount = 0;
  private resizes = 0;
  private lastCsm: ThreeCsm | null = null;
  private pendingDirtyMask = 0b1111;

  private shaftTarget: THREE.WebGLRenderTarget | null = null;
  private shaftW = 0;
  private shaftH = 0;
  private quadGeo: THREE.PlaneGeometry | null = null;
  private shaftMat: THREE.ShaderMaterial | null = null;
  private shaftScene: THREE.Scene | null = null;
  private shaftCam: THREE.OrthographicCamera | null = null;
  private upsampleMat: THREE.ShaderMaterial | null = null;
  private upsampleScene: THREE.Scene | null = null;
  private fallbackDepth: THREE.DataTexture | null = null;

  constructor(tier: LookQualityTier) {
    this.tier = tier;
    this.tierSpec = SUN_VISIBILITY_TIERS[tier];
    this.active = tier !== 'mobile';
    this.uniforms = createUniforms(this.tierSpec);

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
      if (!this.active || !this.lastCsm) return;
      this.syncCascadeDepth(renderer, this.lastCsm, this.pendingDirtyMask);
      this.pendingDirtyMask = 0;
    };

    if (!this.active) {
      this.depthSyncHook.visible = false;
    }
  }

  get hookObject(): THREE.Mesh {
    return this.depthSyncHook;
  }

  attachToGroup(group: THREE.Group): void {
    if (this.depthSyncHook.parent !== group) group.add(this.depthSyncHook);
  }

  setSolarAngularRadius(radians: number): void {
    if (!Number.isFinite(radians) || radians <= 0) return;
    this.uniforms.uAshfoxSunVisParams.value.x = radians;
  }

  /** Preallocates the single non-compare raw depth atlas once for this CSM configuration. */
  ensureAtlas(renderer: THREE.WebGLRenderer, csm: ThreeCsm): void {
    if (!this.active) return;
    const cascades = Math.min(MAX_CASCADES, Math.max(1, csm.lights.length));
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
    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    try {
      renderer.setRenderTarget(this.atlasTarget);
      this.atlasFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) this.atlasFbo = null;
      else gl.clearBufferfv(gl.DEPTH, 0, [1.0]);
    } finally {
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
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
    this.lastCsm = csm;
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
    const daylightGate = Math.min(1, Math.max(0, (sunDir.y + 0.04) / 0.16));
    this.uniforms.uAshfoxSunVisDir.value.set(sunDir.x, sunDir.y, sunDir.z, daylightGate);
    this.uniforms.uAshfoxSunVisSunColor.value
      .copy(sunColor)
      .multiplyScalar(Math.max(0, sunIntensity));
    if (!this.active || !csm) return;
    if (renderer) this.ensureAtlas(renderer, csm);
    const count = Math.min(MAX_CASCADES, csm.lights.length);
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

  /** Blits dirty cascade depth buffers into the preallocated raw non-compare atlas. */
  syncCascadeDepth(renderer: THREE.WebGLRenderer, csm: ThreeCsm, dirtyMask = 0b1111): number {
    if (!this.active) return 0;
    this.ensureAtlas(renderer, csm);
    if (!this.atlasFbo || !this.atlasTarget) return 0;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (typeof gl.blitFramebuffer !== 'function') return 0;
    const count = Math.min(MAX_CASCADES, csm.lights.length, this.atlasCascades);
    let synced = 0;
    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    try {
      for (let i = 0; i < count; i++) {
        const srcMap = csm.lights[i]!.shadow.map;
        if (!(srcMap instanceof THREE.WebGLRenderTarget)) continue;
        const need =
          !this.depthSyncedOnce || this.syncedMaps[i] !== srcMap || (dirtyMask & (1 << i)) !== 0;
        if (!need) continue;
        renderer.setRenderTarget(srcMap);
        const srcFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
        if (!srcFbo) continue;
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.atlasFbo);
        let ready = this.verifiedSrcMaps.has(srcMap);
        if (!ready) {
          ready = gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
          if (ready) this.verifiedSrcMaps.add(srcMap);
        }
        if (ready) {
          const dstX = i * this.atlasTileSize;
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
          this.syncedMaps[i] = srcMap;
          synced += 1;
        }
      }
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
    if (synced > 0) {
      this.depthSyncedOnce = true;
      this.depthSyncCount += synced;
      this.uniforms.uAshfoxSunVisReady.value = 1;
    }
    return synced;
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
    if (!this.quadGeo) {
      this.quadGeo = new THREE.PlaneGeometry(2, 2);
      this.shaftCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const data = new Uint8Array([255, 255, 255, 255]);
      this.fallbackDepth = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
      this.fallbackDepth.needsUpdate = true;
      this.shaftMat = new THREE.ShaderMaterial({
        name: 'ashfox_sun_shafts_half',
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
        vertexShader: fullscreenVertGlsl,
        fragmentShader: `${sunVisibilityCoreGlsl}\n${shaftsFragGlsl}`,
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
          uAshfoxSunVisDir: this.uniforms.uAshfoxSunVisDir,
          uAshfoxSunVisSunColor: this.uniforms.uAshfoxSunVisSunColor,
          uAshfoxShaftParams: this.uniforms.uAshfoxShaftParams,
          uInvProjection: { value: this.invProjection },
          uCameraMatrixWorld: { value: new THREE.Matrix4() },
        },
      });
      const shaftQuad = new THREE.Mesh(this.quadGeo, this.shaftMat);
      shaftQuad.frustumCulled = false;
      this.shaftScene = new THREE.Scene();
      this.shaftScene.add(shaftQuad);

      this.upsampleMat = new THREE.ShaderMaterial({
        name: 'ashfox_sun_shafts_upsample',
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
        vertexShader: fullscreenVertGlsl,
        fragmentShader: `${sunVisibilityCoreGlsl}\n${shaftUpsampleFragGlsl}`,
        uniforms: {
          uColorTex: { value: null },
          uDepthTex: { value: this.fallbackDepth },
          uShaftTex: { value: this.shaftTarget.texture },
          uHalfTexel: { value: this.halfTexel },
          uCameraNearFar: { value: this.nearFar },
          uDepthRejectSigmaM: { value: SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M },
          uShaftIntensity: { value: 1 },
        },
      });
      const upQuad = new THREE.Mesh(this.quadGeo, this.upsampleMat);
      upQuad.frustumCulled = false;
      this.upsampleScene = new THREE.Scene();
      this.upsampleScene.add(upQuad);
    }
    if (this.upsampleMat) {
      this.upsampleMat.uniforms.uShaftTex!.value = this.shaftTarget.texture;
    }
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
    if (!this.active) return null;
    this.ensureShaftResources(fullWidth, fullHeight);
    if (!this.shaftTarget || !this.shaftMat || !this.shaftScene || !this.shaftCam) return null;
    const p = this.uniforms.uAshfoxShaftParams.value;
    if (options?.extinction !== undefined) p.x = options.extinction;
    if (options?.anisotropyG !== undefined) p.y = options.anisotropyG;
    if (options?.maxDistM !== undefined) p.z = options.maxDistM;
    if (options?.depthRejectSigmaM !== undefined) p.w = options.depthRejectSigmaM;
    this.invProjection.copy(camera.projectionMatrix).invert();
    (this.shaftMat.uniforms.uCameraMatrixWorld!.value as THREE.Matrix4).copy(camera.matrixWorld);
    this.shaftMat.uniforms.uDepthTex!.value = depthTexture;
    this.nearFar.set(camera.near, camera.far);

    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevAutoClear = renderer.autoClear;
    try {
      renderer.autoClear = false;
      renderer.setRenderTarget(this.shaftTarget);
      renderer.render(this.shaftScene, this.shaftCam);
      this.shaftRenderCount += 1;
    } finally {
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
    return this.shaftTarget;
  }

  /** Composites half-res shafts onto `destination` using depth-rejecting bilateral upsampling. */
  compositeShafts(
    renderer: THREE.WebGLRenderer,
    destination: THREE.WebGLRenderTarget | null,
    colorTexture: THREE.Texture,
    depthTexture: THREE.Texture,
    intensity = 1,
  ): void {
    if (
      !this.active ||
      !this.shaftTarget ||
      !this.upsampleMat ||
      !this.upsampleScene ||
      !this.shaftCam
    ) {
      return;
    }
    this.upsampleMat.uniforms.uColorTex!.value = colorTexture;
    this.upsampleMat.uniforms.uDepthTex!.value = depthTexture;
    this.upsampleMat.uniforms.uDepthRejectSigmaM!.value = this.uniforms.uAshfoxShaftParams.value.w;
    this.upsampleMat.uniforms.uShaftIntensity!.value = intensity;

    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevAutoClear = renderer.autoClear;
    try {
      renderer.autoClear = false;
      renderer.setRenderTarget(destination);
      renderer.render(this.upsampleScene, this.shaftCam);
    } finally {
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
  }

  getShaftTarget(): THREE.WebGLRenderTarget | null {
    return this.shaftTarget;
  }

  getMetrics(): SunVisibilityMetrics {
    const atlasBytes = this.atlasW * this.atlasH * BYTES_PER_DEPTH24;
    const shaftBytes = this.shaftW * this.shaftH * BYTES_PER_RGBA16F;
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
      totalBytes: atlasBytes + shaftBytes,
      depthSyncCount: this.depthSyncCount,
      shaftRenderCount: this.shaftRenderCount,
      resizes: this.resizes,
    };
  }

  private disposeAtlas(): void {
    this.uniforms.uAshfoxSunDepthAtlas.value = null;
    this.uniforms.uAshfoxSunVisReady.value = 0;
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

  dispose(): void {
    this.disposeAtlas();
    this.shaftTarget?.dispose();
    this.shaftTarget = null;
    this.shaftW = 0;
    this.shaftH = 0;
    this.quadGeo?.dispose();
    this.quadGeo = null;
    this.shaftMat?.dispose();
    this.shaftMat = null;
    this.upsampleMat?.dispose();
    this.upsampleMat = null;
    this.fallbackDepth?.dispose();
    this.fallbackDepth = null;
    this.shaftScene = null;
    this.upsampleScene = null;
    this.shaftCam = null;
    this.depthSyncHook.removeFromParent();
    this.syncGeo.dispose();
    this.syncMat.dispose();
    this.lastCsm = null;
    this.boundRenderer = null;
  }
}
