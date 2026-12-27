/**
 * Instance-owned POM variant selection, decoupled depth-only pre-pass, and state restoration.
 */
import * as THREE from 'three';
import { verifyWorldPrograms } from '../regionalPrograms';
import {
  evalEffectivePomReliefM,
  selectPomDepthVariant,
  shouldUseDepthWritePom,
} from '../../../spec/depthSurface';
import { setSharedPomProjScale } from '../atlasPom';
import { resolveCameraWorldPosition } from '../worldFrame';
import {
  buildDepthOnlyPomMaterial,
  getOrCreatePomDepthPair,
  readFadeUniformRange,
  syncVariantDynamicProps,
  type PomDepthPair,
} from './pomMaterials';
import {
  getOrBuildPomTiles,
  nearestMeshDistanceM,
  updateMeshPomTiles,
  type PomTilePartition,
} from './pomTiles';

interface NearSplitDraw {
  readonly mesh: THREE.Mesh;
  readonly pair: PomDepthPair;
  readonly partition: PomTilePartition;
}

export const createPomPassState = () => ({
  pomRestores: [] as Array<{ mesh: THREE.Mesh; mat: THREE.Material }>,
  groupRestores: [] as THREE.BufferGeometry[],
  drawRangeRestores: [] as Array<{ geo: THREE.BufferGeometry; start: number; count: number }>,
  hiddenMeshesTmp: [] as THREE.Object3D[],
  nearDrawsTmp: [] as NearSplitDraw[],
  nearSetTmp: new Set<THREE.Object3D>(),
  nearAncestorsTmp: new Set<THREE.Object3D>(),
  depthOnlyScene: new THREE.Scene(),
  depthProxyPool: [] as THREE.Mesh[],
  idleProxyGeo: new THREE.BufferGeometry(),
  idleProxyMat: new THREE.Material(),
  scratchBox: new THREE.Box3(),
  scratchPoint: new THREE.Vector3(),
  scratchCameraWorld: new THREE.Vector3(),
  scratchRes: new THREE.Vector2(),
  scratchTileBox: new THREE.Box3(),
  isPrewarmingPomVariants: false,
});

export type PomPassState = ReturnType<typeof createPomPassState>;

const pomCompiledByRenderer = new WeakMap<THREE.WebGLRenderer, WeakSet<THREE.Material>>();

function markCompiledSet(renderer: THREE.WebGLRenderer): WeakSet<THREE.Material> {
  let set = pomCompiledByRenderer.get(renderer);
  if (!set) pomCompiledByRenderer.set(renderer, (set = new WeakSet()));
  return set;
}

function addProbeMesh(group: THREE.Group, mesh: THREE.Mesh, mat: THREE.Material): void {
  const probe =
    mesh instanceof THREE.InstancedMesh
      ? new THREE.InstancedMesh(mesh.geometry, mat, mesh.count)
      : new THREE.Mesh(mesh.geometry, mat);
  probe.frustumCulled = false;
  probe.castShadow = mesh.castShadow;
  probe.receiveShadow = mesh.receiveShadow;
  probe.layers.mask = mesh.layers.mask;
  group.add(probe);
}

interface ProbeBatch {
  group: THREE.Group | null;
  readonly mats: THREE.Material[];
}

const pushProbe = (batch: ProbeBatch, mesh: THREE.Mesh, mat: THREE.Material): void => {
  batch.group ??= new THREE.Group();
  addProbeMesh(batch.group, mesh, mat);
  batch.mats.push(mat);
};

const ensureDepthOnlyMat = (pair: PomDepthPair, mesh: THREE.Mesh, batch: ProbeBatch): void => {
  if (pair.depthOnlyTried) return;
  pair.depthOnlyTried = true;
  pair.depthOnlyMat = buildDepthOnlyPomMaterial(pair);
  if (pair.depthOnlyMat) pushProbe(batch, mesh, pair.depthOnlyMat);
};

const compileBatch = (
  state: PomPassState,
  renderer: THREE.WebGLRenderer,
  batch: ProbeBatch,
  camera: THREE.Camera,
  scene: THREE.Scene,
  compiled: WeakSet<THREE.Material>,
): void => {
  if (!batch.group) return;
  state.isPrewarmingPomVariants = true;
  try {
    verifyWorldPrograms(renderer, renderer.compile(batch.group, camera, scene));
    for (let i = 0; i < batch.mats.length; i += 1) compiled.add(batch.mats[i]!);
  } finally {
    state.isPrewarmingPomVariants = false;
  }
};

const prepareNearDepthMaterial = (
  state: PomPassState,
  renderer: THREE.WebGLRenderer,
  obj: THREE.Mesh,
  pair: PomDepthPair,
  camera: THREE.Camera,
  scene: THREE.Scene,
  compiled: WeakSet<THREE.Material>,
  depthBatch: ProbeBatch,
): void => {
  if (pair.depthOnlyMat || pair.depthOnlyTried) return;
  if (!pair.captured.uAshfoxTerrainOrmhArr && !compiled.has(pair.midMat)) {
    const batch: ProbeBatch = { group: null, mats: [] };
    pushProbe(batch, obj, pair.midMat);
    compileBatch(state, renderer, batch, camera, scene, compiled);
  }
  ensureDepthOnlyMat(pair, obj, depthBatch);
};

function assignMeshVariant(
  state: PomPassState,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  obj: THREE.Mesh,
  pair: PomDepthPair,
  cameraWorldPos: THREE.Vector3,
  heightPx: number,
  proj11: number,
  isOrtho: boolean,
  revDepth: number,
  useDecoupledNear: boolean,
  compiled: WeakSet<THREE.Material>,
  depthBatch: ProbeBatch,
): void {
  const { start: fadeStart, end: fadeEnd } = readFadeUniformRange(pair);
  const dist = nearestMeshDistanceM(obj, cameraWorldPos, state.scratchBox, state.scratchPoint);
  const chunkVariant = selectPomDepthVariant(
    dist,
    pair.maxReliefDepthM,
    heightPx,
    proj11,
    fadeStart,
    fadeEnd,
    isOrtho,
  );
  if (chunkVariant === 'far') {
    state.pomRestores.push({ mesh: obj, mat: pair.nearMat });
    obj.material = pair.farMat;
    return;
  }
  const tiles = getOrBuildPomTiles(obj, pair, state.scratchBox);
  if (!tiles) {
    const keepNear =
      chunkVariant === 'near' &&
      shouldUseDepthWritePom(
        dist,
        evalEffectivePomReliefM(pair.maxReliefDepthM, dist, fadeStart, fadeEnd, isOrtho),
        heightPx,
        proj11,
        fadeEnd,
        isOrtho,
      );
    if (!keepNear) {
      state.pomRestores.push({ mesh: obj, mat: pair.nearMat });
      obj.material = pair.midMat;
    }
    return;
  }
  updateMeshPomTiles(
    obj,
    tiles,
    pair,
    cameraWorldPos,
    heightPx,
    proj11,
    isOrtho,
    state.scratchTileBox,
    state.scratchPoint,
  );
  if (tiles.nearCount === 0) {
    state.pomRestores.push({ mesh: obj, mat: pair.nearMat });
    if (tiles.midCount > 0 && tiles.farCount > 0) {
      obj.geometry.clearGroups();
      obj.geometry.addGroup(0, tiles.midCount, 0);
      obj.geometry.addGroup(tiles.midCount, tiles.farCount, 1);
      state.groupRestores.push(obj.geometry);
      obj.material = pair.midFarTuple;
    } else {
      obj.material = tiles.midCount > 0 ? pair.midMat : pair.farMat;
    }
    return;
  }
  if (useDecoupledNear) {
    prepareNearDepthMaterial(state, renderer, obj, pair, camera, scene, compiled, depthBatch);
  }
  if (pair.depthOnlyMat) {
    if (!compiled.has(pair.depthOnlyMat)) pushProbe(depthBatch, obj, pair.depthOnlyMat);
    pair.depthOnlyMat.uniforms.uIsOrtho!.value = isOrtho ? 1 : 0;
    pair.depthOnlyMat.uniforms.uRevDepth!.value = revDepth;
    state.nearDrawsTmp.push({ mesh: obj, pair, partition: tiles });
    return;
  }
  obj.geometry.clearGroups();
  obj.geometry.addGroup(0, tiles.nearCount, 0);
  if (tiles.midCount + tiles.farCount > 0)
    obj.geometry.addGroup(tiles.nearCount, tiles.midCount + tiles.farCount, 1);
  state.groupRestores.push(obj.geometry);
  state.pomRestores.push({ mesh: obj, mat: pair.nearMat });
  obj.material = pair.nearFarTuple;
}

export function selectScenePomDepthVariants(
  state: PomPassState,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  useDecoupledNear = true,
): boolean {
  if (state.isPrewarmingPomVariants) return false;
  state.nearDrawsTmp.length = 0;
  const cameraWorldPos = resolveCameraWorldPosition(camera, state.scratchCameraWorld);
  renderer.getDrawingBufferSize(state.scratchRes);
  const heightPx = state.scratchRes.y;
  const proj11 = Math.abs(camera.projectionMatrix.elements[5] ?? 0);
  const isOrtho = camera instanceof THREE.OrthographicCamera;
  const revDepth = renderer.capabilities.reversedDepthBuffer ? 1 : 0;
  setSharedPomProjScale(0.5 * heightPx * proj11);

  const compiled = markCompiledSet(renderer);
  const depthBatch: ProbeBatch = { group: null, mats: [] };

  scene.traverseVisible((obj) => {
    if (
      !(obj instanceof THREE.Mesh) ||
      !obj.layers.test(camera.layers) ||
      Array.isArray(obj.material)
    )
      return;
    const pair = getOrCreatePomDepthPair(obj.material);
    if (!pair) return;
    syncVariantDynamicProps(pair);
    assignMeshVariant(
      state,
      renderer,
      scene,
      camera,
      obj,
      pair,
      cameraWorldPos,
      heightPx,
      proj11,
      isOrtho,
      revDepth,
      useDecoupledNear,
      compiled,
      depthBatch,
    );
  });

  if (!useDecoupledNear || state.nearDrawsTmp.length === 0) return false;
  compileBatch(state, renderer, depthBatch, camera, state.depthOnlyScene, compiled);
  return state.nearDrawsTmp.length > 0;
}

export function releaseDepthProxies(state: PomPassState, disposeIdle: boolean): void {
  state.depthOnlyScene.clear();
  for (let i = 0; i < state.depthProxyPool.length; i += 1) {
    const proxy = state.depthProxyPool[i]!;
    proxy.geometry = state.idleProxyGeo;
    proxy.material = state.idleProxyMat;
    proxy.layers.mask = 1;
  }
  if (disposeIdle) {
    state.depthProxyPool.length = 0;
    state.idleProxyGeo.dispose();
    state.idleProxyMat.dispose();
  }
}

export function restorePomState(state: PomPassState): void {
  for (let i = 0; i < state.hiddenMeshesTmp.length; i += 1)
    state.hiddenMeshesTmp[i]!.visible = true;
  state.hiddenMeshesTmp.length = 0;
  for (let i = 0; i < state.pomRestores.length; i += 1) {
    state.pomRestores[i]!.mesh.material = state.pomRestores[i]!.mat;
  }
  state.pomRestores.length = 0;
  for (let i = 0; i < state.groupRestores.length; i += 1) state.groupRestores[i]!.clearGroups();
  state.groupRestores.length = 0;
  for (let i = 0; i < state.drawRangeRestores.length; i += 1) {
    const dr = state.drawRangeRestores[i]!;
    dr.geo.setDrawRange(dr.start, dr.count);
  }
  state.drawRangeRestores.length = 0;
  state.nearDrawsTmp.length = 0;
  state.nearSetTmp.clear();
  state.nearAncestorsTmp.clear();
  releaseDepthProxies(state, false);
}

const isDrawableNonLight = (obj: THREE.Object3D): boolean =>
  obj instanceof THREE.Mesh ||
  obj instanceof THREE.Line ||
  obj instanceof THREE.Points ||
  obj instanceof THREE.Sprite;

function prepareRemainingNearMesh(state: PomPassState, d: NearSplitDraw): void {
  const { nearCount, midCount, farCount } = d.partition;
  if (midCount + farCount === 0) {
    state.hiddenMeshesTmp.push(d.mesh);
    d.mesh.visible = false;
    return;
  }
  const geo = d.mesh.geometry;
  geo.clearGroups();
  if (midCount > 0 && farCount > 0) {
    geo.setDrawRange(0, Infinity);
    geo.addGroup(nearCount, midCount, 0);
    geo.addGroup(nearCount + midCount, farCount, 1);
    d.mesh.material = d.pair.midFarTuple;
  } else {
    geo.setDrawRange(
      midCount > 0 ? nearCount : nearCount + midCount,
      midCount > 0 ? midCount : farCount,
    );
    d.mesh.material = midCount > 0 ? d.pair.midMat : d.pair.farMat;
  }
}

export function renderDecoupledNearScene(
  state: PomPassState,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  shadowAutoUpdate: boolean,
  shadowNeedsUpdate: boolean,
): void {
  state.nearSetTmp.clear();
  state.nearAncestorsTmp.clear();
  for (let i = 0; i < state.nearDrawsTmp.length; i += 1) {
    const m = state.nearDrawsTmp[i]!.mesh;
    state.nearSetTmp.add(m);
    for (let cur = m.parent; cur; cur = cur.parent) state.nearAncestorsTmp.add(cur);
  }
  // Pass 1: shade near tiles with midMat (no gl_FragDepth -> early-Z/HSR active).
  scene.traverseVisible((obj) => {
    if (isDrawableNonLight(obj) && !state.nearSetTmp.has(obj) && !state.nearAncestorsTmp.has(obj)) {
      state.hiddenMeshesTmp.push(obj);
      obj.visible = false;
    }
  });
  for (let i = 0; i < state.nearDrawsTmp.length; i += 1) {
    const d = state.nearDrawsTmp[i]!;
    const geo = d.mesh.geometry;
    state.drawRangeRestores.push({ geo, start: geo.drawRange.start, count: geo.drawRange.count });
    geo.clearGroups();
    geo.setDrawRange(0, d.partition.nearCount);
    state.groupRestores.push(geo);
    state.pomRestores.push({ mesh: d.mesh, mat: d.pair.nearMat });
    d.mesh.material = d.pair.midMat;
  }
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = false;
  renderer.clear(true, true, false);
  renderer.render(scene, camera);

  // Pass 2: clear depth only and write exact displaced POM depth via depthOnlyMat.
  scene.background = null;
  renderer.autoClear = false;
  state.depthOnlyScene.clear();
  for (let i = 0; i < state.nearDrawsTmp.length; i += 1) {
    const d = state.nearDrawsTmp[i]!;
    let proxy = state.depthProxyPool[i];
    if (!proxy) {
      proxy = new THREE.Mesh(d.mesh.geometry, d.pair.depthOnlyMat!);
      proxy.matrixAutoUpdate = proxy.frustumCulled = false;
      state.depthProxyPool.push(proxy);
    } else {
      proxy.geometry = d.mesh.geometry;
      proxy.material = d.pair.depthOnlyMat!;
    }
    proxy.layers.mask = d.mesh.layers.mask;
    proxy.matrixWorld.copy(d.mesh.matrixWorld);
    proxy.matrix.copy(d.mesh.matrixWorld);
    state.depthOnlyScene.add(proxy);
  }
  renderer.clear(false, true, false);
  renderer.render(state.depthOnlyScene, camera);

  // Pass 3: render remaining opaque scene against displaced depth.
  for (let i = 0; i < state.hiddenMeshesTmp.length; i += 1)
    state.hiddenMeshesTmp[i]!.visible = true;
  state.hiddenMeshesTmp.length = 0;
  for (let i = 0; i < state.nearDrawsTmp.length; i += 1) {
    prepareRemainingNearMesh(state, state.nearDrawsTmp[i]!);
  }
  renderer.shadowMap.autoUpdate = shadowAutoUpdate;
  renderer.shadowMap.needsUpdate = shadowNeedsUpdate;
  renderer.render(scene, camera);
}
