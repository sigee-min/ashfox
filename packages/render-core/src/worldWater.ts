import * as THREE from 'three';
import {
  ASHFOX_POM_ENABLE_UNIFORM,
  ASHFOX_REFL_DETAIL_LAYER,
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_WATER_FRAGMENT_GLSL,
  WORLD_WATER_TUNING,
  WORLD_WATER_VERTEX_GLSL,
  applyObliqueClipToProjArray,
  computeReflectedCameraPose,
  computeUnderwaterBlend,
} from '@ashfox/engine-core/exports/worldSdk';
import { isSoftwareWebGl } from './webglSoftware';
import type { WorldWaterEnv } from './worldAtmo';
import {
  assignWorldReflectionLayers,
  collectWaterEntries,
  collectWaterInfo,
  isObjectVisible,
  probeCameraWater,
  type WaterInfo,
  type WaterMeshEntry,
  type WaterQuad,
} from './worldWaterProbe';

const WATER_DEFAULTS = DEFAULT_ASHFOX_SETTINGS.water;
const BIAS_MATRIX = new THREE.Matrix4().makeScale(0.5, 0.5, 0.5).setPosition(0.5, 0.5, 0.5);

type BeforeRenderHook = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) => void;

interface MountedWorldWater {
  update(
    dt: number,
    env?: Partial<WorldWaterEnv> & { readonly envMap?: THREE.Texture | null },
  ): void;
  renderReflection(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void;
  dispose(): void;
}

const readWaterNum = (cfg: Record<string, unknown> | undefined, key: string, fallback: number) =>
  typeof cfg?.[key] === 'number' ? (cfg[key] as number) : fallback;

const buildWaterMaterial = (
  rippleMap: THREE.Texture | null,
  hasDepth: boolean,
  exported: Record<string, unknown> | undefined,
): THREE.ShaderMaterial => {
  const mat = new THREE.ShaderMaterial({
    vertexShader: WORLD_WATER_VERTEX_GLSL,
    fragmentShader: WORLD_WATER_FRAGMENT_GLSL,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uFlowSpeed: { value: readWaterNum(exported, 'flowSpeed', WATER_DEFAULTS.flowSpeed) },
      uClarity: { value: readWaterNum(exported, 'clarity', WATER_DEFAULTS.clarity) },
      uWaveHeight: { value: readWaterNum(exported, 'waveHeight', WATER_DEFAULTS.waveHeight) },
      uRefraction: { value: readWaterNum(exported, 'refraction', WATER_DEFAULTS.refraction) },
      uFoamStrength: { value: readWaterNum(exported, 'foamStrength', WATER_DEFAULTS.foamStrength) },
      uCausticsStrength: {
        value: readWaterNum(exported, 'causticsStrength', WATER_DEFAULTS.causticsStrength),
      },
      uGodRayStrength: {
        value: readWaterNum(exported, 'godRayStrength', WATER_DEFAULTS.godRayStrength),
      },
      uUnderwaterClarity: {
        value: readWaterNum(exported, 'underwaterClarity', WATER_DEFAULTS.underwaterClarity),
      },
      uHasRippleMap: { value: rippleMap ? 1 : 0 },
      uRippleMap: { value: rippleMap },
      uHasEnvMap: { value: 0 },
      uEnvMap: { value: null },
      uHasPlanarRefl: { value: 0 },
      uPlanarReflMap: { value: null },
      uHasSceneDepth: { value: 0 },
      uSceneColorMap: { value: null },
      uSceneDepthMap: { value: null },
      uCameraNear: { value: 0.25 },
      uCameraFar: { value: 1000 },
      uResolution: { value: new THREE.Vector2(1, 1) },
      uReflMatrix: { value: new THREE.Matrix4() },
      uWaterY: { value: 0 },
      uIsUnderwater: { value: 0 },
      uHasDepth: { value: hasDepth ? 1 : 0 },
      uSunDir: { value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() },
      uSunColor: { value: new THREE.Color(1.0, 0.96, 0.88) },
      uSkyColor: { value: new THREE.Color('#5c93d4') },
      uHorizonColor: { value: new THREE.Color('#c6dff4') },
      uFogColor: { value: new THREE.Color('#cfe4f7') },
      uFogDensity: { value: 0.0012 },
    },
  });
  mat.name = 'world_water';
  return mat;
};

const buildWaterCascadeMaterial = (base: THREE.ShaderMaterial): THREE.ShaderMaterial => {
  const mat = new THREE.ShaderMaterial({
    vertexShader: WORLD_WATER_VERTEX_GLSL,
    fragmentShader: WORLD_WATER_FRAGMENT_GLSL,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
    uniforms: base.uniforms,
  });
  mat.name = 'world_water_cascade';
  return mat;
};

const syncWaterUniformEnv = (
  u: Record<string, THREE.IUniform>,
  env?: Partial<WorldWaterEnv> & { readonly envMap?: THREE.Texture | null },
): void => {
  if (!env) return;
  if (env.sunDir) (u.uSunDir!.value as THREE.Vector3).copy(env.sunDir);
  if (env.sunColor) (u.uSunColor!.value as THREE.Color).copy(env.sunColor);
  if (env.skyColor) (u.uSkyColor!.value as THREE.Color).copy(env.skyColor);
  if (env.horizonColor) (u.uHorizonColor!.value as THREE.Color).copy(env.horizonColor);
  if (env.fogColor) (u.uFogColor!.value as THREE.Color).copy(env.fogColor);
  if (typeof env.fogDensity === 'number') u.uFogDensity!.value = env.fogDensity;
  if ('envMap' in env) {
    const eqEnv =
      env.envMap && env.envMap.mapping === THREE.EquirectangularReflectionMapping
        ? env.envMap
        : null;
    u.uEnvMap!.value = eqEnv;
    u.uHasEnvMap!.value = eqEnv ? 1 : 0;
  }
};

const findAncestorScene = (root?: THREE.Object3D): THREE.Scene | null => {
  let cur: THREE.Object3D | null | undefined = root;
  while (cur) {
    if ((cur as THREE.Scene).isScene) return cur as THREE.Scene;
    cur = cur.parent;
  }
  return null;
};

interface PlanarState {
  readonly entries: readonly WaterMeshEntry[];
  readonly quads: readonly WaterQuad[];
  readonly seaLevel: number;
  readonly reflCam: THREE.PerspectiveCamera;
  readonly reflMatrix: THREE.Matrix4;
  readonly projScreenMatrix: THREE.Matrix4;
  readonly frustum: THREE.Frustum;
  readonly size: THREE.Vector2;
  readonly camPos: THREE.Vector3;
  readonly camFwd: THREE.Vector3;
  readonly camUp: THREE.Vector3;
  readonly quat: THREE.Quaternion;
  readonly clipPlane: THREE.Plane;
  readonly uwColor: THREE.Color;
  reflRT: THREE.WebGLRenderTarget | null;
  rtW: number;
  rtH: number;
  savedFog: THREE.Scene['fog'] | undefined;
  uwFog: THREE.FogExp2 | null;
  hookScene: THREE.Scene | null;
  lastWaterY: number | undefined;
}

const ensureReflectionRT = (
  st: PlanarState,
  renderer: THREE.WebGLRenderer,
): THREE.WebGLRenderTarget => {
  renderer.getSize(st.size);
  const pr = renderer.getPixelRatio();
  const wFull = Math.max(1, st.size.x * pr);
  const hFull = Math.max(1, st.size.y * pr);
  const scale = Math.min(0.5, WORLD_WATER_TUNING.reflMaxResolutionPx / Math.max(wFull, hFull));
  const w = Math.max(2, Math.floor(wFull * scale));
  const h = Math.max(2, Math.floor(hFull * scale));
  if (st.reflRT && st.rtW === w && st.rtH === h) return st.reflRT;
  st.reflRT?.dispose();
  st.rtW = w;
  st.rtH = h;
  const type = renderer.capabilities.isWebGL2 ? THREE.HalfFloatType : THREE.UnsignedByteType;
  st.reflRT = new THREE.WebGLRenderTarget(w, h, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    type,
    depthBuffer: true,
    generateMipmaps: false,
  });
  return st.reflRT;
};

const restoreSceneFog = (st: PlanarState, scene: THREE.Scene | null): void => {
  if (st.savedFog === undefined || !scene) return;
  scene.fog = st.savedFog;
  st.savedFog = undefined;
};

const applyUnderwaterSceneState = (
  st: PlanarState,
  scene: THREE.Scene,
  camera: THREE.Camera,
  mat: THREE.ShaderMaterial,
  elapsed: number,
  uwClarity: number,
): number => {
  camera.getWorldPosition(st.camPos);
  camera.getWorldDirection(st.camFwd);
  const sample = probeCameraWater(st.quads, st.camPos, st.camFwd, st.seaLevel);
  const uw = computeUnderwaterBlend(st.camPos.y, sample.uwY, sample.submerged);
  mat.uniforms.uIsUnderwater!.value = uw;
  mat.uniforms.uWaterY!.value = sample.waterY;
  const ud = scene.userData as { __ashfoxUnderwater?: number; __ashfoxUnderwaterTime?: number };
  ud.__ashfoxUnderwater = uw;
  ud.__ashfoxUnderwaterTime = elapsed;
  if (uw <= 0.01) {
    restoreSceneFog(st, scene);
    return uw;
  }
  if (st.savedFog === undefined) st.savedFog = scene.fog;
  const baseCol = st.savedFog && 'color' in st.savedFog ? st.savedFog.color : st.uwColor;
  const baseDen = st.savedFog instanceof THREE.FogExp2 ? st.savedFog.density : 0.0012;
  const targetDen = 0.075 - Math.max(0, Math.min(1, uwClarity)) * 0.045;
  st.uwFog ??= new THREE.FogExp2(st.uwColor.clone(), targetDen);
  st.uwFog.color.copy(baseCol).lerp(st.uwColor, uw);
  st.uwFog.density = baseDen + (targetDen - baseDen) * uw;
  scene.fog = st.uwFog;
  return uw;
};

const setupMirroredCamera = (st: PlanarState, camera: THREE.Camera, waterY: number): void => {
  const pCam = camera as THREE.PerspectiveCamera;
  if (pCam.isPerspectiveCamera) {
    st.reflCam.fov = pCam.fov;
    st.reflCam.aspect = pCam.aspect;
    st.reflCam.near = pCam.near;
    st.reflCam.far = Math.min(pCam.far, WORLD_WATER_TUNING.reflMaxFarM);
    st.reflCam.zoom = pCam.zoom;
    st.reflCam.updateProjectionMatrix();
  } else {
    st.reflCam.projectionMatrix.copy(camera.projectionMatrix);
  }
  st.reflCam.layers.mask = camera.layers.mask & ~(1 << ASHFOX_REFL_DETAIL_LAYER);
  camera.getWorldQuaternion(st.quat);
  st.camUp.copy(camera.up).applyQuaternion(st.quat);
  const pose = computeReflectedCameraPose(
    [st.camPos.x, st.camPos.y, st.camPos.z],
    [st.camFwd.x, st.camFwd.y, st.camFwd.z],
    [st.camUp.x, st.camUp.y, st.camUp.z],
    waterY,
  );
  st.reflCam.position.set(pose.position[0], pose.position[1], pose.position[2]);
  st.reflCam.up.set(pose.up[0], pose.up[1], pose.up[2]);
  st.reflCam.lookAt(pose.target[0], pose.target[1], pose.target[2]);
  st.reflCam.updateMatrixWorld(true);
  st.clipPlane
    .setComponents(0, 1, 0, -(waterY - WORLD_WATER_TUNING.planarClipBiasM))
    .applyMatrix4(st.reflCam.matrixWorldInverse);
  applyObliqueClipToProjArray(st.reflCam.projectionMatrix.elements, [
    st.clipPlane.normal.x,
    st.clipPlane.normal.y,
    st.clipPlane.normal.z,
    st.clipPlane.constant,
  ]);
  st.reflMatrix
    .copy(BIAS_MATRIX)
    .multiply(st.reflCam.projectionMatrix)
    .multiply(st.reflCam.matrixWorldInverse);
};

const collectFrustumWaterQuads = (st: PlanarState, camera: THREE.Camera): WaterQuad[] => {
  camera.updateMatrixWorld();
  st.projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  st.frustum.setFromProjectionMatrix(st.projScreenMatrix);
  const visibleQuads: WaterQuad[] = [];
  for (const entry of st.entries) {
    if (!isObjectVisible(entry.mesh) || !st.frustum.intersectsBox(entry.bounds)) continue;
    for (const q of entry.quads) visibleQuads.push(q);
  }
  return visibleQuads;
};

const renderPlanarTarget = (
  st: PlanarState,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  meshes: Set<THREE.Mesh>,
  rt: THREE.WebGLRenderTarget,
  firstPass: boolean,
): void => {
  const vis = new Map<THREE.Mesh, boolean>();
  for (const m of meshes) {
    vis.set(m, m.visible);
    m.visible = false;
  }
  const sky = scene.getObjectByName('ashfoxWorldSky');
  const skyPos = sky ? sky.position.clone() : null;
  if (sky) sky.position.copy(st.reflCam.position);
  const [prevRT, prevXr, prevSh] = [
    renderer.getRenderTarget(),
    renderer.xr.enabled,
    renderer.shadowMap.autoUpdate,
  ];
  renderer.xr.enabled = false;
  if (!firstPass) renderer.shadowMap.autoUpdate = false;
  try {
    ASHFOX_POM_ENABLE_UNIFORM.value = 0;
    renderer.setRenderTarget(rt);
    renderer.clear();
    renderer.render(scene, st.reflCam);
  } finally {
    ASHFOX_POM_ENABLE_UNIFORM.value = 1;
    renderer.setRenderTarget(prevRT);
    renderer.xr.enabled = prevXr;
    renderer.shadowMap.autoUpdate = prevSh;
    for (const [m, v] of vis) m.visible = v;
    if (sky && skyPos) sky.position.copy(skyPos);
  }
};

const drawPlanarPass = (
  st: PlanarState,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  mat: THREE.ShaderMaterial,
  meshes: Set<THREE.Mesh>,
): void => {
  if (meshes.size === 0 || isSoftwareWebGl(renderer)) {
    mat.uniforms.uHasPlanarRefl!.value = 0;
    return;
  }
  const visibleQuads = collectFrustumWaterQuads(st, camera);
  if (visibleQuads.length === 0) {
    mat.uniforms.uHasPlanarRefl!.value = 0;
    return;
  }
  camera.getWorldPosition(st.camPos);
  camera.getWorldDirection(st.camFwd);
  const sample = probeCameraWater(
    visibleQuads,
    st.camPos,
    st.camFwd,
    st.seaLevel,
    st.lastWaterY,
    st.quads,
  );
  if (!sample.hasBelow || sample.submerged || st.camPos.y < sample.waterY + 0.02) {
    mat.uniforms.uHasPlanarRefl!.value = 0;
    return;
  }
  st.lastWaterY = sample.waterY;
  setupMirroredCamera(st, camera, sample.waterY);
  const firstPass = st.reflRT === null;
  const rt = ensureReflectionRT(st, renderer);
  renderPlanarTarget(st, renderer, scene, meshes, rt, firstPass);
  mat.uniforms.uPlanarReflMap!.value = rt.texture;
  mat.uniforms.uHasPlanarRefl!.value = 1;
  (mat.uniforms.uReflMatrix!.value as THREE.Matrix4).copy(st.reflMatrix);
  mat.uniforms.uWaterY!.value = sample.waterY;
};

const createPlanarState = (meshes: Set<THREE.Mesh>, seaLevel: number): PlanarState => {
  const { entries, quads } = collectWaterEntries(meshes);
  return {
    entries,
    quads,
    seaLevel,
    reflCam: new THREE.PerspectiveCamera(),
    reflMatrix: new THREE.Matrix4(),
    projScreenMatrix: new THREE.Matrix4(),
    frustum: new THREE.Frustum(),
    size: new THREE.Vector2(),
    camPos: new THREE.Vector3(),
    camFwd: new THREE.Vector3(),
    camUp: new THREE.Vector3(),
    quat: new THREE.Quaternion(),
    clipPlane: new THREE.Plane(),
    uwColor: new THREE.Color(...WORLD_WATER_TUNING.underwaterTint),
    reflRT: null,
    rtW: 0,
    rtH: 0,
    savedFog: undefined,
    uwFog: null,
    hookScene: null,
    lastWaterY: undefined,
  };
};

const attachBeforeRenderHook = (
  st: PlanarState,
  root: THREE.Object3D | undefined,
  hook: BeforeRenderHook,
): void => {
  if (st.hookScene) return;
  const scene = findAncestorScene(root);
  if (!scene) return;
  const ud = scene.userData as { __ashfoxBeforeRender?: BeforeRenderHook[] };
  (ud.__ashfoxBeforeRender ??= []).push(hook);
  st.hookScene = scene;
};

const detachBeforeRenderHook = (st: PlanarState, hook: BeforeRenderHook): void => {
  const ud = st.hookScene?.userData as { __ashfoxBeforeRender?: BeforeRenderHook[] } | undefined;
  const hooks = ud?.__ashfoxBeforeRender;
  const idx = hooks ? hooks.indexOf(hook) : -1;
  if (hooks && idx >= 0) hooks.splice(idx, 1);
};

const isCascadeWaterMesh = (mesh: THREE.Mesh): boolean => {
  const ud = mesh.userData as { ashfoxIsCascadeWater?: boolean };
  if (ud.ashfoxIsCascadeWater !== undefined) return ud.ashfoxIsCascadeWater;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const isCascade = mats.some((m) => m?.name === 'world_water_cascade');
  ud.ashfoxIsCascadeWater = isCascade;
  return isCascade;
};

const bindSharedWaterMaterial = (
  info: WaterInfo,
): {
  readonly surfaceMat: THREE.ShaderMaterial;
  readonly cascadeMat: THREE.ShaderMaterial;
} | null => {
  if (info.meshes.size === 0) return null;
  const surfaceMat = buildWaterMaterial(info.rippleMap, info.hasDepth, info.exportedWater);
  const cascadeMat = buildWaterCascadeMaterial(surfaceMat);
  for (const mesh of info.meshes) {
    mesh.material = isCascadeWaterMesh(mesh) ? cascadeMat : surfaceMat;
  }
  return { surfaceMat, cascadeMat };
};

/** Mounts AAA WorldWaterShader onto `*_water` meshes with planar reflections and Snell/Rayleigh optics. */
export const mountWorldWater = (root?: THREE.Object3D): MountedWorldWater => {
  assignWorldReflectionLayers(root);
  const info = collectWaterInfo(root);
  const bound = bindSharedWaterMaterial(info);
  const shaderMat = bound?.surfaceMat ?? null;
  const cascadeMat = bound?.cascadeMat ?? null;
  const meta = (root?.userData as { worldMeta?: { seaLevel?: number } } | undefined)?.worldMeta;
  const planar = createPlanarState(info.meshes, meta?.seaLevel ?? 0);
  const uwClarity = readWaterNum(
    info.exportedWater,
    'underwaterClarity',
    WATER_DEFAULTS.underwaterClarity,
  );
  let elapsed = 0;
  let disposed = false;
  const runBeforeRender: BeforeRenderHook = (renderer, scene, camera) => {
    if (disposed) return;
    camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    if (!shaderMat) return;
    applyUnderwaterSceneState(planar, scene, camera, shaderMat, elapsed, uwClarity);
    drawPlanarPass(planar, renderer, scene, camera, shaderMat, info.meshes);
  };
  attachBeforeRenderHook(planar, root, runBeforeRender);
  return {
    update(dt, env) {
      if (disposed || !shaderMat || !(dt >= 0)) return;
      elapsed += dt;
      shaderMat.uniforms.uTime!.value = elapsed;
      syncWaterUniformEnv(shaderMat.uniforms, env);
      attachBeforeRenderHook(planar, root, runBeforeRender);
    },
    renderReflection: (renderer, scene, camera) => runBeforeRender(renderer, scene, camera),
    dispose() {
      if (disposed) return;
      disposed = true;
      detachBeforeRenderHook(planar, runBeforeRender);
      restoreSceneFog(planar, planar.hookScene);
      planar.reflRT?.dispose();
      planar.reflRT = null;
      info.meshes.clear();
      shaderMat?.dispose();
      cascadeMat?.dispose();
    },
  };
};
