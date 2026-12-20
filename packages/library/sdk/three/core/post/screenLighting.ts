/**
 * Depth/normal-aware pixel SSGI and metric contact shadow pass weighted against W1 voxel GI.
 */
import * as THREE from 'three';
import type { LookQualityTier } from '../../../spec/look';
import screenLightingGlsl from '../../adapters/v185/shaders/screenLighting.glsl';
import ddaGlsl from '../../adapters/v185/shaders/voxelGi/dda.glsl';
import { parseGlslSections } from '../glslSections';
import { GI_MAX_BRICKS, type Phase2ProducerBundle } from '../temporalCamera/frame/contracts';
import { MAX_AREA_LIGHTS, createEmptyRay3DTex } from '../voxelGi/rayGrid';

interface ScreenLightTierConfig {
  readonly directions: number;
  readonly steps: number;
  readonly radiusM: number;
  readonly contactRadiusM: number;
  readonly ssgiIntensity: number;
  readonly contactStrength: number;
  readonly historyAlpha: number;
}

const SCREEN_LIGHT_TIERS: Readonly<Record<LookQualityTier, ScreenLightTierConfig>> = {
  ultra: {
    directions: 8,
    steps: 6,
    radiusM: 3.8,
    contactRadiusM: 0.6,
    ssgiIntensity: 0.85,
    contactStrength: 0.78,
    historyAlpha: 0.14,
  },
  high: {
    directions: 6,
    steps: 4,
    radiusM: 3.2,
    contactRadiusM: 0.52,
    ssgiIntensity: 0.75,
    contactStrength: 0.72,
    historyAlpha: 0.16,
  },
  balanced: {
    directions: 4,
    steps: 3,
    radiusM: 2.4,
    contactRadiusM: 0.42,
    ssgiIntensity: 0.62,
    contactStrength: 0.6,
    historyAlpha: 0.2,
  },
  mobile: {
    directions: 0,
    steps: 0,
    radiusM: 0,
    contactRadiusM: 0,
    ssgiIntensity: 0,
    contactStrength: 0,
    historyAlpha: 1,
  },
};

const EMPTY_BRICK_KEYS: THREE.Vector4[] = Array.from(
  { length: GI_MAX_BRICKS },
  () => new THREE.Vector4(0, 0, 0, -1),
);

/**
 * Pooled pre-resolve screen lighting executor (SSGI + contact shadows).
 * Feeds corrected linear scene HDR color into TAA and composite.
 */
export class PostScreenLightingPass {
  private readonly traceMat: THREE.ShaderMaterial;
  private readonly blurMat: THREE.ShaderMaterial;
  private readonly temporalMat: THREE.ShaderMaterial;
  private readonly applyMat: THREE.ShaderMaterial;
  private readonly axisX = new THREE.Vector2(1, 0);
  private readonly axisY = new THREE.Vector2(0, 1);
  private readonly ssrTexelTmp = new THREE.Vector2(1, 1);
  private readonly projTmp = new THREE.Matrix4();
  private readonly invProjTmp = new THREE.Matrix4();
  private readonly invViewTmp = new THREE.Matrix4();
  private readonly giInvWorldTmp = new THREE.Matrix4();
  private readonly giAtlasSizeTmp = new THREE.Vector2(1, 1);
  private readonly giGridTmp = new THREE.Vector4(8, 1, 1, 8);
  private readonly giOriginTmp = new THREE.Vector4(0, 0, 0, 0);
  private readonly lightDirTmp = new THREE.Vector4(0, 1, 0, 0);
  private readonly lightVecTmp = new THREE.Vector3();
  private readonly viewRotTmp = new THREE.Matrix3();
  private readonly raySunColorTmp = new THREE.Vector3(1, 0.96, 0.88);
  private readonly fallbackRay3D = createEmptyRay3DTex();
  private readonly emptyAreaPos = Array.from(
    { length: MAX_AREA_LIGHTS },
    () => new THREE.Vector4(),
  );
  private readonly emptyAreaCol = Array.from(
    { length: MAX_AREA_LIGHTS },
    () => new THREE.Vector4(),
  );

  private historyRead = 0;
  private historyHasData = false;
  private phaseIndex = 0;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly fallbackTex: THREE.DataTexture,
    private readonly quadMesh: THREE.Mesh,
    private readonly quadScene: THREE.Scene,
    private readonly quadCam: THREE.OrthographicCamera,
  ) {
    const sections = parseGlslSections(screenLightingGlsl);
    const core = sections.screenLightCore!;
    const vert = sections.quadVert!;

    this.traceMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: vert,
      fragmentShader: `#define ASHFOX_VOXEL_DDA_AVAILABLE 1\n${ddaGlsl}\n${core}\n${sections.screenLightTraceFrag!}`,
      uniforms: {
        uAshfoxRayIndirection3D: { value: this.fallbackRay3D },
        uAshfoxRayGeom3D: { value: this.fallbackRay3D },
        uAshfoxRayEmissive3D: { value: this.fallbackRay3D },
        uAshfoxRayOriginBrick: { value: new THREE.Vector3(0, 0, 0) },
        uAshfoxRayIndirSize: { value: new THREE.Vector3(1, 1, 1) },
        uAshfoxRayPoolBricks: { value: new THREE.Vector3(1, 1, 1) },
        uAshfoxRayReady: { value: 0 },
        uAshfoxRayMaxSteps: { value: 0 },
        uAshfoxRayMaxReach: { value: 0 },
        uAshfoxRayGiRays: { value: 0 },
        uAshfoxRayShadowRays: { value: 0 },
        uAshfoxRaySkyBounce: { value: new THREE.Vector3(0.36, 0.42, 0.56) },
        uAshfoxRayGroundBounce: { value: new THREE.Vector3(0.22, 0.2, 0.18) },
        uAshfoxAreaLightCount: { value: 0 },
        uAshfoxAreaLightPosRadius: { value: this.emptyAreaPos },
        uAshfoxAreaLightColorExt: { value: this.emptyAreaCol },
        uAshfoxRaySunColor: { value: this.raySunColorTmp },
        uSceneColorTex: { value: this.fallbackTex },
        uDepthNormalTex: { value: this.fallbackTex },
        uMaterialTex: { value: this.fallbackTex },
        uEmissiveTex: { value: this.fallbackTex },
        uProj: { value: this.projTmp },
        uInvProj: { value: this.invProjTmp },
        uInvView: { value: this.invViewTmp },
        uTexelSize: { value: this.ssrTexelTmp },
        uDirections: { value: 6 },
        uSteps: { value: 4 },
        uRadiusM: { value: 2.2 },
        uContactRadiusM: { value: 0.4 },
        uFramePhase: { value: 0 },
        uLightDirView: { value: this.lightDirTmp },
        uAshfoxGiReady: { value: 0 },
        uAshfoxGiRadianceDecode: { value: 1 },
        uAshfoxGiPacked: { value: this.fallbackTex },
        uAshfoxGiAtlasSize: { value: this.giAtlasSizeTmp },
        uAshfoxGiGrid: { value: this.giGridTmp },
        uAshfoxGiOrigin: { value: this.giOriginTmp },
        uAshfoxGiInvWorld: { value: this.giInvWorldTmp },
        uAshfoxGiBrickKeys: { value: EMPTY_BRICK_KEYS },
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });

    this.blurMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: vert,
      fragmentShader: `${core}\n${sections.screenLightBlurFrag!}`,
      uniforms: {
        uSourceTex: { value: this.fallbackTex },
        uDepthNormalTex: { value: this.fallbackTex },
        uMaterialTex: { value: this.fallbackTex },
        uEmissiveTex: { value: this.fallbackTex },
        uAxis: { value: this.axisX },
        uTexelSize: { value: this.ssrTexelTmp },
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });

    this.temporalMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: vert,
      fragmentShader: `${core}\n${sections.screenLightTemporalFrag!}`,
      uniforms: {
        uCurrTex: { value: this.fallbackTex },
        uHistoryTex: { value: this.fallbackTex },
        uDepthNormalTex: { value: this.fallbackTex },
        uPrevDepthNormalTex: { value: this.fallbackTex },
        uVelocityTex: { value: this.fallbackTex },
        uTexelSize: { value: this.ssrTexelTmp },
        uHistoryValid: { value: 0 },
        uHistoryAlpha: { value: 0.16 },
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });

    this.applyMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: vert,
      fragmentShader: `${core}\n${sections.screenLightApplyFrag!}`,
      uniforms: {
        uSceneColorTex: { value: this.fallbackTex },
        uScreenLightTex: { value: this.fallbackTex },
        uDepthNormalTex: { value: this.fallbackTex },
        uMaterialTex: { value: this.fallbackTex },
        uEmissiveTex: { value: this.fallbackTex },
        uGtaoTex: { value: this.fallbackTex },
        uSsrTexelSize: { value: this.ssrTexelTmp },
        uSsgiIntensity: { value: 0.78 },
        uContactStrength: { value: 0.65 },
        uUseGtao: { value: 1 },
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });
  }

  resetHistory(): void {
    this.historyHasData = false;
    this.phaseIndex = 0;
  }

  private draw(mat: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget): void {
    this.quadMesh.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quadScene, this.quadCam);
  }

  private syncProducers(camera: THREE.PerspectiveCamera, producers?: Phase2ProducerBundle): void {
    const tu = this.traceMat.uniforms;
    this.invViewTmp.copy(camera.matrixWorld);
    const gi = producers && !producers.isDisposed() ? producers.giUniforms : undefined;
    if (gi && gi.uAshfoxGiReady.value > 0.5 && gi.uAshfoxGiPacked.value) {
      tu.uAshfoxGiReady!.value = 1;
      const decode = gi.uAshfoxGiRadianceDecode.value;
      tu.uAshfoxGiRadianceDecode!.value = Number.isFinite(decode) && decode > 0 ? decode : 1;
      tu.uAshfoxGiPacked!.value = gi.uAshfoxGiPacked.value;
      this.giAtlasSizeTmp.copy(gi.uAshfoxGiAtlasSize.value);
      this.giGridTmp.copy(gi.uAshfoxGiGrid.value);
      this.giOriginTmp.copy(gi.uAshfoxGiOrigin.value);
      this.giInvWorldTmp.copy(gi.uAshfoxGiInvWorld.value);
      tu.uAshfoxGiBrickKeys!.value = gi.uAshfoxGiBrickKeys.value;
    } else {
      tu.uAshfoxGiReady!.value = 0;
      tu.uAshfoxGiRadianceDecode!.value = 1;
      tu.uAshfoxGiPacked!.value = this.fallbackTex;
      this.giOriginTmp.set(0, 0, 0, 0);
      tu.uAshfoxGiBrickKeys!.value = EMPTY_BRICK_KEYS;
    }
    const sun = producers && !producers.isDisposed() ? producers.sunVisibility : undefined;
    if (sun?.active && sun.uniforms.uAshfoxSunVisDir.value.w > 0.001) {
      const d = sun.uniforms.uAshfoxSunVisDir.value;
      const sc = sun.uniforms.uAshfoxSunVisSunColor.value;
      this.viewRotTmp.setFromMatrix4(camera.matrixWorldInverse);
      this.lightVecTmp.set(d.x, d.y, d.z).applyMatrix3(this.viewRotTmp).normalize();
      this.lightDirTmp.set(this.lightVecTmp.x, this.lightVecTmp.y, this.lightVecTmp.z, d.w);
      this.raySunColorTmp.set(sc.r * d.w, sc.g * d.w, sc.b * d.w);
    } else {
      this.lightDirTmp.set(0, 1, 0, 0);
      this.raySunColorTmp.set(0, 0, 0);
    }
    const ray = producers && !producers.isDisposed() ? producers.rayUniforms : undefined;
    if (ray && ray.uAshfoxRayReady.value > 0.5) {
      tu.uAshfoxRayIndirection3D!.value = ray.uAshfoxRayIndirection3D.value;
      tu.uAshfoxRayGeom3D!.value = ray.uAshfoxRayGeom3D.value;
      tu.uAshfoxRayEmissive3D!.value = ray.uAshfoxRayEmissive3D.value;
      (tu.uAshfoxRayOriginBrick!.value as THREE.Vector3).copy(ray.uAshfoxRayOriginBrick.value);
      (tu.uAshfoxRayIndirSize!.value as THREE.Vector3).copy(ray.uAshfoxRayIndirSize.value);
      (tu.uAshfoxRayPoolBricks!.value as THREE.Vector3).copy(ray.uAshfoxRayPoolBricks.value);
      tu.uAshfoxRayReady!.value = ray.uAshfoxRayReady.value;
      tu.uAshfoxRayMaxSteps!.value = ray.uAshfoxRayMaxSteps.value;
      tu.uAshfoxRayMaxReach!.value = ray.uAshfoxRayMaxReach.value;
      tu.uAshfoxRayGiRays!.value = ray.uAshfoxRayGiRays.value;
      tu.uAshfoxRayShadowRays!.value = ray.uAshfoxRayShadowRays.value;
      (tu.uAshfoxRaySkyBounce!.value as THREE.Vector3).copy(ray.uAshfoxRaySkyBounce.value);
      (tu.uAshfoxRayGroundBounce!.value as THREE.Vector3).copy(ray.uAshfoxRayGroundBounce.value);
      tu.uAshfoxAreaLightCount!.value = ray.uAshfoxAreaLightCount.value;
      tu.uAshfoxAreaLightPosRadius!.value = ray.uAshfoxAreaLightPosRadius.value;
      tu.uAshfoxAreaLightColorExt!.value = ray.uAshfoxAreaLightColorExt.value;
    } else {
      tu.uAshfoxRayReady!.value = 0;
      tu.uAshfoxAreaLightCount!.value = 0;
    }
  }

  /** Executes trace + bilateral blur + temporal accumulate + apply. Returns passes executed. */
  render(
    sceneColorTex: THREE.Texture,
    gbuffer: THREE.WebGLRenderTarget,
    prevDepthNormal: THREE.WebGLRenderTarget,
    velocityTex: THREE.Texture,
    gtaoTex: THREE.Texture,
    screenLightA: THREE.WebGLRenderTarget,
    screenLightB: THREE.WebGLRenderTarget,
    screenLightScratch: THREE.WebGLRenderTarget,
    sceneLit: THREE.WebGLRenderTarget,
    camera: THREE.PerspectiveCamera,
    proj: THREE.Matrix4,
    invProj: THREE.Matrix4,
    tier: LookQualityTier,
    useGtao: boolean,
    reset: boolean,
    producers?: Phase2ProducerBundle,
  ): number {
    const cfg = SCREEN_LIGHT_TIERS[tier];
    if (cfg.directions <= 0) return 0;

    const [dnTex, matTex, emTex] = gbuffer.textures as THREE.Texture[];
    const [readSl, writeSl] =
      this.historyRead === 0 ? [screenLightA, screenLightB] : [screenLightB, screenLightA];

    this.ssrTexelTmp.set(1 / Math.max(1, gbuffer.width), 1 / Math.max(1, gbuffer.height));
    this.projTmp.copy(proj);
    this.invProjTmp.copy(invProj);
    this.syncProducers(camera, producers);

    const tu = this.traceMat.uniforms;
    tu.uSceneColorTex!.value = sceneColorTex;
    tu.uDepthNormalTex!.value = dnTex!;
    tu.uMaterialTex!.value = matTex!;
    tu.uEmissiveTex!.value = emTex!;
    tu.uDirections!.value = cfg.directions;
    tu.uSteps!.value = cfg.steps;
    tu.uRadiusM!.value = cfg.radiusM;
    tu.uContactRadiusM!.value = cfg.contactRadiusM;
    tu.uFramePhase!.value = reset ? 0 : this.phaseIndex;
    this.draw(this.traceMat, screenLightScratch);

    const bu = this.blurMat.uniforms;
    bu.uDepthNormalTex!.value = dnTex!;
    bu.uMaterialTex!.value = matTex!;
    bu.uEmissiveTex!.value = emTex!;
    bu.uSourceTex!.value = screenLightScratch.texture;
    bu.uAxis!.value = this.axisX;
    this.draw(this.blurMat, writeSl);
    bu.uSourceTex!.value = writeSl.texture;
    bu.uAxis!.value = this.axisY;
    this.draw(this.blurMat, screenLightScratch);

    const eu = this.temporalMat.uniforms;
    eu.uCurrTex!.value = screenLightScratch.texture;
    eu.uHistoryTex!.value = readSl.texture;
    eu.uDepthNormalTex!.value = dnTex!;
    eu.uPrevDepthNormalTex!.value = prevDepthNormal.texture;
    eu.uVelocityTex!.value = velocityTex;
    eu.uHistoryValid!.value = reset || !this.historyHasData ? 0 : 1;
    eu.uHistoryAlpha!.value = cfg.historyAlpha;
    this.draw(this.temporalMat, writeSl);

    const au = this.applyMat.uniforms;
    au.uSceneColorTex!.value = sceneColorTex;
    au.uScreenLightTex!.value = writeSl.texture;
    au.uDepthNormalTex!.value = dnTex!;
    au.uMaterialTex!.value = matTex!;
    au.uEmissiveTex!.value = emTex!;
    au.uGtaoTex!.value = gtaoTex;
    au.uSsgiIntensity!.value = cfg.ssgiIntensity;
    au.uContactStrength!.value = cfg.contactStrength;
    au.uUseGtao!.value = useGtao ? 1 : 0;
    this.draw(this.applyMat, sceneLit);

    this.historyRead = 1 - this.historyRead;
    this.historyHasData = true;
    this.phaseIndex = (this.phaseIndex + 1) % 8;
    return 5;
  }

  dispose(): void {
    this.fallbackRay3D.dispose();
    this.traceMat.dispose();
    this.blurMat.dispose();
    this.temporalMat.dispose();
    this.applyMat.dispose();
  }
}
