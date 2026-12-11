import * as THREE from 'three';
import { threeAdapter } from './adapter';
import { refreshWorldTransform } from './worldFrame';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  WORLD_WATER_TUNING,
  type WaterTuningSpec,
} from '../../spec/water';
import {
  ASHFOX_POM_ENABLE_UNIFORM,
  WATER_GRID_CELL_M,
  WATER_GRID_MAX_DIM,
  WATER_SKIRT_SPAN_M,
  applyObliqueClipToProjArray,
  buildGridFromHeightBins,
  computeReflectedCameraPose,
  computeUnderwaterBlend,
  createEmptyElevationGrid,
  quatMaxDelta,
  resolveCameraWaterSample,
  stampWaterTriCells,
  type AshfoxWaterElevationGrid,
  type AshfoxWaterHeightBinsInput,
} from './worldWaterMath';

export type { AshfoxWaterHeightBins, AshfoxWaterHeightBinsInput } from './worldWaterMath';
export { resolveCameraWaterSample } from './worldWaterMath';

interface AshfoxWaterMeshEntry {
  readonly mesh: THREE.Mesh;
  readonly bounds: THREE.Box3;
}

export interface AshfoxPlanarWaterController {
  refreshMeshes(
    meshes: Set<THREE.Mesh>,
    seaLevel?: number,
    heightBins?: AshfoxWaterHeightBinsInput | null,
  ): void;
  getWaterGrid(): AshfoxWaterElevationGrid;
  updateUnderwater(
    scene: THREE.Scene,
    camera: THREE.Camera | undefined,
    mats: Set<THREE.ShaderMaterial>,
    uwClarity: number,
  ): number;
  renderReflection(
    renderer: THREE.WebGLRenderer | undefined,
    scene: THREE.Scene,
    camera: THREE.Camera | undefined,
    mats: Set<THREE.ShaderMaterial>,
    meshes: Set<THREE.Mesh>,
  ): void;
  invalidateReflection(): void;
  restoreFog(scene: THREE.Scene): void;
  dispose(scene: THREE.Scene): void;
}

const ASHFOX_BIAS_MAT = new THREE.Matrix4().makeScale(0.5, 0.5, 0.5).setPosition(0.5, 0.5, 0.5);
const REFL_POS_EPS_SQ = 0.02 * 0.02;
const REFL_QUAT_EPS = 1e-4;
const REFL_MAX_SKIP_FRAMES = 2;

function isAshfoxObjectVisible(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (!cur.visible) return false;
  }
  return true;
}

function resolveWaterLodTier(obj: THREE.Object3D): 0 | 1 | 2 | null {
  const raw = (obj.userData as { ashfoxLod?: unknown } | undefined)?.ashfoxLod;
  if (raw === 0 || raw === 1 || raw === 2) return raw;
  if (typeof raw === 'string') {
    const sm = /^(?:LOD)?([0-2])$/i.exec(raw.trim());
    if (sm) return Number(sm[1]) as 0 | 1 | 2;
  }
  const m = /(?:^|_)LOD([0-2])(?:_|$)/i.exec(obj.name || '');
  return m ? (Number(m[1]) as 0 | 1 | 2) : null;
}

function isLod12WaterMesh(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    const tier = resolveWaterLodTier(cur);
    if (tier === 1 || tier === 2) return true;
  }
  return false;
}

function stampMeshTrianglesToGrid(
  grid: AshfoxWaterElevationGrid,
  meshes: readonly THREE.Mesh[],
): number {
  let skirtY = -Infinity;
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (const mesh of meshes) {
    const pos = mesh.geometry?.getAttribute('position');
    if (!pos) continue;
    const mw = mesh.matrixWorld;
    const idx = mesh.geometry.index;
    const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    for (let t = 0; t < triCount; t += 1) {
      v0.fromBufferAttribute(pos, idx ? idx.getX(t * 3) : t * 3).applyMatrix4(mw);
      v1.fromBufferAttribute(pos, idx ? idx.getX(t * 3 + 1) : t * 3 + 1).applyMatrix4(mw);
      v2.fromBufferAttribute(pos, idx ? idx.getX(t * 3 + 2) : t * 3 + 2).applyMatrix4(mw);
      n.crossVectors(e1.subVectors(v1, v0), e2.subVectors(v2, v0));
      const len = n.length();
      if (len < 1e-6 || Math.abs(n.y / len) < 0.75) continue;
      const y = (v0.y + v1.y + v2.y) / 3;
      const spanX = Math.max(v0.x, v1.x, v2.x) - Math.min(v0.x, v1.x, v2.x);
      const spanZ = Math.max(v0.z, v1.z, v2.z) - Math.min(v0.z, v1.z, v2.z);
      if (spanX > WATER_SKIRT_SPAN_M || spanZ > WATER_SKIRT_SPAN_M) skirtY = Math.max(skirtY, y);
      else stampWaterTriCells(grid, v0.x, v0.z, v1.x, v1.z, v2.x, v2.z, y);
    }
  }
  return skirtY;
}

export function buildWaterElevationGrid(
  meshes: Iterable<THREE.Mesh>,
  heightBins?: AshfoxWaterHeightBinsInput | null,
): {
  readonly entries: AshfoxWaterMeshEntry[];
  readonly grid: AshfoxWaterElevationGrid;
} {
  const entries: AshfoxWaterMeshEntry[] = [];
  const lod0Meshes: THREE.Mesh[] = [];
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const mesh of meshes) {
    mesh.updateWorldMatrix(true, false);
    const bounds = new THREE.Box3().setFromObject(mesh);
    entries.push({ mesh, bounds });
    if (isLod12WaterMesh(mesh) || bounds.isEmpty()) continue;
    lod0Meshes.push(mesh);
    if (
      bounds.max.x - bounds.min.x <= WATER_GRID_MAX_DIM * WATER_GRID_CELL_M &&
      bounds.max.z - bounds.min.z <= WATER_GRID_MAX_DIM * WATER_GRID_CELL_M
    ) {
      if (bounds.min.x < minX) minX = bounds.min.x;
      if (bounds.min.z < minZ) minZ = bounds.min.z;
      if (bounds.max.x > maxX) maxX = bounds.max.x;
      if (bounds.max.z > maxZ) maxZ = bounds.max.z;
    }
  }
  const fromBins = heightBins ? buildGridFromHeightBins(heightBins) : null;
  if (fromBins) return { entries, grid: fromBins };
  if (minX === Infinity) {
    minX = -WATER_SKIRT_SPAN_M * 0.5;
    minZ = -WATER_SKIRT_SPAN_M * 0.5;
    maxX = WATER_SKIRT_SPAN_M * 0.5;
    maxZ = WATER_SKIRT_SPAN_M * 0.5;
  }
  const grid = createEmptyElevationGrid(minX, minZ, maxX, maxZ);
  const skirtY = stampMeshTrianglesToGrid(grid, lod0Meshes);
  return { entries, grid: skirtY > -Infinity ? { ...grid, skirtY } : grid };
}

interface ReflLodSetEntry {
  readonly lod0: THREE.Object3D[];
  readonly lod1: THREE.Object3D[];
  readonly lod2: THREE.Object3D[];
}

interface ReflLodCache {
  readonly lods: THREE.LOD[];
  readonly sets: ReflLodSetEntry[];
  readonly hideInRefl: THREE.Object3D[];
  childCount: number;
}

function collectReflLodCache(scene: THREE.Scene): ReflLodCache {
  const lods: THREE.LOD[] = [];
  const sets: ReflLodSetEntry[] = [];
  const hideInRefl: THREE.Object3D[] = [];
  const stack: THREE.Object3D[] = [...scene.children];
  while (stack.length > 0) {
    const obj = stack.pop()!;
    if ((obj as THREE.LOD).isLOD) lods.push(obj as THREE.LOD);
    const role = (obj.userData as { ashfoxRole?: string } | undefined)?.ashfoxRole;
    if (role === 'interior_props' || /_interior_props$/i.test(obj.name || '')) {
      hideInRefl.push(obj);
      continue;
    }
    const buckets: [THREE.Object3D[], THREE.Object3D[], THREE.Object3D[]] = [[], [], []];
    for (const child of obj.children) {
      const tier = resolveWaterLodTier(child);
      if (tier !== null) buckets[tier]!.push(child);
      stack.push(child);
    }
    const [lod0, lod1, lod2] = buckets;
    if (lod1.length > 0 || lod2.length > 0) sets.push({ lod0, lod1, lod2 });
    else if (lod0.length > 0 && !(obj as THREE.LOD).isLOD) hideInRefl.push(...lod0);
  }
  return { lods, sets, hideInRefl, childCount: scene.children.length };
}

function applyReflectionLodBias(cache: ReflLodCache): () => void {
  const savedVis: [THREE.Object3D, boolean][] = [];
  const savedAuto: [THREE.LOD, boolean][] = [];
  for (const lod of cache.lods) {
    savedAuto.push([lod, lod.autoUpdate]);
    lod.autoUpdate = false;
    if (lod.levels.length < 2) continue;
    for (const lv of lod.levels) savedVis.push([lv.object, lv.object.visible]);
    const keepIdx = lod.levels.length > 2 && lod.levels[2]!.object.visible ? 2 : 1;
    lod.levels.forEach((lv, i) => {
      lv.object.visible = i === keepIdx;
    });
  }
  for (const set of cache.sets) {
    for (const o of [...set.lod0, ...set.lod1, ...set.lod2]) savedVis.push([o, o.visible]);
    const keep2 = set.lod2.length > 0 && set.lod2.some((o) => o.visible);
    const targetTier = keep2 ? 2 : set.lod1.length > 0 ? 1 : 2;
    for (const o of set.lod0) o.visible = false;
    for (const o of set.lod1) o.visible = targetTier === 1;
    for (const o of set.lod2) o.visible = targetTier === 2;
  }
  for (const o of cache.hideInRefl) {
    savedVis.push([o, o.visible]);
    o.visible = false;
  }
  return () => {
    for (const [o, v] of savedVis) o.visible = v;
    for (const [lod, auto] of savedAuto) lod.autoUpdate = auto;
  };
}

const REFL_SCRATCH_QUAT = new THREE.Quaternion();
const REFL_CLIP_PLANE = new THREE.Plane();
const REFL_CLIP_NORM = new THREE.Vector3(0, 1, 0);
const REFL_CLIP_PT = new THREE.Vector3();

function setupMirroredCamera(
  reflCam: THREE.PerspectiveCamera,
  camera: THREE.Camera,
  camPos: THREE.Vector3,
  camFwd: THREE.Vector3,
  camUp: THREE.Vector3,
  waterY: number,
  tuning: WaterTuningSpec,
  reflMatrix: THREE.Matrix4,
): void {
  const pCam = camera as THREE.PerspectiveCamera;
  if (pCam.isPerspectiveCamera) {
    reflCam.fov = pCam.fov;
    reflCam.aspect = pCam.aspect;
    reflCam.near = pCam.near;
    reflCam.far = Math.min(pCam.far, tuning.reflMaxFarM);
    reflCam.zoom = pCam.zoom;
    reflCam.updateProjectionMatrix();
  } else {
    reflCam.projectionMatrix.copy(camera.projectionMatrix);
  }
  reflCam.layers.mask = camera.layers.mask & ~(1 << ASHFOX_REFL_DETAIL_LAYER);
  camUp.copy(camera.up).applyQuaternion(camera.getWorldQuaternion(REFL_SCRATCH_QUAT));
  const pose = computeReflectedCameraPose(
    [camPos.x, camPos.y, camPos.z],
    [camFwd.x, camFwd.y, camFwd.z],
    [camUp.x, camUp.y, camUp.z],
    waterY,
  );
  reflCam.position.set(pose.position[0], pose.position[1], pose.position[2]);
  reflCam.up.set(pose.up[0], pose.up[1], pose.up[2]);
  reflCam.lookAt(pose.target[0], pose.target[1], pose.target[2]);
  reflCam.updateMatrixWorld(true);
  REFL_CLIP_PT.set(0, waterY - tuning.planarClipBiasM, 0);
  REFL_CLIP_PLANE.setFromNormalAndCoplanarPoint(REFL_CLIP_NORM, REFL_CLIP_PT);
  REFL_CLIP_PLANE.applyMatrix4(reflCam.matrixWorldInverse);
  applyObliqueClipToProjArray(reflCam.projectionMatrix.elements, [
    REFL_CLIP_PLANE.normal.x,
    REFL_CLIP_PLANE.normal.y,
    REFL_CLIP_PLANE.normal.z,
    REFL_CLIP_PLANE.constant,
  ]);
  reflMatrix
    .copy(ASHFOX_BIAS_MAT)
    .multiply(reflCam.projectionMatrix)
    .multiply(reflCam.matrixWorldInverse);
}

export function createAshfoxPlanarWaterController(
  waterTuning: WaterTuningSpec = WORLD_WATER_TUNING,
): AshfoxPlanarWaterController {
  let entries: AshfoxWaterMeshEntry[] = [];
  let grid = createEmptyElevationGrid(-1, -1, 1, 1);
  let seaFallback = 0;
  let reflRT: THREE.WebGLRenderTarget | null = null;
  let rtW = 0;
  let rtH = 0;
  let lastWaterY: number | undefined;
  let hasCachedRefl = false;
  let shadowInvalidated = false;
  let lastRenderedWaterY = NaN;
  let reflSkipFrames = 0;
  let lodCache: ReflLodCache | null = null;
  let lodCacheScene: THREE.Scene | null = null;
  const lastReflPos = new THREE.Vector3();
  const lastReflQuat = new THREE.Quaternion();
  const camQuat = new THREE.Quaternion();
  const reflCam = new THREE.PerspectiveCamera();
  const reflMatrix = new THREE.Matrix4();
  const projScreenMatrix = new THREE.Matrix4();
  const frustum = new THREE.Frustum();
  const size = new THREE.Vector2();
  const camPos = new THREE.Vector3();
  const camFwd = new THREE.Vector3();
  const camUp = new THREE.Vector3();
  const uwColor = new THREE.Color(
    waterTuning.underwaterTint[0],
    waterTuning.underwaterTint[1],
    waterTuning.underwaterTint[2],
  );
  let savedFog: THREE.Scene['fog'] | undefined;
  const uwFog = new THREE.FogExp2(uwColor.clone(), 0);
  const waterSample = { waterY: 0, submerged: false, uwY: 0, hasBelow: false };
  const underwaterSample = { waterY: 0, submerged: false, uwY: 0, hasBelow: false };
  const underwaterCameraWorld = new THREE.Matrix4();
  let underwaterSampleValid = false;
  let underwaterBlend = 0;

  const ensureRT = (renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget => {
    renderer.getSize(size);
    const pr = renderer.getPixelRatio();
    const wFull = Math.max(1, size.x * pr);
    const hFull = Math.max(1, size.y * pr);
    const scale = Math.min(0.5, waterTuning.reflMaxResolutionPx / Math.max(wFull, hFull));
    const w = Math.max(2, Math.floor(wFull * scale));
    const h = Math.max(2, Math.floor(hFull * scale));
    if (reflRT && rtW === w && rtH === h) return reflRT;
    reflRT?.dispose();
    hasCachedRefl = false;
    rtW = w;
    rtH = h;
    reflRT = new THREE.WebGLRenderTarget(w, h, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: threeAdapter().renderer.halfFloatType,
      depthBuffer: true,
      generateMipmaps: false,
    });
    return reflRT;
  };

  const restoreFog = (scene: THREE.Scene): void => {
    if (savedFog !== undefined) {
      scene.fog = savedFog;
      savedFog = undefined;
    }
  };

  const updateUnderwater: AshfoxPlanarWaterController['updateUnderwater'] = (
    scene,
    camera,
    mats,
    uwClarity,
  ) => {
    if (!camera) return 0;
    camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    refreshWorldTransform(camera);
    if (!underwaterSampleValid || !underwaterCameraWorld.equals(camera.matrixWorld)) {
      camPos.setFromMatrixPosition(camera.matrixWorld);
      camFwd.setFromMatrixColumn(camera.matrixWorld, 2).normalize().negate();
      resolveCameraWaterSample(grid, camPos, camFwd, seaFallback, undefined, underwaterSample);
      underwaterBlend = computeUnderwaterBlend(
        camPos.y,
        underwaterSample.uwY,
        underwaterSample.submerged,
      );
      underwaterCameraWorld.copy(camera.matrixWorld);
      underwaterSampleValid = true;
    }
    const uw = underwaterBlend;
    if (mats.size > 0) {
      for (const m of mats) {
        m.uniforms.uIsUnderwater!.value = uw;
        m.uniforms.uWaterY!.value = underwaterSample.waterY;
      }
    }
    if (uw > 0.01) {
      if (savedFog === undefined) savedFog = scene.fog;
      const baseCol = savedFog && 'color' in savedFog ? savedFog.color : uwColor;
      const baseDen = savedFog && savedFog instanceof THREE.FogExp2 ? savedFog.density : 0.0012;
      const targetDen = 0.075 - Math.max(0, Math.min(1, uwClarity)) * 0.045;
      uwFog.color.copy(baseCol).lerp(uwColor, uw);
      uwFog.density = baseDen + (targetDen - baseDen) * uw;
      scene.fog = uwFog;
    } else {
      restoreFog(scene);
    }
    return uw;
  };

  const hasVisibleFrustumWater = (camera: THREE.Camera): boolean => {
    camera.updateMatrixWorld();
    projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(projScreenMatrix);
    for (const entry of entries) {
      if (isAshfoxObjectVisible(entry.mesh) && frustum.intersectsBox(entry.bounds)) return true;
    }
    return false;
  };

  const renderReflection: AshfoxPlanarWaterController['renderReflection'] = (
    renderer,
    scene,
    camera,
    mats,
    meshes,
  ) => {
    if (camera) camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    if (!renderer || !camera || meshes.size === 0 || !hasVisibleFrustumWater(camera)) {
      hasCachedRefl = false;
      for (const m of mats) m.uniforms.uHasPlanarRefl!.value = 0;
      return;
    }
    camera.getWorldPosition(camPos);
    camera.getWorldDirection(camFwd);
    const sample = resolveCameraWaterSample(
      grid,
      camPos,
      camFwd,
      seaFallback,
      lastWaterY,
      waterSample,
    );
    if (!sample.hasBelow || sample.submerged || camPos.y < sample.waterY + 0.02) {
      hasCachedRefl = false;
      for (const m of mats) m.uniforms.uHasPlanarRefl!.value = 0;
      return;
    }
    lastWaterY = sample.waterY;
    const firstPass = reflRT === null;
    const rt = ensureRT(renderer);
    camera.getWorldQuaternion(camQuat);
    const canReuse =
      hasCachedRefl &&
      camPos.distanceToSquared(lastReflPos) < REFL_POS_EPS_SQ &&
      quatMaxDelta(camQuat, lastReflQuat) < REFL_QUAT_EPS &&
      Math.abs(sample.waterY - lastRenderedWaterY) < 1e-5 &&
      reflSkipFrames < REFL_MAX_SKIP_FRAMES;
    if (canReuse) {
      reflSkipFrames += 1;
      for (const m of mats) {
        m.uniforms.uPlanarReflMap!.value = rt.texture;
        m.uniforms.uHasPlanarRefl!.value = 1;
        m.uniforms.uWaterY!.value = sample.waterY;
      }
      return;
    }
    setupMirroredCamera(
      reflCam,
      camera,
      camPos,
      camFwd,
      camUp,
      sample.waterY,
      waterTuning,
      reflMatrix,
    );
    if (!lodCache || lodCacheScene !== scene || lodCache.childCount !== scene.children.length) {
      lodCache = collectReflLodCache(scene);
      lodCacheScene = scene;
    }
    const restoreLodBias = applyReflectionLodBias(lodCache);
    const vis = new Map<THREE.Mesh, boolean>();
    for (const m of meshes) {
      vis.set(m, m.visible);
      m.visible = false;
    }
    const sky = scene.getObjectByName('ashfoxWorldSky');
    const skyPos = sky ? sky.position.clone() : null;
    if (sky) sky.position.copy(reflCam.position);
    const prevRT = renderer.getRenderTarget();
    const prevXr = renderer.xr.enabled;
    const prevSh = renderer.shadowMap.autoUpdate;
    renderer.xr.enabled = false;
    if (!firstPass && !shadowInvalidated) renderer.shadowMap.autoUpdate = false;
    try {
      ASHFOX_POM_ENABLE_UNIFORM.value = 0;
      renderer.setRenderTarget(rt);
      renderer.clear();
      renderer.render(scene, reflCam);
    } finally {
      shadowInvalidated = false;
      ASHFOX_POM_ENABLE_UNIFORM.value = 1;
      renderer.setRenderTarget(prevRT);
      renderer.xr.enabled = prevXr;
      renderer.shadowMap.autoUpdate = prevSh;
      for (const [m, v] of vis) m.visible = v;
      restoreLodBias();
      if (sky && skyPos) sky.position.copy(skyPos);
    }
    hasCachedRefl = true;
    lastReflPos.copy(camPos);
    lastReflQuat.copy(camQuat);
    lastRenderedWaterY = sample.waterY;
    reflSkipFrames = 0;
    for (const m of mats) {
      m.uniforms.uPlanarReflMap!.value = rt.texture;
      m.uniforms.uHasPlanarRefl!.value = 1;
      (m.uniforms.uReflMatrix!.value as THREE.Matrix4).copy(reflMatrix);
      m.uniforms.uWaterY!.value = sample.waterY;
    }
  };

  return {
    refreshMeshes(meshes, seaLevel = 0, heightBins) {
      seaFallback = seaLevel;
      const next = buildWaterElevationGrid(meshes, heightBins);
      entries = next.entries;
      grid = next.grid;
      underwaterSampleValid = false;
      lastWaterY = undefined;
      hasCachedRefl = false;
      reflSkipFrames = 0;
      lodCache = null;
      lodCacheScene = null;
    },
    getWaterGrid: () => grid,
    updateUnderwater,
    renderReflection,
    invalidateReflection() {
      lastWaterY = undefined;
      hasCachedRefl = false;
      shadowInvalidated = true;
      reflSkipFrames = 0;
    },
    restoreFog,
    dispose(scene) {
      restoreFog(scene);
      reflRT?.dispose();
      reflRT = null;
      entries = [];
      grid = createEmptyElevationGrid(-1, -1, 1, 1);
      hasCachedRefl = false;
      lodCache = null;
      lodCacheScene = null;
    },
  };
}
