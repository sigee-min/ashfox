import * as THREE from 'three';
import {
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

const WATER_DEFAULTS = DEFAULT_ASHFOX_SETTINGS.water;
const BIAS_MATRIX = new THREE.Matrix4().makeScale(0.5, 0.5, 0.5).setPosition(0.5, 0.5, 0.5);

type BeforeRenderHook = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) => void;

interface WaterQuad {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly y: number;
}

interface MountedWorldWater {
  update(
    dt: number,
    env?: Partial<WorldWaterEnv> & { readonly envMap?: THREE.Texture | null },
  ): void;
  renderReflection(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void;
  dispose(): void;
}

const isWaterMesh = (obj: THREE.Object3D): obj is THREE.Mesh => {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if (mesh.name.endsWith('_water')) return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some((m) => m?.name === 'world_water');
};

const readWaterNum = (cfg: Record<string, unknown> | undefined, key: string, fallback: number) =>
  typeof cfg?.[key] === 'number' ? (cfg[key] as number) : fallback;

interface WaterInfo {
  readonly meshes: Set<THREE.Mesh>;
  rippleMap: THREE.Texture | null;
  hasDepth: boolean;
  exportedWater: Record<string, unknown> | undefined;
}

const visitWaterMesh = (mesh: THREE.Mesh, info: WaterInfo): void => {
  info.meshes.add(mesh);
  if (mesh.geometry?.getAttribute('_water_depth')) info.hasDepth = true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  for (const m of mats) {
    const raw = (m?.userData as { ashfoxWater?: Record<string, unknown> } | undefined)?.ashfoxWater;
    if (!info.exportedWater && raw) info.exportedWater = raw;
    if (!info.rippleMap && (m as THREE.MeshStandardMaterial)?.normalMap) {
      info.rippleMap = (m as THREE.MeshStandardMaterial).normalMap;
    }
  }
};

const collectWaterInfo = (root?: THREE.Object3D): WaterInfo => {
  const info: WaterInfo = {
    meshes: new Set<THREE.Mesh>(),
    rippleMap: null,
    hasDepth: false,
    exportedWater: undefined,
  };
  root?.traverse((obj) => {
    if (isWaterMesh(obj)) visitWaterMesh(obj, info);
  });
  return info;
};

const collectMeshWaterQuads = (mesh: THREE.Mesh, out: WaterQuad[]): void => {
  const pos = mesh.geometry?.getAttribute('position');
  if (!pos) return;
  mesh.updateWorldMatrix(true, false);
  const mw = mesh.matrixWorld;
  const idx = mesh.geometry.index;
  const tris = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  const [v0, v1, v2] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const [e1, e2, n] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  for (let t = 0; t < tris; t += 1) {
    v0.fromBufferAttribute(pos, idx ? idx.getX(t * 3) : t * 3).applyMatrix4(mw);
    v1.fromBufferAttribute(pos, idx ? idx.getX(t * 3 + 1) : t * 3 + 1).applyMatrix4(mw);
    v2.fromBufferAttribute(pos, idx ? idx.getX(t * 3 + 2) : t * 3 + 2).applyMatrix4(mw);
    e1.subVectors(v1, v0);
    e2.subVectors(v2, v0);
    n.crossVectors(e1, e2);
    const len = n.length();
    if (len < 1e-6 || Math.abs(n.y / len) < 0.75) continue;
    out.push({
      minX: Math.min(v0.x, v1.x, v2.x),
      maxX: Math.max(v0.x, v1.x, v2.x),
      minZ: Math.min(v0.z, v1.z, v2.z),
      maxZ: Math.max(v0.z, v1.z, v2.z),
      y: (v0.y + v1.y + v2.y) / 3,
    });
  }
};

const collectAllWaterQuads = (meshes: Set<THREE.Mesh>): WaterQuad[] => {
  const out: WaterQuad[] = [];
  for (const mesh of meshes) collectMeshWaterQuads(mesh, out);
  return out;
};

const probeCameraWater = (
  quads: readonly WaterQuad[],
  camPos: THREE.Vector3,
  lookDir: THREE.Vector3,
  fallbackY: number,
  prevReflY?: number,
): {
  readonly waterY: number;
  readonly submerged: boolean;
  readonly uwY: number;
  readonly hasBelow: boolean;
} => {
  if (quads.length === 0) {
    return { waterY: fallbackY, submerged: false, uwY: fallbackY, hasBelow: false };
  }
  const [px, pz] = [camPos.x + lookDir.x * 16, camPos.z + lookDir.z * 16];
  let bestScore = Infinity;
  let bestY = fallbackY;
  let hasBelow = false;
  let uwY = fallbackY;
  let submerged = false;
  for (const q of quads) {
    const inside =
      camPos.x >= q.minX && camPos.x <= q.maxX && camPos.z >= q.minZ && camPos.z <= q.maxZ;
    if (inside && camPos.y < q.y + 0.08 && (!submerged || q.y < uwY)) {
      submerged = true;
      uwY = q.y;
    }
    if (q.y >= camPos.y - 0.05) continue;
    hasBelow = true;
    const area = Math.max(0.25, (q.maxX - q.minX) * (q.maxZ - q.minZ));
    const dx = Math.max(q.minX - px, 0, px - q.maxX);
    const dz = Math.max(q.minZ - pz, 0, pz - q.maxZ);
    const score = (dx * dx + dz * dz + 1) / Math.sqrt(area);
    if (score < bestScore) {
      bestScore = score;
      bestY = q.y;
    }
  }
  if (hasBelow && prevReflY !== undefined && Math.abs(bestY - prevReflY) <= 0.15) bestY = prevReflY;
  return { waterY: submerged ? uwY : bestY, submerged, uwY, hasBelow };
};

const buildWaterMaterial = (
  rippleMap: THREE.Texture | null,
  hasDepth: boolean,
  exported: Record<string, unknown> | undefined,
): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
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
  readonly quads: readonly WaterQuad[];
  readonly seaLevel: number;
  readonly reflCam: THREE.PerspectiveCamera;
  readonly reflMatrix: THREE.Matrix4;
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
  const w = Math.max(2, Math.floor(st.size.x * pr * 0.5));
  const h = Math.max(2, Math.floor(st.size.y * pr * 0.5));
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
    st.reflCam.far = pCam.far;
    st.reflCam.zoom = pCam.zoom;
  }
  st.reflCam.projectionMatrix.copy(camera.projectionMatrix);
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

const drawPlanarPass = (
  st: PlanarState,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  mat: THREE.ShaderMaterial,
  meshes: Set<THREE.Mesh>,
): void => {
  camera.getWorldPosition(st.camPos);
  camera.getWorldDirection(st.camFwd);
  const sample = probeCameraWater(st.quads, st.camPos, st.camFwd, st.seaLevel, st.lastWaterY);
  const softSkip =
    !sample.hasBelow || sample.submerged || st.camPos.y < sample.waterY + 0.02 || meshes.size === 0;
  if (softSkip || isSoftwareWebGl(renderer)) {
    mat.uniforms.uHasPlanarRefl!.value = 0;
    return;
  }
  st.lastWaterY = sample.waterY;
  setupMirroredCamera(st, camera, sample.waterY);
  const firstPass = st.reflRT === null;
  const rt = ensureReflectionRT(st, renderer);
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
    renderer.setRenderTarget(rt);
    renderer.clear();
    renderer.render(scene, st.reflCam);
  } finally {
    renderer.setRenderTarget(prevRT);
    renderer.xr.enabled = prevXr;
    renderer.shadowMap.autoUpdate = prevSh;
    for (const [m, v] of vis) m.visible = v;
    if (sky && skyPos) sky.position.copy(skyPos);
  }
  mat.uniforms.uPlanarReflMap!.value = rt.texture;
  mat.uniforms.uHasPlanarRefl!.value = 1;
  (mat.uniforms.uReflMatrix!.value as THREE.Matrix4).copy(st.reflMatrix);
  mat.uniforms.uWaterY!.value = sample.waterY;
};

const createPlanarState = (meshes: Set<THREE.Mesh>, seaLevel: number): PlanarState => ({
  quads: collectAllWaterQuads(meshes),
  seaLevel,
  reflCam: new THREE.PerspectiveCamera(),
  reflMatrix: new THREE.Matrix4(),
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
});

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

const bindSharedWaterMaterial = (info: WaterInfo): THREE.ShaderMaterial | null => {
  if (info.meshes.size === 0) return null;
  const mat = buildWaterMaterial(info.rippleMap, info.hasDepth, info.exportedWater);
  for (const mesh of info.meshes) mesh.material = mat;
  return mat;
};

/** Mounts AAA WorldWaterShader onto `*_water` meshes with planar reflections and Snell/Rayleigh optics. */
export const mountWorldWater = (root?: THREE.Object3D): MountedWorldWater => {
  const info = collectWaterInfo(root);
  const shaderMat = bindSharedWaterMaterial(info);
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
    if (disposed || !shaderMat) return;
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
    },
  };
};
