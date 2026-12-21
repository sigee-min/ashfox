/**
 * Post-processing configuration contracts, defaults, and shader material factory.
 */
import * as THREE from 'three';
import type { LookQualityTier } from '../../../spec/look';
import {
  DEFAULT_AUTO_EXPOSURE,
  DEFAULT_POST_FILM_GRADE,
  DEFAULT_POST_PASS_FLAGS,
  POST_QUALITY_TIERS,
  TEMPORAL_CAMERA_TIERS,
  estimatePostTransientBytes,
  estimateTemporalCameraBytes,
  validateAutoExposureConfig,
  type AutoExposureConfig,
  type ExposureMode,
  type PostDebugView,
  type PostFilmGrade,
  type PostPassFlags,
} from '../../../spec/post';
import type { ThreeCsm } from '../adapter';
import type { PostUniformValue } from '../postGbuffer';
import type { Phase2ProducerBundle } from '../temporalCamera/frame/contracts';
import { computeGradeTint } from '../worldAtmoMath';

export interface PostRenderOptions {
  readonly exposureEv?: number;
  readonly exposureMode?: ExposureMode;
  readonly autoExposure?: boolean | Partial<AutoExposureConfig>;
  readonly taa?: boolean;
  readonly dtSeconds?: number;
  readonly worldKey?: string;
  readonly invalidHistory?: boolean;
  readonly windTime?: number;
  readonly waveTime?: number;
  readonly surfaceWetness?: number;
  readonly puddleCoverage?: number;
  readonly rainIntensity?: number;
  readonly rippleTime?: number;
  readonly envHorizon?: THREE.Color;
  readonly envZenith?: THREE.Color;
  readonly envStorm?: number;
  readonly envCloudCover?: number;
  readonly envDaylight?: number;
  readonly historyValid?: boolean;
  readonly cameraCut?: boolean;
  readonly passes?: Partial<PostPassFlags>;
  readonly debugView?: PostDebugView;
  readonly indirectShare?: number;
  readonly transparent?: boolean;
  readonly producers?: Phase2ProducerBundle;
  readonly csm?: ThreeCsm | null;
  readonly shaftIntensity?: number;
  readonly filmGrade?: Partial<PostFilmGrade>;
}

export interface PostFrameStats {
  readonly width: number;
  readonly height: number;
  readonly tier: LookQualityTier;
  readonly transientBytes: number;
  readonly budgetBytes: number;
  readonly temporalBytes: number;
  readonly temporalBudgetBytes: number;
  readonly gbufferSwaps: number;
  readonly historyResets: number;
  readonly targetAllocations: number;
  readonly passesExecuted: number;
  readonly jitterIndex: number;
  readonly jitterFrames: number;
  readonly exposureMode: ExposureMode;
  readonly exposureEv: number;
  readonly taaActive: boolean;
}

export const DEBUG_VIEW_INDEX: Readonly<Record<PostDebugView, number>> = {
  final: 0,
  depth: 1,
  normal: 2,
  roughness: 3,
  puddle: 4,
  emissive: 5,
  gtao: 6,
  ssr: 7,
  bloom: 8,
  history: 9,
  velocity: 10,
  taa: 11,
  reactive: 12,
};

export const DEFAULT_ENV_HORIZON = new THREE.Color(0.28, 0.36, 0.48);
export const DEFAULT_ENV_ZENITH = new THREE.Color(0.08, 0.14, 0.28);
export const CONTINUATION_LAYER_BIT = 1 << 30;

export const createQuadGeometry = (): THREE.BufferGeometry => {
  const geo = new THREE.BufferGeometry();
  const pos = new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3);
  const uv = new THREE.BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2);
  return geo.setAttribute('position', pos).setAttribute('uv', uv);
};

export const createSolidTex = (r: number, g: number, b: number, a: number): THREE.DataTexture => {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1);
  tex.needsUpdate = true;
  return tex;
};

export const passFlag = (
  options: PostRenderOptions | undefined,
  k: keyof typeof DEFAULT_POST_PASS_FLAGS,
): boolean => options?.passes?.[k] ?? DEFAULT_POST_PASS_FLAGS[k];

export const makePostStats = (
  tier: LookQualityTier,
  width: number,
  height: number,
  historyResets: number,
  targetAllocations: number,
  passesExecuted: number,
  ev: number,
  gbufferSwaps = 0,
  jitterIndex = 0,
  jitterFrames = 0,
  useAutoExp = false,
  useTaa = false,
): PostFrameStats => {
  const [spec, camSpec] = [POST_QUALITY_TIERS[tier], TEMPORAL_CAMERA_TIERS[tier]];
  const full = spec.enabled && width > 0;
  return {
    width,
    height,
    tier,
    transientBytes: full ? estimatePostTransientBytes(width, height, tier) : 0,
    budgetBytes: full ? spec.transientBudgetMb * 1024 * 1024 : 0,
    temporalBytes: full ? estimateTemporalCameraBytes(width, height, tier, spec.ssrScale) : 0,
    temporalBudgetBytes: full ? camSpec.extraBudgetMb * 1024 * 1024 : 0,
    gbufferSwaps,
    historyResets,
    targetAllocations,
    passesExecuted,
    jitterIndex,
    jitterFrames: useTaa ? camSpec.jitterFrames : jitterFrames,
    exposureMode: useAutoExp ? 'auto' : 'manual',
    exposureEv: useAutoExp ? Number.NaN : ev,
    taaActive: useTaa,
  };
};

export const resolveAutoExposureConfig = (
  input?: boolean | Partial<AutoExposureConfig>,
): AutoExposureConfig => {
  if (!input || input === true) return DEFAULT_AUTO_EXPOSURE;
  const cfg: AutoExposureConfig = { ...DEFAULT_AUTO_EXPOSURE, ...input };
  const errs = validateAutoExposureConfig(cfg);
  if (errs.length > 0) throw new Error(`Invalid auto-exposure config: ${errs.join('; ')}`);
  return cfg;
};

export const isOpaqueMesh = (obj: THREE.Mesh): boolean => {
  const mat = obj.material;
  if (!Array.isArray(mat)) return Boolean(mat && !mat.transparent && mat.depthWrite !== false);
  return mat.every((m) => Boolean(m && !m.transparent && m.depthWrite !== false));
};

export const uniformsOf = (mat: THREE.ShaderMaterial): Record<string, PostUniformValue> =>
  mat.uniforms as Record<string, PostUniformValue>;

/** Writes resolved film-grade uniforms in place without allocating per frame. */
export const bindFilmGradeUniforms = (
  cu: Record<string, PostUniformValue>,
  grade?: Partial<PostFilmGrade>,
): void => {
  const warm = grade?.warmRgb;
  const cool = grade?.coolRgb;
  const warmU = cu.uGradeWarm!.value as THREE.Vector3;
  const coolU = cu.uGradeCool!.value as THREE.Vector3;
  if (warm) computeGradeTint(warm, warmU);
  else warmU.set(1, 1, 1);
  if (cool) computeGradeTint(cool, coolU);
  else coolU.set(1, 1, 1);
  cu.uGradeSaturation!.value = grade?.saturation ?? DEFAULT_POST_FILM_GRADE.saturation;
  cu.uGradeShadowFade!.value = grade?.shadowFade ?? DEFAULT_POST_FILM_GRADE.shadowFade;
  cu.uGradeHighlightFade!.value = grade?.highlightFade ?? DEFAULT_POST_FILM_GRADE.highlightFade;
};

const SSR_STRIP_WATER_FRAG = `
precision highp float;
uniform sampler2D uSsrTex;
uniform sampler2D uMaterialTex;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec4 mat = texture(uMaterialTex, vUv);
  if (mat.b > 0.5 && mat.a < 0.002) {
    outColor = vec4(0.0);
    return;
  }
  outColor = texture(uSsrTex, vUv);
}`;

export function createPostPassMaterials(
  sections: Readonly<Record<string, string>>,
  fb: THREE.DataTexture,
  emptyEmissiveTex: THREE.DataTexture,
  s: {
    readonly invProjTmp: THREE.Matrix4;
    readonly texelSsr: THREE.Vector2;
    readonly texelFull: THREE.Vector2;
    readonly texelTmp: THREE.Vector2;
    readonly shaftHalfTexel: THREE.Vector2;
    readonly jitterUv: THREE.Vector2;
    readonly axisX: THREE.Vector2;
  },
) {
  const all: THREE.ShaderMaterial[] = [];
  const core = sections.postCore!;
  const vert = sections.quadVert!;
  const ae = DEFAULT_AUTO_EXPOSURE;
  const mk = (
    fragKey: string,
    tex: string,
    extra: Record<string, PostUniformValue['value']> = {},
  ) => {
    const uniforms: Record<string, THREE.IUniform> = {};
    for (const k of tex.split(' ')) uniforms[k] = { value: fb };
    for (const [k, value] of Object.entries(extra)) uniforms[k] = { value };
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: vert,
      fragmentShader: `${core}\n${sections[fragKey]!}`,
      uniforms,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });
    all.push(mat);
    return mat;
  };
  const baseTex = 'uSceneColorTex uDepthNormalTex uVelocityTex uExposureTex uShaftTex';
  const shaft = {
    uShaftHalfTexel: s.shaftHalfTexel,
    uShaftSigmaM: 1,
    uShaftIntensity: 0,
    uCameraFar: 400,
    uUseTaa: 0,
    uUseShafts: 0,
  };
  return {
    all,
    gtao: mk('gtaoFrag', 'uDepthNormalTex uMaterialTex uEmissiveTex', {
      uInvProj: s.invProjTmp,
      uTexelSize: s.texelSsr,
      uDirections: 6,
      uSteps: 3,
      uRadiusM: 1.4,
      uPower: 1.3,
    }),
    gtaoBlur: mk('gtaoBlurFrag', 'uGtaoTex uDepthNormalTex uMaterialTex uEmissiveTex', {
      uAxis: s.axisX,
      uTexelSize: s.texelSsr,
      uRadiusM: 1.75,
    }),
    ssr: mk(
      'ssrFrag',
      'uSceneColorTex uDepthNormalTex uMaterialTex uEmissiveTex uHistoryTex uVelocityTex',
      {
        uProj: new THREE.Matrix4(),
        uInvProj: s.invProjTmp,
        uTexelSize: s.texelSsr,
        uSteps: 24,
        uMaxDistM: 32,
        uHistoryValid: 0,
        uHistoryAlpha: 0.1,
        uUseHistory: 1,
        uEnvHorizon: DEFAULT_ENV_HORIZON.clone(),
        uEnvZenith: DEFAULT_ENV_ZENITH.clone(),
        uEnvStorm: 0,
        uEnvCloudCover: 0,
        uEnvDaylight: 1,
      },
    ),
    ssrStripWater: (() => {
      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: vert,
        fragmentShader: SSR_STRIP_WATER_FRAG,
        uniforms: {
          uSsrTex: { value: fb },
          uMaterialTex: { value: fb },
        },
        depthTest: false,
        depthWrite: false,
        blending: THREE.NoBlending,
        toneMapped: false,
      });
      all.push(mat);
      return mat;
    })(),
    bloomExtract: mk('bloomExtractFrag', 'uEmissiveTex uSceneColorTex', {
      uThreshold: 0.38,
      uKnee: 0.38,
      uSceneThreshold: 1.25,
      uSceneKnee: 0.45,
    }),
    bloomDown: mk('bloomDownFrag', 'uSourceTex', { uTexelSize: s.texelTmp }),
    bloomUp: mk('bloomUpFrag', 'uSourceTex uBaseTex', {
      uTexelSize: s.texelTmp,
      uBlendWeight: 0.62,
    }),
    lumaInit: mk('lumaInitFrag', 'uSceneColorTex uShaftTex', {
      uTexelSize: s.texelFull,
      uMinLum: ae.minLuminance,
      uMaxLum: ae.maxLuminance,
      uVignetteWeight: ae.vignetteWeight,
      uShaftIntensity: 0,
      uUseShafts: 0,
    }),
    lumaDown: mk('lumaDownFrag', 'uLumaTex', { uTexelSize: s.texelTmp }),
    lumaAdapt: mk('lumaAdaptFrag', 'uLumaTex uPrevExposureTex', {
      uKeyValue: ae.keyValue,
      uCompEv: ae.compensationEv,
      uMinEv: ae.minEv,
      uMaxEv: ae.maxEv,
      uBrightSpeed: ae.adaptBrightSpeed,
      uDarkSpeed: ae.adaptDarkSpeed,
      uDtSeconds: 1 / 60,
      uManualEv: 0,
      uAutoExposure: 0,
      uReset: 1,
    }),
    taa: mk('taaFrag', `${baseTex} uTaaHistoryTex`, {
      ...shaft,
      uTexelSize: s.texelFull,
      uJitterUv: s.jitterUv,
      uHistoryValid: 0,
      uBaseAlpha: TEMPORAL_CAMERA_TIERS.high.taaBaseAlpha,
      uUseTaa: 1,
    }),
    composite: mk(
      'compositeFrag',
      `${baseTex} uMaterialTex uGtaoTex uSsrTex uBloomTex uHistoryTex uTaaTex`,
      {
        ...shaft,
        uEmissiveTex: emptyEmissiveTex,
        uExposureMul: 1,
        uBloomIntensity: 0.5,
        uIndirectShare: 0.85,
        uVignetteStrength: 0,
        uGradeWarm: new THREE.Vector3(1, 1, 1),
        uGradeCool: new THREE.Vector3(1, 1, 1),
        uGradeSaturation: DEFAULT_POST_FILM_GRADE.saturation,
        uGradeShadowFade: DEFAULT_POST_FILM_GRADE.shadowFade,
        uGradeHighlightFade: DEFAULT_POST_FILM_GRADE.highlightFade,
        uUseGtao: 1,
        uUseSsr: 1,
        uUseBloom: 1,
        uUseAgx: 1,
        uUseAutoExposure: 0,
        uDebugView: 0,
      },
    ),
  };
}

export type PostPassMaterials = ReturnType<typeof createPostPassMaterials>;
