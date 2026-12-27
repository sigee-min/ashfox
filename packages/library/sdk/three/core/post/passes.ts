/**
 * Stateless post-processing traversal, continuation overlay, and pooled pass executor.
 */
import * as THREE from 'three';
import type { LookQualityTier } from '../../../spec/look';
import {
  POST_BLOOM_UP_BASE_WEIGHT,
  POST_BLOOM_UP_COARSE_DELTA,
  POST_QUALITY_TIERS,
  POST_SCENE_BLOOM_KNEE,
  POST_SCENE_BLOOM_THRESHOLD,
  TEMPORAL_CAMERA_TIERS,
  type AutoExposureConfig,
} from '../../../spec/post';
import postGlsl from '../../adapters/v185/shaders/post.glsl';
import ddaGlsl from '../../adapters/v185/shaders/voxelDda.glsl';
import { parseGlslSections } from '../glslSections';
import type { PostUniformValue } from '../postGbuffer';
import { bindShockWaves } from '../vfx';
import { PostGbufferPass } from '../postGbuffer';
import { PostTargetPool } from '../postTargets';
import {
  createEmptyRay3DTex,
  syncRayTraceUniforms,
  type Phase2ProducerBundle,
} from '../temporalCamera/frame/contracts';
import { isWorldWaterMesh } from '../worldWaterMount';
import { PostMotionPass, isDynamicMotionMesh } from './motion';
import { PostScreenLightingPass } from './screenLighting';
import {
  CONTINUATION_LAYER_BIT,
  DEBUG_VIEW_INDEX,
  DEFAULT_ENV_HORIZON,
  DEFAULT_ENV_ZENITH,
  bindFilmGradeUniforms,
  createPostPassMaterials,
  createQuadGeometry,
  createSolidTex,
  makePostStats,
  passFlag,
  uniformsOf,
  type PostFrameStats,
  type PostPassMaterials,
  type PostRenderOptions,
} from './config';

const TAA_SHARED_KEYS = [
  'uSceneColorTex',
  'uDepthNormalTex',
  'uVelocityTex',
  'uExposureTex',
  'uShaftTex',
  'uShaftSigmaM',
  'uShaftIntensity',
  'uCameraFar',
  'uUseShafts',
] as const;

const syncLiveEnvUniforms = (
  u: Record<string, PostUniformValue>,
  scene: THREE.Scene | undefined,
  options: PostRenderOptions | undefined,
): void => {
  const skyObj = scene?.getObjectByName('ashfoxWorldSky');
  const skyMat = skyObj instanceof THREE.Mesh ? skyObj.material : undefined;
  const su = skyMat instanceof THREE.ShaderMaterial ? skyMat.uniforms : undefined;
  const sunY = (su?.uSunDir?.value as THREE.Vector3 | undefined)?.y;
  const rawT = sunY === undefined ? undefined : Math.min(1, Math.max(0, (sunY + 0.12) / 0.18));
  const skyDay = rawT === undefined ? 1 : rawT * rawT * (3 - 2 * rawT);
  const daylight = options?.envDaylight ?? skyDay;
  const hor = u.uEnvHorizon!.value as THREE.Color;
  const zen = u.uEnvZenith!.value as THREE.Color;
  if (options?.envHorizon) hor.copy(options.envHorizon);
  else if (su?.uHorizon?.value instanceof THREE.Color)
    hor.copy(su.uHorizon.value).multiplyScalar(skyDay);
  else hor.copy(DEFAULT_ENV_HORIZON);
  if (options?.envZenith) zen.copy(options.envZenith);
  else if (su?.uZenith?.value instanceof THREE.Color)
    zen.copy(su.uZenith.value).multiplyScalar(skyDay);
  else zen.copy(DEFAULT_ENV_ZENITH);
  u.uEnvStorm!.value = options?.envStorm ?? Number(su?.uRainHaze?.value ?? 0);
  u.uEnvCloudCover!.value = options?.envCloudCover ?? Number(su?.uCloudCover?.value ?? 0);
  u.uEnvDaylight!.value = daylight;
};

export const resolveUiObjects = (
  scene: THREE.Scene,
  uiObjects: THREE.Object3D[],
  uiRoots: Set<THREE.Object3D>,
): void => {
  uiObjects.length = 0;
  uiRoots.clear();
  const visit = (obj: THREE.Object3D): void => {
    if (!obj.visible) return;
    if ((obj.userData as { ashfoxUi?: boolean }).ashfoxUi === true) {
      uiObjects.push(obj);
      uiRoots.add(obj);
      return;
    }
    for (let i = 0; i < obj.children.length; i += 1) visit(obj.children[i]!);
  };
  for (let i = 0; i < scene.children.length; i += 1) visit(scene.children[i]!);
};

/** Collects visible water meshes, skipping subtrees under hidden ancestors. */
export const collectVisibleWaterMeshes = (
  scene: THREE.Scene,
  meshes: THREE.Mesh[],
  set: Set<THREE.Object3D>,
  mats: THREE.ShaderMaterial[],
): void => {
  scene.traverseVisible((obj) => {
    if (!isWorldWaterMesh(obj)) return;
    meshes.push(obj);
    set.add(obj);
    for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
      if (mat instanceof THREE.ShaderMaterial && !mats.includes(mat)) mats.push(mat);
    }
  });
};

export function renderWaterDepthPass(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  waterSet: ReadonlySet<THREE.Object3D>,
  waterMats: readonly THREE.ShaderMaterial[],
  savedObjs: THREE.Object3D[],
  savedMasks: number[],
  savedDepthWrite: boolean[],
): void {
  const [prevBg, prevAuto, prevShadowAuto, prevShadowNeeds, prevCamMask] = [
    scene.background,
    renderer.autoClear,
    renderer.shadowMap.autoUpdate,
    renderer.shadowMap.needsUpdate,
    camera.layers.mask,
  ];
  savedDepthWrite.length = waterMats.length;
  for (let i = 0; i < waterMats.length; i += 1) savedDepthWrite[i] = waterMats[i]!.depthWrite;
  const visit = (obj: THREE.Object3D): void => {
    if (!obj.visible) return;
    const isDrawable =
      obj instanceof THREE.Mesh ||
      obj instanceof THREE.Sprite ||
      obj instanceof THREE.Line ||
      obj instanceof THREE.Points;
    const keep = (obj.layers.mask & prevCamMask) !== 0 && (!isDrawable || waterSet.has(obj));
    const prev = obj.layers.mask;
    const next = keep ? prev | CONTINUATION_LAYER_BIT : prev & ~CONTINUATION_LAYER_BIT;
    if (next !== prev) {
      savedObjs.push(obj);
      savedMasks.push(prev);
      obj.layers.mask = next;
    }
    for (let i = 0; i < obj.children.length; i += 1) visit(obj.children[i]!);
  };
  try {
    scene.background = null;
    renderer.autoClear = renderer.shadowMap.autoUpdate = renderer.shadowMap.needsUpdate = false;
    for (let i = 0; i < waterMats.length; i += 1) waterMats[i]!.depthWrite = true;
    for (let i = 0; i < scene.children.length; i += 1) visit(scene.children[i]!);
    camera.layers.mask = CONTINUATION_LAYER_BIT;
    renderer.render(scene, camera);
  } finally {
    camera.layers.mask = prevCamMask;
    for (let i = 0; i < savedObjs.length; i += 1) savedObjs[i]!.layers.mask = savedMasks[i]!;
    savedObjs.length = savedMasks.length = 0;
    for (let i = 0; i < waterMats.length; i += 1) waterMats[i]!.depthWrite = savedDepthWrite[i]!;
    renderer.shadowMap.autoUpdate = prevShadowAuto;
    renderer.shadowMap.needsUpdate = prevShadowNeeds;
    renderer.autoClear = prevAuto;
    scene.background = prevBg;
  }
}

/** What blends is not in the presented base, so it is drawn here; the rest, the sky too, is there. */
const blends = (mesh: THREE.Mesh): boolean => [mesh.material].flat().some((m) => m.transparent);

export function renderContinuationPass(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  uiOnly: boolean,
  uiRoots: ReadonlySet<THREE.Object3D>,
  waterSet: ReadonlySet<THREE.Object3D>,
  savedObjs: THREE.Object3D[],
  savedMasks: number[],
): void {
  const [prevBg, prevAuto, prevShadowAuto, prevShadowNeeds, prevCamMask] = [
    scene.background,
    renderer.autoClear,
    renderer.shadowMap.autoUpdate,
    renderer.shadowMap.needsUpdate,
    camera.layers.mask,
  ];
  const visit = (obj: THREE.Object3D, inUi: boolean): void => {
    if (!obj.visible) return;
    const nextInUi = inUi || (uiOnly && uiRoots.has(obj));
    const isDrawable =
      obj instanceof THREE.Mesh ||
      obj instanceof THREE.Sprite ||
      obj instanceof THREE.Line ||
      obj instanceof THREE.Points;
    const keep =
      (obj.layers.mask & prevCamMask) !== 0 &&
      (!isDrawable || (uiOnly ? nextInUi : !waterSet.has(obj) && blends(obj as THREE.Mesh)));
    const prev = obj.layers.mask;
    const next = keep ? prev | CONTINUATION_LAYER_BIT : prev & ~CONTINUATION_LAYER_BIT;
    if (next !== prev) {
      savedObjs.push(obj);
      savedMasks.push(prev);
      obj.layers.mask = next;
    }
    for (let i = 0; i < obj.children.length; i += 1) visit(obj.children[i]!, nextInUi);
  };
  try {
    scene.background = null;
    renderer.autoClear = renderer.shadowMap.autoUpdate = renderer.shadowMap.needsUpdate = false;
    for (let i = 0; i < scene.children.length; i += 1) visit(scene.children[i]!, false);
    camera.layers.mask = CONTINUATION_LAYER_BIT;
    renderer.render(scene, camera);
  } finally {
    camera.layers.mask = prevCamMask;
    for (let i = 0; i < savedObjs.length; i += 1) savedObjs[i]!.layers.mask = savedMasks[i]!;
    savedObjs.length = savedMasks.length = 0;
    renderer.shadowMap.autoUpdate = prevShadowAuto;
    renderer.shadowMap.needsUpdate = prevShadowNeeds;
    renderer.autoClear = prevAuto;
    scene.background = prevBg;
  }
}

export class PostPipeline {
  readonly targets = new PostTargetPool();
  readonly fallbackTex = createSolidTex(255, 255, 255, 255);
  readonly emptyEmissiveTex = createSolidTex(0, 0, 0, 0);
  readonly mats: PostPassMaterials;
  readonly gbuffer: PostGbufferPass;
  readonly motion: PostMotionPass;
  readonly screenLighting: PostScreenLightingPass;
  readonly invProjTmp = new THREE.Matrix4();
  readonly invViewTmp = new THREE.Matrix4();
  private readonly fallbackRay3D = createEmptyRay3DTex();
  private readonly raySunDirTmp = new THREE.Vector3(0, 1, 0);
  private readonly raySunColTmp = new THREE.Vector3(0, 0, 0);
  readonly texelSsr = new THREE.Vector2();
  readonly texelFull = new THREE.Vector2();
  readonly texelTmp = new THREE.Vector2();
  readonly shaftHalfTexel = new THREE.Vector2(1, 1);
  readonly jitterUv = new THREE.Vector2();
  readonly currUnjitteredViewProj = new THREE.Matrix4();
  readonly prevUnjitteredViewProj = new THREE.Matrix4();
  readonly axisX = new THREE.Vector2(1, 0);
  private readonly axisY = new THREE.Vector2(0, 1);
  private readonly quadGeo = createQuadGeometry();
  private readonly quadScene = new THREE.Scene();
  private readonly quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quadMesh: THREE.Mesh;
  historyRead = 0;
  historyHasData = false;
  taaHistoryRead = 0;
  taaHistoryHasData = false;
  exposureRead = 0;
  exposureHasData = false;
  frameIndex = 0;
  prevWindTime = 0;
  prevWaveTime = 0;

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const sections = parseGlslSections(postGlsl);
    this.gbuffer = new PostGbufferPass(
      renderer,
      sections.gbufferVert!,
      `${sections.postCore!}\n${sections.gbufferFrag!}`,
      this.fallbackTex,
      this.currUnjitteredViewProj,
      this.prevUnjitteredViewProj,
    );
    this.mats = createPostPassMaterials(sections, this.fallbackTex, this.emptyEmissiveTex, this);
    Object.assign(this.mats.bloomExtract.uniforms, {
      uExposureTex: { value: this.fallbackTex },
      uUseAutoExposure: { value: 0 },
    });
    this.mats.bloomExtract.needsUpdate = true;
    this.mats.ssr.fragmentShader = `#define ASHFOX_VOXEL_DDA_AVAILABLE 1\n${ddaGlsl}\n${this.mats.ssr.fragmentShader}`;
    Object.assign(this.mats.ssr.uniforms, {
      uInvView: { value: this.invViewTmp },
      uRaySunDir: { value: this.raySunDirTmp },
      uRaySunColor: { value: this.raySunColTmp },
      uAshfoxRayIndirection3D: { value: this.fallbackRay3D },
      uAshfoxRayGeom3D: { value: this.fallbackRay3D },
      uAshfoxRayEmissive3D: { value: this.fallbackRay3D },
      uAshfoxRayOriginBrick: { value: new THREE.Vector3(0, 0, 0) },
      uAshfoxRayIndirSize: { value: new THREE.Vector3(1, 1, 1) },
      uAshfoxRayPoolBricks: { value: new THREE.Vector3(1, 1, 1) },
      uAshfoxRayReady: { value: 0 },
      uAshfoxRayMaxSteps: { value: 0 },
      uAshfoxRayMaxReach: { value: 0 },
      uAshfoxRaySkyBounce: { value: new THREE.Vector3(0.36, 0.42, 0.56) },
      uAshfoxRayGroundBounce: { value: new THREE.Vector3(0.22, 0.2, 0.18) },
    });
    this.mats.ssr.needsUpdate = true;
    Object.assign(this.mats.composite.uniforms, {
      uInvProj: { value: this.invProjTmp },
      uInvView: { value: this.invViewTmp },
      uEnvHorizon: { value: DEFAULT_ENV_HORIZON.clone() },
      uEnvZenith: { value: DEFAULT_ENV_ZENITH.clone() },
      uEnvStorm: { value: 0 },
      uEnvCloudCover: { value: 0 },
      uEnvDaylight: { value: 1 },
      uEnvIntensity: { value: 0 },
    });
    this.mats.composite.needsUpdate = true;
    this.quadMesh = new THREE.Mesh(this.quadGeo, this.mats.composite);
    this.quadMesh.frustumCulled = false;
    this.quadScene.add(this.quadMesh);
    this.motion = new PostMotionPass(
      renderer,
      this.fallbackTex,
      this.currUnjitteredViewProj,
      this.prevUnjitteredViewProj,
      this.quadMesh,
      this.quadScene,
      this.quadCam,
    );
    this.screenLighting = new PostScreenLightingPass(
      renderer,
      this.fallbackTex,
      this.fallbackRay3D,
      this.quadMesh,
      this.quadScene,
      this.quadCam,
    );
  }

  /** Submit both target variants before polling either. No pass runs, no
   * history or motion state advances, and the real materials own the programs. */
  compilePasses(target: THREE.WebGLRenderTarget) {
    const { renderer, quadMesh, quadScene, quadCam, mats } = this;
    const { composite, all } = mats;
    const original = quadMesh.material;
    try {
      renderer.setRenderTarget(target);
      quadMesh.material = [
        ...all.filter((mat) => mat !== composite),
        ...this.motion.quadMaterials,
        ...this.screenLighting.quadMaterials,
      ];
      const intermediate = renderer.compileAsync(quadScene, quadCam);
      renderer.setRenderTarget(null);
      quadMesh.material = composite;
      const output = renderer.compileAsync(quadScene, quadCam);
      return Promise.all([intermediate, output]).then(() => {
        if (!renderer.extensions.has('KHR_parallel_shader_compile')) return;
        // Three defers reflection until the first draw, even after compileAsync.
        for (const material of [
          ...all,
          ...this.motion.quadMaterials,
          ...this.screenLighting.quadMaterials,
        ]) {
          const { currentProgram } = renderer.properties.get(material) as {
            currentProgram?: { isReady(): boolean; getUniforms(): unknown };
          };
          if (currentProgram?.isReady()) currentProgram.getUniforms();
        }
      });
    } finally {
      quadMesh.material = original;
    }
  }

  /** Reuse the frame's exact material keys, including joint, array, cutout and
   * instancing variants. Never allocate a motion id or sample a pose here. */
  compileSurfaces(holder: THREE.Object3D, scene: THREE.Scene, camera: THREE.Camera) {
    const materials = this.motion.compileIds(holder, camera);
    const originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
    const batch = new THREE.Group();
    batch.visible = false;
    batch.children.push(holder);
    try {
      holder.traverse((mesh) => {
        if (!(mesh instanceof THREE.Mesh)) return;
        const variants: THREE.Material[] = [mesh.material].flat();
        this.gbuffer.prepareVariants(mesh, variants);
        this.motion.prepareVariants(mesh, variants);
        originals.set(mesh, mesh.material);
        mesh.material = variants;
      });
      for (const material of this.renderer.compile(batch, camera, scene)) materials.add(material);
      return materials;
    } finally {
      for (const [mesh, material] of originals) mesh.material = material;
    }
  }

  motionNeedsReset(): boolean {
    return this.motion.needsReset();
  }

  invalidateTemporal(): void {
    this.motion.invalidate();
    this.screenLighting.resetHistory();
  }

  onRenderFailed(): void {
    this.motion.markFrameFailed();
    this.screenLighting.resetHistory();
    this.historyHasData = this.taaHistoryHasData = this.exposureHasData = false;
  }

  drawQuad(mat: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.quadMesh.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quadScene, this.quadCam);
  }

  private downPyramid(
    mat: THREE.ShaderMaterial,
    key: string,
    mips: readonly THREE.WebGLRenderTarget[],
  ): number {
    const u = uniformsOf(mat)[key]!;
    for (let i = 1; i < mips.length; i += 1) {
      const prev = mips[i - 1]!;
      u.value = prev.texture;
      this.texelTmp.set(1 / prev.width, 1 / prev.height);
      this.drawQuad(mat, mips[i]!);
    }
    return Math.max(0, mips.length - 1);
  }

  private pingPong(
    read: number,
    a: THREE.WebGLRenderTarget,
    b: THREE.WebGLRenderTarget,
  ): [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] {
    return read === 0 ? [a, b] : [b, a];
  }

  private runAutoExposure(
    ae: AutoExposureConfig,
    sceneColorTex: THREE.Texture,
    shaftTex: THREE.Texture,
    useShafts: boolean,
    shaftIntensity: number,
    ev: number,
    dt: number,
    reset: boolean,
  ): { readonly tex: THREE.Texture; readonly passes: number } {
    const [readExp, writeExp] = this.pingPong(
      this.exposureRead,
      this.targets.exposureA!,
      this.targets.exposureB!,
    );
    const lu = uniformsOf(this.mats.lumaInit);
    lu.uSceneColorTex!.value = sceneColorTex;
    lu.uShaftTex!.value = shaftTex;
    lu.uShaftIntensity!.value = shaftIntensity;
    lu.uUseShafts!.value = useShafts ? 1 : 0;
    lu.uMinLum!.value = ae.minLuminance;
    lu.uMaxLum!.value = ae.maxLuminance;
    lu.uVignetteWeight!.value = ae.vignetteWeight;
    const mips = this.targets.lumaMips;
    this.drawQuad(this.mats.lumaInit, mips[0]!);
    const passes = 2 + this.downPyramid(this.mats.lumaDown, 'uLumaTex', mips);
    const au = uniformsOf(this.mats.lumaAdapt);
    au.uLumaTex!.value = mips[mips.length - 1]!.texture;
    au.uPrevExposureTex!.value = readExp.texture;
    au.uKeyValue!.value = ae.keyValue;
    au.uCompEv!.value = ae.compensationEv;
    au.uMinEv!.value = ae.minEv;
    au.uMaxEv!.value = ae.maxEv;
    au.uBrightSpeed!.value = ae.adaptBrightSpeed;
    au.uDarkSpeed!.value = ae.adaptDarkSpeed;
    au.uDtSeconds!.value = dt;
    au.uManualEv!.value = ev;
    au.uAutoExposure!.value = 1;
    au.uReset!.value = reset || !this.exposureHasData ? 1 : 0;
    this.drawQuad(this.mats.lumaAdapt, writeExp);
    this.exposureRead = 1 - this.exposureRead;
    this.exposureHasData = true;
    return { tex: writeExp.texture, passes };
  }

  private runBloom(
    emTex: THREE.Texture,
    sceneTex: THREE.Texture,
    thr: number,
    knee: number,
    expTex: THREE.Texture,
    useAutoExp: boolean,
    ev: number,
  ) {
    const { bloomDown, bloomUp } = this.targets;
    const eu = uniformsOf(this.mats.bloomExtract);
    const expScale = useAutoExp ? 1 : Math.max(Math.pow(2, ev), 1e-4);
    eu.uEmissiveTex!.value = emTex;
    eu.uSceneColorTex!.value = sceneTex;
    eu.uExposureTex!.value = expTex;
    eu.uUseAutoExposure!.value = useAutoExp ? 1 : 0;
    eu.uThreshold!.value = thr;
    eu.uKnee!.value = knee;
    eu.uSceneThreshold!.value = POST_SCENE_BLOOM_THRESHOLD / expScale;
    eu.uSceneKnee!.value = POST_SCENE_BLOOM_KNEE / expScale;
    this.drawQuad(this.mats.bloomExtract, bloomDown[0]!);
    let passes = 1 + this.downPyramid(this.mats.bloomDown, 'uSourceTex', bloomDown);
    let tex = bloomDown[bloomDown.length - 1]!.texture;
    const invLevels = 1 / Math.max(1, bloomUp.length - 1);
    for (let i = bloomUp.length - 2; i >= 0; i -= 1) {
      const low = bloomDown[i + 1]!;
      const uu = uniformsOf(this.mats.bloomUp);
      uu.uSourceTex!.value = tex;
      uu.uBaseTex!.value = bloomDown[i]!.texture;
      // Energy-normalized tent blend keeps wide bloom smooth and consistent across resolutions.
      uu.uBlendWeight!.value =
        POST_BLOOM_UP_BASE_WEIGHT + POST_BLOOM_UP_COARSE_DELTA * (1 - i * invLevels);
      this.texelTmp.set(1 / low.width, 1 / low.height);
      this.drawQuad(this.mats.bloomUp, bloomUp[i]!);
      tex = bloomUp[i]!.texture;
      passes += 1;
    }
    return { tex, passes };
  }

  private runGtao(spec: (typeof POST_QUALITY_TIERS)[LookQualityTier]): number {
    const [dnTex, matTex, emTex] = this.targets.gbuffer!.textures as THREE.Texture[];
    const gu = uniformsOf(this.mats.gtao);
    gu.uDepthNormalTex!.value = dnTex!;
    gu.uMaterialTex!.value = matTex!;
    gu.uEmissiveTex!.value = emTex!;
    gu.uInvProj!.value = this.invProjTmp;
    gu.uDirections!.value = spec.gtaoDirections;
    gu.uSteps!.value = spec.gtaoSteps;
    gu.uRadiusM!.value = spec.gtaoRadiusM;
    gu.uPower!.value = spec.gtaoPower;
    this.drawQuad(this.mats.gtao, this.targets.gtaoA!);
    const bu = uniformsOf(this.mats.gtaoBlur);
    bu.uDepthNormalTex!.value = dnTex!;
    bu.uMaterialTex!.value = matTex!;
    bu.uEmissiveTex!.value = emTex!;
    bu.uRadiusM!.value = spec.gtaoRadiusM;
    bu.uGtaoTex!.value = this.targets.gtaoA!.texture;
    bu.uAxis!.value = this.axisX;
    this.drawQuad(this.mats.gtaoBlur, this.targets.gtaoB!);
    bu.uGtaoTex!.value = this.targets.gtaoB!.texture;
    bu.uAxis!.value = this.axisY;
    this.drawQuad(this.mats.gtaoBlur, this.targets.gtaoA!);
    return 3;
  }

  private runSsr(
    scene: THREE.Scene,
    proj: THREE.Matrix4,
    spec: (typeof POST_QUALITY_TIERS)[LookQualityTier],
    ssrReset: boolean,
    useHistory: boolean,
    options?: PostRenderOptions,
    producers?: Phase2ProducerBundle,
    sceneColorOverride?: THREE.Texture,
    camera?: THREE.PerspectiveCamera,
  ): number {
    const [dnTex, matTex, emTex] = this.targets.gbuffer!.textures as THREE.Texture[];
    const velTex = this.targets.resolvedVelocity!.texture;
    const [readHist, writeHist] = this.pingPong(
      this.historyRead,
      this.targets.historyA!,
      this.targets.historyB!,
    );
    const su = uniformsOf(this.mats.ssr);
    su.uSceneColorTex!.value = sceneColorOverride ?? this.targets.scene!.texture;
    su.uDepthNormalTex!.value = dnTex!;
    su.uMaterialTex!.value = matTex!;
    su.uEmissiveTex!.value = emTex!;
    su.uHistoryTex!.value = readHist.texture;
    su.uVelocityTex!.value = velTex;
    (su.uProj!.value as THREE.Matrix4).copy(proj);
    su.uInvProj!.value = this.invProjTmp;
    su.uSteps!.value = spec.ssrSteps;
    su.uMaxDistM!.value = spec.ssrMaxDistM;
    su.uHistoryValid!.value = ssrReset ? 0 : 1;
    su.uHistoryAlpha!.value = spec.historyAlpha;
    su.uUseHistory!.value = useHistory ? 1 : 0;
    syncLiveEnvUniforms(su, scene, options);
    if (camera) this.invViewTmp.copy(camera.matrixWorld);
    const sun = producers && !producers.isDisposed() ? producers.sunVisibility : undefined;
    if (sun?.active && sun.uniforms.uAshfoxSunVisDir.value.w > 0.001) {
      const d = sun.uniforms.uAshfoxSunVisDir.value;
      const sc = sun.uniforms.uAshfoxSunVisSunColor.value;
      this.raySunDirTmp.set(d.x, d.y, d.z).normalize();
      this.raySunColTmp.set(sc.r * d.w, sc.g * d.w, sc.b * d.w);
    } else {
      this.raySunDirTmp.set(0, 1, 0);
      this.raySunColTmp.set(0, 0, 0);
    }
    const ray = producers && !producers.isDisposed() ? producers.rayUniforms : undefined;
    syncRayTraceUniforms(su, ray, this.fallbackRay3D);
    this.drawQuad(this.mats.ssr, writeHist);
    this.historyRead = 1 - this.historyRead;
    this.historyHasData = true;
    producers?.setSsrHandoff(writeHist.texture, options?.effectWeight ?? 1);
    return 1;
  }

  private renderGbufferForFrame(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    width: number,
    height: number,
    invProj: THREE.Matrix4,
    resetMotion: boolean,
    options?: PostRenderOptions,
  ): number {
    const gb = this.targets.gbuffer!;
    const windTime = options?.windTime ?? 0;
    const waveTime = options?.waveTime ?? 0;
    const gbufferSwaps = this.gbuffer.render(
      gb,
      scene,
      camera,
      options?.surfaceWetness ?? 0,
      options?.puddleCoverage ?? 0,
      windTime,
      waveTime,
      this.prevWindTime,
      this.prevWaveTime,
      resetMotion,
      isDynamicMotionMesh,
      options?.rainIntensity ?? 0,
      options?.rippleTime ?? 0,
    );
    const dynSwaps = this.motion.renderDynamicGbuffer(
      gb,
      scene,
      camera,
      options?.surfaceWetness ?? 0,
      options?.puddleCoverage ?? 0,
      windTime,
      waveTime,
      this.prevWindTime,
      this.prevWaveTime,
      resetMotion,
    );
    this.motion.renderIdPass(
      this.targets.currObjectId!,
      scene,
      camera,
      windTime,
      waveTime,
      resetMotion,
    );
    this.motion.resolveVelocity(
      this.targets.resolvedVelocity!,
      gb,
      this.targets.currObjectId!,
      this.targets.prevDepthNormal!,
      this.targets.prevObjectId!,
      resetMotion,
    );
    this.texelSsr.set(1 / gb.width, 1 / gb.height);
    this.texelFull.set(1 / width, 1 / height);
    this.invProjTmp.copy(invProj);
    return gbufferSwaps + dynSwaps;
  }

  /** Computes current-scene G-buffer + SSR against the pre-water opaque color before water draws. */
  runWaterSsrPrepass(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    tier: LookQualityTier,
    width: number,
    height: number,
    proj: THREE.Matrix4,
    invProj: THREE.Matrix4,
    ssrReset: boolean,
    resetMotion: boolean,
    opaqueColorTex: THREE.Texture,
    options?: PostRenderOptions,
    producers?: Phase2ProducerBundle,
  ): { readonly gbufferSwaps: number; readonly texture: THREE.Texture } {
    const spec = POST_QUALITY_TIERS[tier];
    const gbufferSwaps = this.renderGbufferForFrame(
      scene,
      camera,
      width,
      height,
      invProj,
      resetMotion,
      options,
    );
    this.runSsr(
      scene,
      proj,
      spec,
      ssrReset,
      passFlag(options, 'history'),
      options,
      producers,
      opaqueColorTex,
      camera,
    );
    const [latestHist] = this.pingPong(
      this.historyRead,
      this.targets.historyA!,
      this.targets.historyB!,
    );
    return { gbufferSwaps, texture: latestHist.texture };
  }

  private stripWaterFromSsr(
    latestHist: THREE.WebGLRenderTarget,
    scratchHist: THREE.WebGLRenderTarget,
  ): THREE.Texture {
    const su = uniformsOf(this.mats.ssrStripWater);
    su.uSsrTex!.value = latestHist.texture;
    su.uMaterialTex!.value = this.targets.gbuffer!.textures[1]!;
    this.drawQuad(this.mats.ssrStripWater, scratchHist);
    return scratchHist.texture;
  }

  private runShafts(
    camera: THREE.PerspectiveCamera,
    width: number,
    height: number,
    shaftIntensity: number,
    transparent: boolean,
    producers?: Phase2ProducerBundle,
  ) {
    const sunVis = producers && !producers.isDisposed() ? producers.sunVisibility : undefined;
    const depthTex = this.targets.scene!.depthTexture;
    if (
      sunVis?.active &&
      shaftIntensity > 0.0001 &&
      sunVis.uniforms.uAshfoxSunVisReady.value > 0.5 &&
      sunVis.uniforms.uAshfoxSunVisDir.value.w > 0.001 &&
      depthTex &&
      !transparent
    ) {
      const half = sunVis.renderShafts(this.renderer, camera, depthTex, width, height);
      if (half) {
        this.shaftHalfTexel.set(1 / Math.max(1, half.width), 1 / Math.max(1, half.height));
        return {
          tex: half.texture,
          sigmaM: sunVis.uniforms.uAshfoxShaftParams.value.w,
          active: true,
          passes: 1,
        };
      }
    }
    return { tex: this.fallbackTex, sigmaM: 1, active: false, passes: 0 };
  }

  private compose(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    sceneColorTex: THREE.Texture,
    expTex: THREE.Texture,
    shaft: { readonly tex: THREE.Texture; readonly sigmaM: number; readonly active: boolean },
    shaftIntensity: number,
    readHist: THREE.WebGLRenderTarget,
    writeHist: THREE.WebGLRenderTarget,
    spec: (typeof POST_QUALITY_TIERS)[LookQualityTier],
    camSpec: (typeof TEMPORAL_CAMERA_TIERS)[LookQualityTier],
    ev: number,
    flags: number,
    aoApplied: boolean,
    options?: PostRenderOptions,
  ): number {
    const [dnTex, matTex, emTex] = this.targets.gbuffer!.textures as THREE.Texture[];
    const velTex = this.targets.resolvedVelocity!.texture;
    const [useGtao, useSsr, useBloom, useAgx, useTaa, useAutoExp, taaReset] = [
      (flags & 1) !== 0,
      (flags & 2) !== 0,
      (flags & 4) !== 0,
      (flags & 8) !== 0,
      (flags & 16) !== 0,
      (flags & 32) !== 0,
      (flags & 64) !== 0,
    ];
    const [readTaa, writeTaa] = this.pingPong(
      this.taaHistoryRead,
      this.targets.taaHistoryA!,
      this.targets.taaHistoryB!,
    );
    // Lighting has finished reading the scene. Reuse its color for this frame’s
    // TAA output. With lighting disabled, preserve the unlit input separately.
    if (useTaa && sceneColorTex === writeTaa.texture) {
      const copy = this.targets.sceneLit!;
      this.renderer.initRenderTarget(copy);
      this.renderer.copyTextureToTexture(sceneColorTex, copy.texture);
      sceneColorTex = copy.texture;
    }
    const [cu, tu] = [uniformsOf(this.mats.composite), uniformsOf(this.mats.taa)];
    cu.uSceneColorTex!.value = sceneColorTex;
    cu.uDepthNormalTex!.value = dnTex!;
    cu.uVelocityTex!.value = velTex;
    cu.uExposureTex!.value = expTex;
    cu.uShaftTex!.value = shaft.tex;
    cu.uShaftSigmaM!.value = shaft.sigmaM;
    cu.uShaftIntensity!.value = shaftIntensity;
    cu.uCameraFar!.value = camera.far;
    cu.uUseShafts!.value = shaft.active ? 1 : 0;
    cu.uUseTaa!.value = useTaa ? 1 : 0;
    const refract = bindShockWaves(
      scene,
      camera,
      this.mats.composite,
      this.targets.scene!.depthTexture,
      this.renderer.capabilities.reversedDepthBuffer,
    );
    let passes = 1;
    if (useTaa) {
      for (const k of TAA_SHARED_KEYS) tu[k]!.value = cu[k]!.value;
      tu.uUseTaa!.value = 1;
      tu.uTaaHistoryTex!.value = readTaa.texture;
      tu.uHistoryValid!.value = taaReset ? 0 : 1;
      tu.uBaseAlpha!.value = camSpec.taaBaseAlpha;
      // Both TAA colors share the current scene depth. Preserve it for refraction.
      const clearDepth = this.renderer.autoClearDepth;
      try {
        if (refract) this.renderer.autoClearDepth = false;
        this.drawQuad(this.mats.taa, writeTaa);
      } finally {
        this.renderer.autoClearDepth = clearDepth;
      }
      this.taaHistoryRead = 1 - this.taaHistoryRead;
      this.targets.scene = readTaa;
      this.taaHistoryHasData = true;
      this.frameIndex = (this.frameIndex + 1) % Math.max(1, camSpec.jitterFrames);
      passes += 1;
    }
    const bloomSourceTex = useTaa ? writeTaa.texture : sceneColorTex;
    const bloom =
      useBloom && this.targets.bloomDown.length > 0
        ? this.runBloom(
            emTex!,
            bloomSourceTex,
            spec.bloomThreshold,
            spec.bloomKnee,
            expTex,
            useAutoExp,
            ev,
          )
        : { tex: this.fallbackTex, passes: 0 };
    cu.uMaterialTex!.value = matTex!;
    cu.uEmissiveTex!.value = emTex!;
    cu.uGtaoTex!.value = this.targets.gtaoA!.texture;
    cu.uSsrTex!.value = writeHist.texture;
    cu.uBloomTex!.value = bloom.tex;
    cu.uHistoryTex!.value = readHist.texture;
    cu.uTaaTex!.value = writeTaa.texture;
    cu.uExposureMul!.value = Math.pow(2, ev);
    const weight = options?.effectWeight ?? 1;
    cu.uEffectWeight!.value = weight;
    cu.uBloomIntensity!.value = spec.bloomIntensity * weight;
    cu.uIndirectShare!.value = options?.indirectShare ?? 0.85;
    cu.uVignetteStrength!.value = options?.transparent ? 0 : 0.18 * weight;
    bindFilmGradeUniforms(cu, options?.filmGrade);
    cu.uUseGtao!.value = useGtao && !aoApplied ? 1 : 0;
    cu.uUseSsr!.value = useSsr ? 1 : 0;
    cu.uUseBloom!.value = useBloom ? 1 : 0;
    cu.uUseAgx!.value = useAgx ? 1 : 0;
    cu.uUseAutoExposure!.value = useAutoExp ? 1 : 0;
    this.invViewTmp.copy(camera.matrixWorld);
    syncLiveEnvUniforms(cu, scene, options);
    cu.uEnvIntensity!.value = scene.environment ? Math.max(0, scene.environmentIntensity) : 0;
    cu.uDebugView!.value = DEBUG_VIEW_INDEX[options?.debugView ?? 'final'];
    this.drawQuad(this.mats.composite, null);
    return passes + bloom.passes;
  }

  private maybeRunScreenLight(
    sceneColorTex: THREE.Texture,
    camera: THREE.PerspectiveCamera,
    proj: THREE.Matrix4,
    invProj: THREE.Matrix4,
    tier: LookQualityTier,
    useGtao: boolean,
    resetMotion: boolean,
    transparent: boolean,
    debugView: string,
    indirectShare = 0.85,
    weight = 1,
    producers?: Phase2ProducerBundle,
  ): { readonly tex: THREE.Texture; readonly passes: number } {
    if (!useGtao || transparent || (debugView !== 'final' && debugView !== 'taa')) {
      return { tex: sceneColorTex, passes: 0 };
    }
    const passes = this.screenLighting.render(
      sceneColorTex,
      this.targets.gbuffer!,
      this.targets.prevDepthNormal!,
      this.targets.resolvedVelocity!.texture,
      this.targets.gtaoA!.texture,
      this.targets.screenLightA!,
      this.targets.screenLightB!,
      this.targets.screenLightScratch!,
      this.targets.sceneLit!,
      camera,
      proj,
      invProj,
      tier,
      useGtao,
      resetMotion,
      producers,
      indirectShare,
      weight,
    );
    return { tex: this.targets.sceneLit!.texture, passes };
  }

  execute(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    tier: LookQualityTier,
    width: number,
    height: number,
    ev: number,
    proj: THREE.Matrix4,
    invProj: THREE.Matrix4,
    ae: AutoExposureConfig,
    useTaa: boolean,
    useAutoExp: boolean,
    frameReset: boolean,
    ssrReset: boolean,
    taaReset: boolean,
    resetMotion: boolean,
    jitterIndex: number,
    historyResets: number,
    targetAllocations: number,
    options?: PostRenderOptions,
    producers?: Phase2ProducerBundle,
    precomputedSsrSwaps = -1,
    hasWater = false,
  ): PostFrameStats {
    const [spec, camSpec] = [POST_QUALITY_TIERS[tier], TEMPORAL_CAMERA_TIERS[tier]];
    const [useGtao, useSsr, useBloom, useHistory, useAgx] = [
      passFlag(options, 'gtao'),
      passFlag(options, 'ssr'),
      passFlag(options, 'bloom'),
      passFlag(options, 'history'),
      passFlag(options, 'agx'),
    ];
    const [windTime, waveTime, shaftIntensity] = [
      options?.windTime ?? 0,
      options?.waveTime ?? 0,
      Math.max(0, options?.shaftIntensity ?? 1),
    ];
    const precomputed = precomputedSsrSwaps >= 0;
    const gbufferSwaps = precomputed
      ? precomputedSsrSwaps
      : this.renderGbufferForFrame(scene, camera, width, height, invProj, resetMotion, options);
    let passes = 4 + (useGtao ? this.runGtao(spec) : 0);
    const debugView = options?.debugView ?? 'final';
    const sl = this.maybeRunScreenLight(
      this.targets.scene!.texture,
      camera,
      proj,
      invProj,
      tier,
      useGtao,
      resetMotion,
      Boolean(options?.transparent),
      debugView,
      options?.indirectShare,
      options?.effectWeight,
      producers,
    );
    passes += sl.passes;
    const sceneColorTex = sl.tex;
    let [latestHist, scratchHist] = this.pingPong(
      this.historyRead,
      this.targets.historyA!,
      this.targets.historyB!,
    );
    if (useSsr) {
      if (precomputed) {
        passes += 1;
      } else {
        passes += this.runSsr(
          scene,
          proj,
          spec,
          ssrReset,
          useHistory,
          options,
          producers,
          undefined,
          camera,
        );
        [latestHist, scratchHist] = this.pingPong(
          this.historyRead,
          this.targets.historyA!,
          this.targets.historyB!,
        );
      }
    } else {
      producers?.setSsrHandoff(null, 0);
    }
    const stripWater = hasWater && useSsr && debugView !== 'ssr' && debugView !== 'history';
    const ssrCompositeTex = stripWater ? this.stripWaterFromSsr(latestHist, scratchHist) : null;
    if (stripWater) passes += 1;
    const shaft = this.runShafts(
      camera,
      width,
      height,
      shaftIntensity,
      Boolean(options?.transparent),
      producers,
    );
    const exp = useAutoExp
      ? this.runAutoExposure(
          ae,
          sceneColorTex,
          shaft.tex,
          shaft.active,
          shaftIntensity,
          ev,
          Math.max(0, options?.dtSeconds ?? 1 / 60),
          frameReset,
        )
      : { tex: this.fallbackTex, passes: 0 };
    const flags =
      (useGtao ? 1 : 0) |
      (useSsr ? 2 : 0) |
      (useBloom ? 4 : 0) |
      (useAgx ? 8 : 0) |
      (useTaa ? 16 : 0) |
      (useAutoExp ? 32 : 0) |
      (taaReset ? 64 : 0);
    const ssrSlot: THREE.WebGLRenderTarget = ssrCompositeTex ? scratchHist : latestHist;
    const histSlot: THREE.WebGLRenderTarget = ssrCompositeTex ? latestHist : scratchHist;
    passes +=
      shaft.passes +
      exp.passes +
      this.compose(
        scene,
        camera,
        sceneColorTex,
        exp.tex,
        shaft,
        shaftIntensity,
        histSlot,
        ssrSlot,
        spec,
        camSpec,
        ev,
        flags,
        sl.passes > 0,
        options,
      );
    this.motion.commitFrame(this.targets.gbuffer!, this.targets.prevDepthNormal!);
    this.targets.swapObjectIds();
    this.prevUnjitteredViewProj.copy(this.currUnjitteredViewProj);
    this.prevWindTime = windTime;
    this.prevWaveTime = waveTime;
    return makePostStats(
      this.targets.memory,
      tier,
      width,
      height,
      historyResets,
      targetAllocations,
      passes,
      ev,
      gbufferSwaps,
      jitterIndex,
      0,
      useAutoExp,
      useTaa,
    );
  }

  dispose(): void {
    this.gbuffer.dispose();
    this.motion.dispose();
    this.screenLighting.dispose();
    this.targets.release();
    uniformsOf(this.mats.composite).uEmissiveTex!.value = this.emptyEmissiveTex;
    this.quadGeo.dispose();
    this.fallbackRay3D.dispose();
    this.fallbackTex.dispose();
    this.emptyEmissiveTex.dispose();
    for (let i = 0; i < this.mats.all.length; i += 1) this.mats.all[i]!.dispose();
  }
}
