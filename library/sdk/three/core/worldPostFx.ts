import * as THREE from 'three';
import type { LookQualitySpec } from '../../spec/look';
import { POINT_SHADOW_FACE_COUNT, POINT_SHADOW_MAP_SIZE } from '../../spec/pointShadows';
import type { WaterTuningSpec } from '../../spec/water';
import { threeAdapter } from './adapter';
import { getActiveWorldPostLook } from './worldAtmo';
import { WORLD_GRADE_LUT_DEFINES, WorldGradeLut } from './worldGradeLut';

function postBytesPerPixel(tier: LookQualitySpec): number {
  // HDR and depth per resolved pixel, per MSAA sample, and per refraction pixel.
  const sceneAndRefraction = 12 * (2 + tier.msaaSamples);
  // One RGBA16F GTAO/upsample target and a geometric sum of bloom levels at quarter size.
  return sceneAndRefraction + 8 * (tier.gtaoScale ** 2 + 1 / 15);
}

export function fitWorldPostSize(
  width: number,
  height: number,
  tier: LookQualitySpec,
  water: WaterTuningSpec,
  maxTextureSize: number,
  out: THREE.Vector2,
): void {
  const cascades = tier.csmCascades * tier.csmMapSize ** 2;
  const pointFaces = tier.shadowedPointLights * 2 * POINT_SHADOW_FACE_COUNT;
  const shadowBytes = 8 * (cascades + pointFaces * POINT_SHADOW_MAP_SIZE ** 2);
  const reflectionBytes = 12 * water.reflMaxResolutionPx ** 2;
  const environmentBytes = 8 * 768 * 1024;
  const smallMipPadding = 8 * (tier.bloomMips + 1);
  const available =
    tier.postBudgetMiB * 1024 ** 2 -
    shadowBytes -
    reflectionBytes -
    environmentBytes -
    smallMipPadding;
  const scale = Math.min(
    tier.renderScale,
    Math.sqrt(available / (width * height * postBytesPerPixel(tier))),
    maxTextureSize / Math.max(width, height),
  );
  out.set(Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale)));
}

function createPostMaterial(
  name: string,
  fragmentShader: string,
  uniforms: Record<string, THREE.IUniform>,
  defines: Record<string, number | string> = {},
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name,
    vertexShader: threeAdapter().shaders.worldGradeVert,
    fragmentShader,
    uniforms,
    defines,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

function postTarget(width: number, height: number, scale: number): THREE.WebGLRenderTarget {
  const target = new THREE.WebGLRenderTarget(
    Math.max(1, Math.floor(width * scale)),
    Math.max(1, Math.floor(height * scale)),
    {
      type: threeAdapter().renderer.halfFloatType,
      depthBuffer: false,
    },
  );
  return target;
}

/** Owns fullscreen programs and transient targets following the resolved scene/water pass. */
export class WorldPostEffects {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly triangle: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly ao: THREE.ShaderMaterial | null;
  private readonly prefilter: THREE.ShaderMaterial;
  private readonly down: THREE.ShaderMaterial;
  private readonly up: THREE.ShaderMaterial;
  private readonly grade: THREE.ShaderMaterial;
  private readonly gradeLut = new WorldGradeLut();
  private underwater = false;
  private aoTarget: THREE.WebGLRenderTarget | null = null;
  private readonly mips: THREE.WebGLRenderTarget[] = [];

  constructor(
    private readonly tier: LookQualitySpec,
    water: WaterTuningSpec,
  ) {
    const shaders = threeAdapter().shaders;
    const bloomUniforms = () => ({
      tBloomSource: { value: null },
      uBloomOffset: { value: new THREE.Vector2() },
      uBloomThreshold: { value: 0 },
    });
    this.prefilter = createPostMaterial(
      'AshfoxBloomPrefilter',
      shaders.worldBloomFrag,
      bloomUniforms(),
      {
        ASHFOX_BLOOM_PREFILTER: 1,
      },
    );
    this.down = createPostMaterial(
      'AshfoxBloomDownsample',
      shaders.worldBloomFrag,
      bloomUniforms(),
    );
    this.up = createPostMaterial('AshfoxBloomUpsample', shaders.worldBloomFrag, bloomUniforms());
    // Blend into the previous downsample without reading that draw's destination.
    this.up.blending = THREE.CustomBlending;
    this.up.blendSrc = THREE.OneFactor;
    this.up.blendDst = THREE.OneFactor;
    this.prefilter.precision = this.down.precision = this.up.precision = 'mediump';
    this.ao = tier.gtaoScale ? this.createAo(shaders.worldGtaoFrag) : null;
    this.grade = createPostMaterial(
      'AshfoxWorldGradeShader',
      shaders.gradeHeader(water) + shaders.worldGradeFrag,
      {
        tDiffuse: { value: null },
        tPostEffects: { value: null },
        uBloomIntensity: { value: 0 },
        tGradeLut: { value: null },
        uExposure: { value: 1 },
        uUnderwater: { value: 0 },
        uUnderwaterTime: { value: 0 },
      },
      {
        ...WORLD_GRADE_LUT_DEFINES,
        ...(this.ao ? { ASHFOX_POST_GTAO: 1 } : {}),
      },
    );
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
    if (this.ao) this.aoTarget = postTarget(width, height, this.tier.gtaoScale);
    for (let level = 0; level < this.tier.bloomMips; level++) {
      this.mips.push(postTarget(width, height, 1 / 2 ** (level + 2)));
    }
  }

  private draw(
    renderer: THREE.WebGLRenderer,
    material: THREE.ShaderMaterial,
    target: THREE.WebGLRenderTarget | null,
  ): void {
    this.triangle.material = material;
    renderer.autoClear = false;
    renderer.setRenderTarget(target);
    renderer.render(this.scene, this.camera);
  }

  private drawAo(
    renderer: THREE.WebGLRenderer,
    source: THREE.WebGLRenderTarget,
    camera: THREE.Camera,
  ): void {
    const { ao, aoTarget } = this;
    if (!ao || !aoTarget) return;
    ao.uniforms.tSceneDepth!.value = source.depthTexture;
    ao.uniforms.uPostProjectionInverse!.value = camera.projectionMatrixInverse;
    ao.uniforms.uReversedPostDepth!.value = camera.reversedDepth;
    ao.uniforms.uDepthTexel!.value.set(1 / source.width, 1 / source.height);
    ao.uniforms.uGtaoTexel!.value.set(1 / aoTarget.width, 1 / aoTarget.height);
    this.draw(renderer, ao, aoTarget);
  }

  private drawBloom(
    renderer: THREE.WebGLRenderer,
    source: THREE.WebGLRenderTarget,
    threshold: number,
  ): void {
    this.prefilter.uniforms.uBloomThreshold!.value = threshold;
    this.prefilter.uniforms.uBloomOffset!.value.set(
      0.25 / this.mips[0]!.width,
      0.25 / this.mips[0]!.height,
    );
    let input = source;
    for (const [level, mip] of this.mips.entries()) {
      const material = level === 0 ? this.prefilter : this.down;
      material.uniforms.tBloomSource!.value = input.texture;
      this.draw(renderer, material, mip);
      input = mip;
    }
    for (let level = this.mips.length - 1; level > 0; level--) {
      const mip = this.mips[level]!;
      this.up.uniforms.tBloomSource!.value = mip.texture;
      this.draw(renderer, this.up, this.mips[level - 1]!);
    }
    if (this.aoTarget) {
      // Upsample RGB into the AO attachment. Additive blending preserves its
      // visibility in alpha, so the screen composite only fetches it once.
      this.up.uniforms.tBloomSource!.value = this.mips[0]!.texture;
      this.draw(renderer, this.up, this.aoTarget);
    }
  }

  render(
    renderer: THREE.WebGLRenderer,
    world: THREE.Scene,
    source: THREE.WebGLRenderTarget,
    camera: THREE.Camera,
    underwater: number,
    underwaterTime: number,
  ): void {
    const active = getActiveWorldPostLook(world);
    const grade = active?.atmosphere?.grade;
    const bloom = active?.atmosphere?.bloom;
    this.drawAo(renderer, source, camera);
    this.drawBloom(renderer, source, bloom?.threshold ?? 0);
    const uniforms = this.grade.uniforms;
    uniforms.tDiffuse!.value = source.texture;
    uniforms.tPostEffects!.value = (this.aoTarget ?? this.mips[0]!).texture;
    uniforms.uBloomIntensity!.value = (bloom?.intensity ?? 0) / this.mips.length;
    uniforms.uExposure!.value = active?.exposure ?? 1;
    uniforms.tGradeLut!.value = this.gradeLut.resolve(grade);
    uniforms.uUnderwater!.value = underwater;
    uniforms.uUnderwaterTime!.value = underwaterTime;
    this.setUnderwaterVariant(underwater > 0.001);
    this.draw(renderer, this.grade, null);
  }

  private setUnderwaterVariant(enabled: boolean): void {
    if (this.underwater === enabled) return;
    this.underwater = enabled;
    if (enabled) this.grade.defines.ASHFOX_POST_UNDERWATER = 1;
    else delete this.grade.defines.ASHFOX_POST_UNDERWATER;
    this.grade.needsUpdate = true;
  }

  private releaseTargets(): void {
    this.aoTarget?.dispose();
    this.aoTarget = null;
    for (const mip of this.mips) mip.dispose();
    this.mips.length = 0;
  }

  dispose(): void {
    this.releaseTargets();
    this.triangle.geometry.dispose();
    this.ao?.dispose();
    this.prefilter.dispose();
    this.down.dispose();
    this.up.dispose();
    this.grade.uniforms.tGradeLut!.value = null;
    this.grade.dispose();
    this.gradeLut.dispose();
  }
}
