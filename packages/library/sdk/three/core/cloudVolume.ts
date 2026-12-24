import * as THREE from 'three';
import type { LookQualityTier } from '../../spec/look';
import cloudFieldFragGlsl from '../adapters/v185/shaders/cloudField.frag.glsl';
import { withRenderState } from './adapter';

interface CloudStepBudget {
  readonly viewSteps: number;
  readonly lightSteps: number;
}

export interface CloudVolumeUniforms {
  readonly uAshfoxCloudNoise: { value: THREE.Data3DTexture };
  readonly uCloudCamPos: { value: THREE.Vector3 };
  readonly uCloudWindDir: { value: THREE.Vector2 };
  readonly uCloudWindSpeed: { value: number };
  readonly uCloudSteps: { value: number };
  readonly uCloudLightSteps: { value: number };
}

/** Shared physical shell and advection constants for world-anchored 3D cloud transport. */
export const CLOUD_VOLUME_CONFIG = Object.freeze({
  baseWindDirX: 0.92,
  baseWindDirZ: 0.39,
  baseWindSpeedMps: 7.5,
  rainWindBoostMps: 11.0,
  fieldSize: 256,
  fieldSpanM: 512,
  fieldLightSteps: 4,
});

/** Texels along each side of the cloud noise texture, the same in both engines. */
const CLOUD_NOISE_SIDE = 128;

// One texture for every world. Each renderer bakes its copy from the kernel (shader-core/cloudField)
// before it first samples it, and again after a lost context or a dispose released that copy: the
// mark is kept in the renderer's record of the texture, which goes with the copy.
let cloudNoise: THREE.WebGL3DRenderTarget | null = null;

export function cloudNoiseTarget(): THREE.WebGL3DRenderTarget {
  if (cloudNoise) return cloudNoise;
  const side = CLOUD_NOISE_SIDE;
  cloudNoise = new THREE.WebGL3DRenderTarget(side, side, side, {
    format: THREE.RGFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
    depthBuffer: false,
  });
  cloudNoise.texture.wrapR = THREE.RepeatWrapping;
  cloudNoise.texture.name = 'ashfoxCloudNoise';
  return cloudNoise;
}

/** The `onBeforeRender` of every material that samples the cloud noise. */
export function bakeCloudNoise(renderer: THREE.WebGLRenderer): void {
  const target = cloudNoiseTarget();
  const record = renderer.properties.get(target.texture) as { ashfoxBaked?: boolean };
  if (record.ashfoxBaked || renderer.getContext().isContextLost()) return;
  const slice = { value: 0 };
  const material = new THREE.ShaderMaterial({
    name: 'ashfox_cloud_noise',
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: cloudFieldFragGlsl,
    uniforms: { uSlice: slice, uSide: { value: CLOUD_NOISE_SIDE } },
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  withRenderState(renderer, () => {
    const autoReset = renderer.info.autoReset;
    renderer.info.autoReset = false;
    renderer.autoClear = false;
    for (slice.value = 0; slice.value < CLOUD_NOISE_SIDE; slice.value += 1) {
      renderer.setRenderTarget(target, slice.value);
      renderer.render(quad, camera);
    }
    renderer.info.autoReset = autoReset;
  });
  record.ashfoxBaked = true;
  quad.geometry.dispose();
  material.dispose();
}

/** Writes texel-snapped world-space cloud-base window `(centerX, centerZ, invSpan, baseAlt)`. */
export function computeCloudFieldWindow(
  camPos: THREE.Vector3,
  sunDir: THREE.Vector3,
  cloudAltM: number,
  out: THREE.Vector4,
): THREE.Vector4 {
  const baseAlt = Math.min(900, Math.max(90, cloudAltM));
  const sy = Math.max(sunDir.y, 0.08);
  const tBase = Math.max(0, (baseAlt - camPos.y) / sy);
  const hitX = camPos.x + sunDir.x * tBase;
  const hitZ = camPos.z + sunDir.z * tBase;
  const span = CLOUD_VOLUME_CONFIG.fieldSpanM;
  const texelM = span / CLOUD_VOLUME_CONFIG.fieldSize;
  const cx = Math.round(hitX / texelM) * texelM;
  const cz = Math.round(hitZ / texelM) * texelM;
  return out.set(cx, cz, 1 / span, baseAlt);
}

// Total per-ray evaluation cap (base march + bounded midpoint refinements) per quality tier.
// Single step-budget SSOT; worldSky.frag.glsl derives footprint-aware steps strictly within it.
const CLOUD_TIER_BUDGETS: Readonly<Record<LookQualityTier, CloudStepBudget>> = Object.freeze({
  mobile: Object.freeze({ viewSteps: 48, lightSteps: 3 }),
  balanced: Object.freeze({ viewSteps: 72, lightSteps: 4 }),
  high: Object.freeze({ viewSteps: 96, lightSteps: 4 }),
  ultra: Object.freeze({ viewSteps: 128, lightSteps: 4 }),
});

/** Allocates reusable uniforms once per atmosphere instance (zero per-frame allocations). */
export function createCloudVolumeUniforms(tier: LookQualityTier): CloudVolumeUniforms {
  const budget = CLOUD_TIER_BUDGETS[tier];
  const invLen = 1 / Math.hypot(CLOUD_VOLUME_CONFIG.baseWindDirX, CLOUD_VOLUME_CONFIG.baseWindDirZ);
  return {
    uAshfoxCloudNoise: { value: cloudNoiseTarget().texture },
    uCloudCamPos: { value: new THREE.Vector3(0, 0, 0) },
    uCloudWindDir: {
      value: new THREE.Vector2(
        CLOUD_VOLUME_CONFIG.baseWindDirX * invLen,
        CLOUD_VOLUME_CONFIG.baseWindDirZ * invLen,
      ),
    },
    uCloudWindSpeed: { value: CLOUD_VOLUME_CONFIG.baseWindSpeedMps },
    uCloudSteps: { value: budget.viewSteps },
    uCloudLightSteps: { value: budget.lightSteps },
  };
}

/** Updates world-anchored camera origin and weather-coupled wind advection in place. */
export function syncCloudVolumeUniforms(
  uniforms: CloudVolumeUniforms,
  camPos: THREE.Vector3 | null,
  rainIntensity: number,
  tier?: LookQualityTier,
): void {
  if (camPos) uniforms.uCloudCamPos.value.copy(camPos);
  const rain = Math.min(1, Math.max(0, rainIntensity));
  uniforms.uCloudWindSpeed.value =
    CLOUD_VOLUME_CONFIG.baseWindSpeedMps + CLOUD_VOLUME_CONFIG.rainWindBoostMps * rain;
  if (tier) {
    const budget = CLOUD_TIER_BUDGETS[tier];
    uniforms.uCloudSteps.value = budget.viewSteps;
    uniforms.uCloudLightSteps.value = budget.lightSteps;
  }
}
