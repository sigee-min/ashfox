import * as THREE from 'three';
import type { ResolvedCamera } from '../../spec/camera';
import type { LookQualitySpec } from '../../spec/look';
import { threeAdapter } from './adapter';
import { createPostMaterial, postTarget, type DrawWorldPost } from './worldPostDraw';

const FIELD_COUNT = 2;
const FIELD_BYTES = 8;
const FOCUS_COUNT = 2;
const SENSOR_HEIGHT_M = 0.024;
const COC_REFERENCE_HEIGHT = 1080;
const FOCUS_RESPONSE_PER_S = 12;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export const DOF_FIXED_BYTES = FOCUS_COUNT * 2;
export const dofBytesPerPixel = (scale: number): number =>
  2 * FIELD_COUNT * FIELD_BYTES * scale ** 2;

function goldenDisc(taps: number): THREE.Vector3[] {
  return Array.from({ length: taps }, (_, i) => {
    const radius = Math.sqrt((i + 0.5) / taps);
    const angle = i * GOLDEN_ANGLE;
    return new THREE.Vector3(radius * Math.cos(angle), radius * Math.sin(angle), radius);
  });
}

export class WorldCameraDof {
  private readonly depth = {
    tDofDepth: { value: null as THREE.DepthTexture | null },
    uDofProjectionInverse: { value: new THREE.Matrix4() },
    uDofReverseDepth: { value: false },
  };
  private readonly lens = {
    tFocus: { value: null as THREE.Texture | null },
    uAutoFocus: { value: false },
    uFocusDistance: { value: 0 },
    uFocalLength: { value: 0 },
    uAperture: { value: 0 },
    uSensorPixelsPerMeter: { value: 0 },
    uMaxCoc: { value: 0 },
  };
  private readonly focusUv = new THREE.Vector2();
  private readonly subjectNdc = new THREE.Vector3();
  private readonly focus: THREE.ShaderMaterial | null;
  private readonly focusTargets: readonly THREE.WebGLRenderTarget[];
  private readonly setup: THREE.ShaderMaterial;
  private readonly gather: THREE.ShaderMaterial;
  private foreground: THREE.WebGLRenderTarget | null = null;
  private blurred: THREE.WebGLRenderTarget | null = null;
  private focusFrames = 0;

  constructor(
    private readonly tier: LookQualitySpec,
    private readonly intent: ResolvedCamera,
    reflection: THREE.IUniform,
  ) {
    const shaders = threeAdapter().shaders;
    this.focus =
      intent.focus === 'distance'
        ? null
        : createPostMaterial('AshfoxDofFocus', shaders.worldDofDepth + shaders.worldDofFocus, {
            ...this.depth,
            tPreviousFocus: { value: null },
            uFocusUv: { value: this.focusUv },
            uFocusBlend: { value: 0 },
            uHasFocusHistory: { value: false },
          });
    this.focusTargets = this.focus
      ? Array.from({ length: FOCUS_COUNT }, () =>
          postTarget(1, 1, 1, 1, THREE.RedFormat, THREE.NearestFilter),
        )
      : [];
    this.setup = createPostMaterial(
      'AshfoxDofSetup',
      shaders.worldDofDepth + shaders.worldDofLens + shaders.worldDofSetup,
      { ...this.depth, ...this.lens, tDofSource: { value: null }, tReflection: reflection },
      tier.ssrScale ? { ASHFOX_POST_SSR: 1 } : {},
    );
    this.gather = createPostMaterial(
      'AshfoxDofGather',
      shaders.worldDofGather,
      {
        tNearField: { value: null },
        tFarField: { value: null },
        uDiscScale: { value: new THREE.Vector2() },
        uMaxRadius: { value: 0 },
        uDisc: { value: goldenDisc(tier.dofTaps) },
      },
      { ASHFOX_DOF_TAPS: tier.dofTaps },
    );
    this.setup.glslVersion = this.gather.glslVersion = THREE.GLSL3;
  }

  setSize(width: number, height: number): void {
    this.releaseFields();
    this.foreground = postTarget(width, height, this.tier.dofScale, FIELD_COUNT);
    this.blurred = postTarget(width, height, this.tier.dofScale, FIELD_COUNT);
  }

  private selectFocus(camera: THREE.Camera, subject: THREE.Vector3 | undefined): boolean {
    this.focusUv.set(0.5, 0.5);
    if (this.intent.focus === 'auto_center') return true;
    if (!subject) return false;
    const view = this.subjectNdc.copy(subject).applyMatrix4(camera.matrixWorldInverse);
    if (view.z >= 0) return false;
    const ndc = view.applyMatrix4(camera.projectionMatrix);
    if (Math.abs(ndc.x) > 1 || Math.abs(ndc.y) > 1) return false;
    this.focusUv.set(ndc.x * 0.5 + 0.5, ndc.y * 0.5 + 0.5);
    return true;
  }

  private drawFocus(
    draw: DrawWorldPost,
    camera: THREE.Camera,
    subject: THREE.Vector3 | undefined,
    dt: number,
  ): THREE.Texture | null {
    if (!this.focus || !this.selectFocus(camera, subject)) {
      this.focusFrames = 0;
      return null;
    }
    const uniforms = this.focus.uniforms;
    const previous = this.focusTargets[this.focusFrames % FOCUS_COUNT]!;
    const next = this.focusTargets[(this.focusFrames + 1) % FOCUS_COUNT]!;
    uniforms.tPreviousFocus!.value = previous.texture;
    uniforms.uFocusBlend!.value = -Math.expm1(-dt * FOCUS_RESPONSE_PER_S);
    uniforms.uHasFocusHistory!.value = this.focusFrames !== 0;
    draw(this.focus, next);
    this.focusFrames++;
    return next.texture;
  }

  render(
    draw: DrawWorldPost,
    source: THREE.WebGLRenderTarget,
    camera: THREE.Camera,
    subject: THREE.Vector3 | undefined,
    dt: number,
  ): void {
    const fields = this.foreground!;
    this.depth.tDofDepth.value = source.depthTexture;
    this.depth.uDofProjectionInverse.value.copy(camera.projectionMatrixInverse);
    this.depth.uDofReverseDepth.value = camera.reversedDepth;
    const radius = this.intent.maxCocPx * (source.height / COC_REFERENCE_HEIGHT);
    this.lens.uFocalLength.value = camera.projectionMatrix.elements[5]! * SENSOR_HEIGHT_M * 0.5;
    this.lens.uAperture.value = this.intent.aperture;
    this.lens.uSensorPixelsPerMeter.value = source.height / SENSOR_HEIGHT_M;
    this.lens.uFocusDistance.value = this.intent.distance;
    this.lens.uMaxCoc.value = radius;
    this.lens.tFocus.value = this.drawFocus(draw, camera, subject, dt);
    this.lens.uAutoFocus.value = this.lens.tFocus.value !== null;
    this.setup.uniforms.tDofSource!.value = source.texture;
    draw(this.setup, fields);

    const gather = this.gather.uniforms;
    gather.tNearField!.value = fields.textures[0];
    gather.tFarField!.value = fields.textures[1];
    gather.uMaxRadius!.value = radius * this.tier.dofScale;
    gather.uDiscScale!.value.set(radius / source.width, radius / source.height);
    draw(this.gather, this.blurred);
  }

  bindComposite(material: THREE.ShaderMaterial): void {
    const [near, far] = this.blurred!.textures;
    Object.assign(material.uniforms, this.depth, this.lens, {
      tNearBlur: { value: near },
      tFarBlur: { value: far },
    });
  }

  unbindComposite(material: THREE.ShaderMaterial): void {
    for (const key of [
      ...Object.keys(this.depth),
      ...Object.keys(this.lens),
      'tNearBlur',
      'tFarBlur',
    ]) {
      delete material.uniforms[key];
    }
  }

  private releaseFields(): void {
    this.foreground?.dispose();
    this.blurred?.dispose();
  }

  dispose(): void {
    this.releaseFields();
    for (const target of this.focusTargets) target.dispose();
    this.focus?.dispose();
    this.setup.dispose();
    this.gather.dispose();
  }
}
