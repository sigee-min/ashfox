import { WorldSsr } from './worldSsr';
import * as THREE from 'three';
import type { ResolvedCamera } from '../../spec/camera';
import type { LookQualitySpec } from '../../spec/look';
import { POINT_SHADOW_FACE_COUNT, POINT_SHADOW_MAP_SIZE } from '../../spec/pointShadows';
import type { WaterTuningSpec } from '../../spec/water';
import { threeAdapter } from './adapter';
import type { getActiveWorldPostLook } from './worldAtmo';
import {
  createPostMaterial,
  postTarget,
  POST_HDR_BYTES_PER_PIXEL,
  setPostDefine,
  type DrawWorldPost,
} from './worldPostDraw';
import { DOF_FIXED_BYTES, dofBytesPerPixel, WorldCameraDof } from './worldCameraDof';
import { EXPOSURE_FIXED_BYTES, exposureBytesPerPixel, WorldCameraMeter } from './worldCameraMeter';
import { WORLD_GRADE_LUT_DEFINES, WorldGradeLut } from './worldGradeLut';
import { type WorldVolumeLighting, WorldVolumetrics, volumetricBytesPerPixel } from './worldVolume';

function dofEnabled(
  tier: LookQualitySpec,
  intent: ResolvedCamera | undefined,
): intent is ResolvedCamera {
  return Boolean(tier.dofScale && intent && intent.maxCocPx > 0);
}

function postBytesPerPixel(tier: LookQualitySpec, intent: ResolvedCamera | undefined): number {
  // HDR and depth per resolved opaque pixel, per MSAA sample, and per water composite pixel.
  const sceneAndRefraction = 12 * (2 + tier.msaaSamples);
  // Quarter-resolution bloom starts at 1/16 of the pixels and each mip adds one quarter.
  const bloomArea = (1 - 4 ** -tier.bloomMips) / 12;
  return (
    sceneAndRefraction +
    POST_HDR_BYTES_PER_PIXEL * (tier.gtaoScale ** 2 + bloomArea) +
    volumetricBytesPerPixel(tier) +
    (tier.ssrScale
      ? POST_HDR_BYTES_PER_PIXEL * tier.ssrScale ** 2 + (4 / 3) * (1 - 4 ** -tier.ssrHizLevels)
      : 0) +
    (dofEnabled(tier, intent) ? dofBytesPerPixel(tier.dofScale) : 0) +
    (intent?.exposure.mode === 'auto' ? exposureBytesPerPixel(tier.exposureMeterScale) : 0)
  );
}

export function fitWorldPostSize(
  width: number,
  height: number,
  tier: LookQualitySpec,
  maxTextureSize: number,
  out: THREE.Vector2,
  intent: ResolvedCamera | undefined,
): void {
  const cascades = tier.csmCascades * tier.csmMapSize ** 2;
  const pointFaces = tier.shadowedPointLights * 2 * POINT_SHADOW_FACE_COUNT;
  const shadowBytes = 8 * (cascades + pointFaces * POINT_SHADOW_MAP_SIZE ** 2);
  const environmentBytes = 8 * 768 * 1024;
  const smallMipPadding = 8 * (tier.bloomMips + 1);
  const exposurePadding =
    intent?.exposure.mode === 'auto' ? EXPOSURE_FIXED_BYTES + exposureBytesPerPixel(1) : 0;
  const dofPadding = dofEnabled(tier, intent) ? DOF_FIXED_BYTES + dofBytesPerPixel(1) : 0;
  // Each R32F Hi-Z level rounds both axes up. Bound the extra edge texels.
  const hizPadding = tier.ssrScale
    ? 4 * ((width + height) * tier.renderScale + tier.ssrHizLevels)
    : 0;
  const available =
    tier.postBudgetMiB * 1024 ** 2 -
    shadowBytes -
    environmentBytes -
    hizPadding -
    smallMipPadding -
    exposurePadding -
    dofPadding;
  const scale = Math.min(
    tier.renderScale,
    Math.sqrt(available / (width * height * postBytesPerPixel(tier, intent))),
    maxTextureSize / Math.max(width, height),
  );
  out.set(Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale)));
}

/** Owns fullscreen programs and transient targets following the resolved scene/water pass. */
export class WorldPostEffects {
  private readonly ssr: WorldSsr | null;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly triangle: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly ao: THREE.ShaderMaterial | null;
  private readonly volumetric: WorldVolumetrics | null;
  private readonly prefilter: THREE.ShaderMaterial;
  private readonly down: THREE.ShaderMaterial;
  private readonly up: THREE.ShaderMaterial;
  private readonly grade: THREE.ShaderMaterial;
  private readonly gradeLut = new WorldGradeLut();
  private cameraId: number | undefined;
  private cameraIntent: ResolvedCamera | undefined;
  private meter: WorldCameraMeter | null = null;
  private dof: WorldCameraDof | null = null;
  private readonly drawPost: DrawWorldPost = (material, target) => this.draw(material, target);
  private aoTarget: THREE.WebGLRenderTarget | null = null;
  private readonly mips: THREE.WebGLRenderTarget[] = [];

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly tier: LookQualitySpec,
    water: WaterTuningSpec,
    coverage: boolean,
  ) {
    this.ssr = tier.ssrScale ? new WorldSsr(tier) : null;
    const shaders = threeAdapter().shaders;
    this.volumetric = tier.volumetricScale ? new WorldVolumetrics(tier) : null;
    const reflection = { value: null };
    const ssrDefines: Record<string, number> = this.ssr ? { ASHFOX_POST_SSR: 1 } : {};
    this.prefilter = createPostMaterial(
      'AshfoxBloomPrefilter',
      shaders.worldDofComposite + shaders.worldBloomFrag,
      {
        tReflection: reflection,
        tBloomSource: { value: null },
        uBloomSize: { value: new THREE.Vector2() },
        uBloomThreshold: { value: 0 },
      },
      {
        ...ssrDefines,
        ASHFOX_BLOOM_PREFILTER: 1,
      },
    );
    this.down = createPostMaterial('AshfoxBloomDownsample', shaders.worldBloomFrag, {
      tBloomSource: { value: null },
    });
    this.up = createPostMaterial('AshfoxBloomUpsample', shaders.worldBloomFrag, {
      tBloomSource: { value: null },
    });
    // Blend into the previous downsample without reading that draw's destination.
    this.up.blending = THREE.CustomBlending;
    this.up.blendSrc = THREE.OneFactor;
    this.up.blendDst = THREE.OneFactor;
    this.down.precision = this.up.precision = 'mediump';
    this.ao = tier.gtaoScale ? this.createAo(shaders.worldGtaoFrag) : null;
    this.grade = this.createGrade(water, reflection, ssrDefines);
    setPostDefine(this.grade, 'ASHFOX_POST_COVERAGE', coverage);
    this.grade.precision = 'mediump';
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
    );
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this.triangle = new THREE.Mesh(geometry, this.grade);
    this.triangle.frustumCulled = false;
    this.scene.add(this.triangle);
  }

  private createGrade(
    water: WaterTuningSpec,
    reflection: THREE.IUniform<THREE.Texture | null>,
    ssrDefines: Record<string, number>,
  ): THREE.ShaderMaterial {
    const shaders = threeAdapter().shaders;
    return createPostMaterial(
      'AshfoxWorldGradeShader',
      shaders.gradeHeader(water) + shaders.worldDofComposite + shaders.worldGradeFrag,
      {
        tVolumeColor: { value: null },
        tVolumeDepth: { value: null },
        uVolumeProjectionInverse: { value: null },
        uVolumeReversedDepth: { value: false },
        tReflection: reflection,
        tDepth: { value: null },
        uInverse: { value: null },
        uReverse: { value: false },
        tDiffuse: { value: null },
        tPostEffects: { value: null },
        uBloomIntensity: { value: 0 },
        tGradeLut: { value: null },
        uExposureBias: { value: 0 },
        tAdaptedExposure: { value: null },
        uUnderwater: { value: 0 },
        uUnderwaterTime: { value: 0 },
      },
      {
        ...ssrDefines,
        ...WORLD_GRADE_LUT_DEFINES,
        ...(this.ao ? { ASHFOX_POST_GTAO: 1 } : {}),
      },
    );
  }

  private createAo(shader: string): THREE.ShaderMaterial {
    return createPostMaterial(
      'AshfoxWorldGtao',
      shader,
      {
        tSceneDepth: { value: null },
        uPostProjectionInverse: { value: null },
        uDepthTexel: { value: new THREE.Vector2() },
        uGtaoTexel: { value: new THREE.Vector2() },
        uReversedPostDepth: { value: false },
      },
      { ASHFOX_GTAO_STEPS: this.tier.gtaoScale === 0.5 ? 4 : 2 },
    );
  }

  setSize(width: number, height: number): void {
    this.releaseTargets();
    this.meter?.setSize(width, height, this.tier.exposureMeterScale);
    if (this.dof) {
      this.dof.setSize(width, height);
      this.dof.bindComposite(this.prefilter);
      this.dof.bindComposite(this.grade);
    }
    this.ssr?.setSize(width, height);
    if (this.ao) this.aoTarget = postTarget(width, height, this.tier.gtaoScale);
    for (let level = 0; level < this.tier.bloomMips; level++) {
      this.mips.push(postTarget(width, height, 1 / 2 ** (level + 2)));
    }
  }

  private draw(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.triangle.material = material;
    this.renderer.autoClear = false;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.scene, this.camera);
  }

  private drawAo(source: THREE.WebGLRenderTarget, camera: THREE.Camera): void {
    const { ao, aoTarget } = this;
    if (!ao || !aoTarget) return;
    ao.uniforms.tSceneDepth!.value = source.depthTexture;
    ao.uniforms.uPostProjectionInverse!.value = camera.projectionMatrixInverse;
    ao.uniforms.uReversedPostDepth!.value = camera.reversedDepth;
    ao.uniforms.uDepthTexel!.value.set(1 / source.width, 1 / source.height);
    ao.uniforms.uGtaoTexel!.value.set(1 / aoTarget.width, 1 / aoTarget.height);
    this.draw(ao, aoTarget);
  }

  private drawBloom(source: THREE.WebGLRenderTarget, threshold: number, dt: number): void {
    this.prefilter.uniforms.uBloomThreshold!.value = threshold;
    const first = this.mips[0]!;
    this.prefilter.uniforms.uBloomSize!.value.set(first.width, first.height);
    this.prefilter.uniforms.tBloomSource!.value = source.texture;
    this.draw(this.prefilter, first);
    this.grade.uniforms.tAdaptedExposure!.value =
      this.meter?.render(this.drawPost, first.texture, this.cameraIntent!.exposure, dt) ?? null;
    for (let level = 1; level < this.mips.length; level++) {
      this.down.uniforms.tBloomSource!.value = this.mips[level - 1]!.texture;
      this.draw(this.down, this.mips[level]!);
    }
    for (let level = this.mips.length - 1; level > 0; level--) {
      const mip = this.mips[level]!;
      this.up.uniforms.tBloomSource!.value = mip.texture;
      this.draw(this.up, this.mips[level - 1]!);
    }
    if (this.aoTarget) {
      // Upsample RGB into the AO attachment. Additive blending preserves its
      // visibility in alpha, so the screen composite only fetches it once.
      this.up.uniforms.tBloomSource!.value = this.mips[0]!.texture;
      this.draw(this.up, this.aoTarget);
    }
  }

  private configureCamera(
    cameraId: number,
    intent: ResolvedCamera | undefined,
    width: number,
    height: number,
  ): void {
    // Independent capture views share a lens preset but start with fresh exposure and focus.
    if (this.cameraId === cameraId && this.cameraIntent === intent) return;
    this.resetCamera();
    this.cameraId = cameraId;
    this.cameraIntent = intent;
    if (intent?.exposure.mode === 'auto') {
      this.meter = new WorldCameraMeter();
      this.meter.setSize(width, height, this.tier.exposureMeterScale);
    }
    if (dofEnabled(this.tier, intent)) {
      this.dof = new WorldCameraDof(this.tier, intent, this.grade.uniforms.tReflection!);
      this.dof.setSize(width, height);
      this.dof.bindComposite(this.prefilter);
      this.dof.bindComposite(this.grade);
    }
  }

  resetCamera(): void {
    this.cameraId = undefined;
    this.cameraIntent = undefined;
    this.meter?.dispose();
    if (this.dof) {
      this.dof.unbindComposite(this.prefilter);
      this.dof.unbindComposite(this.grade);
      this.dof.dispose();
    }
    this.meter = this.dof = null;
    this.grade.uniforms.tAdaptedExposure!.value = null;
  }

  private drawCameraEffects(
    source: THREE.WebGLRenderTarget,
    camera: THREE.Camera,
    threshold: number,
    subject: THREE.Vector3 | undefined,
    dt: number,
  ): void {
    const useDof = Boolean(
      this.dof && source.depthTexture && camera instanceof THREE.PerspectiveCamera,
    );
    setPostDefine(this.grade, 'ASHFOX_POST_DOF', useDof);
    setPostDefine(this.prefilter, 'ASHFOX_POST_DOF', useDof);
    setPostDefine(this.prefilter, 'ASHFOX_BLOOM_METER', this.meter !== null);
    setPostDefine(this.grade, 'ASHFOX_POST_AUTO_EXPOSURE', this.meter !== null);
    // AO, SSR and volumetrics precede the lens. Bloom operates on its output.
    if (useDof) this.dof!.render(this.drawPost, source, camera, subject, dt);
    this.drawBloom(source, threshold, dt);
  }

  renderVolume(
    opaque: THREE.WebGLRenderTarget,
    camera: THREE.Camera,
    lighting: WorldVolumeLighting | undefined,
  ): void {
    // Water writes its own depth. Keep the opaque depth for both integration and upsampling.
    const volume = this.volumetric?.render(this.renderer, opaque, camera, lighting, this.drawPost);
    setPostDefine(this.grade, 'ASHFOX_POST_VOLUME', Boolean(volume));
    const uniforms = this.grade.uniforms;
    uniforms.tVolumeColor!.value = volume ?? null;
    uniforms.tVolumeDepth!.value = opaque.depthTexture;
    uniforms.uVolumeProjectionInverse!.value = camera.projectionMatrixInverse;
    uniforms.uVolumeReversedDepth!.value = camera.reversedDepth;
  }

  render(
    world: THREE.Scene,
    active: ReturnType<typeof getActiveWorldPostLook>,
    source: THREE.WebGLRenderTarget,
    opaque: THREE.WebGLRenderTarget,
    camera: THREE.Camera,
    underwater: number,
    underwaterTime: number,
    dt: number,
    intent: ResolvedCamera | undefined,
    subject: THREE.Vector3 | undefined,
  ): void {
    const grade = active?.atmosphere?.grade;
    const bloom = active?.atmosphere?.bloom;
    this.configureCamera(camera.id, intent, source.width, source.height);
    const uniforms = this.grade.uniforms;
    if (this.ssr) {
      uniforms.tReflection!.value = this.ssr.render(this.drawPost, world, camera, source);
      uniforms.tDepth!.value = source.depthTexture;
      uniforms.uInverse!.value = camera.projectionMatrixInverse;
      uniforms.uReverse!.value = camera.reversedDepth;
    }
    this.drawAo(opaque, camera);
    this.drawCameraEffects(source, camera, bloom?.threshold ?? 0, subject, dt);
    uniforms.tDiffuse!.value = source.texture;
    uniforms.tPostEffects!.value = (this.aoTarget ?? this.mips[0]!).texture;
    uniforms.uBloomIntensity!.value = (bloom?.intensity ?? 0) / this.mips.length;
    uniforms.uExposureBias!.value =
      intent?.exposure.targetEv ?? active?.atmosphere?.exposureEv ?? 0;
    uniforms.tGradeLut!.value = this.gradeLut.resolve(grade);
    uniforms.uUnderwater!.value = underwater;
    uniforms.uUnderwaterTime!.value = underwaterTime;
    setPostDefine(this.grade, 'ASHFOX_POST_UNDERWATER', underwater > 0.001);
    this.draw(this.grade, null);
  }

  private releaseTargets(): void {
    this.aoTarget?.dispose();
    this.aoTarget = null;
    for (const mip of this.mips) mip.dispose();
    this.mips.length = 0;
  }

  dispose(): void {
    this.resetCamera();
    this.releaseTargets();
    this.ssr?.dispose();
    this.triangle.geometry.dispose();
    this.ao?.dispose();
    this.volumetric?.dispose();
    this.prefilter.dispose();
    this.down.dispose();
    this.up.dispose();
    this.grade.uniforms.tGradeLut!.value = null;
    this.grade.dispose();
    this.gradeLut.dispose();
  }
}
