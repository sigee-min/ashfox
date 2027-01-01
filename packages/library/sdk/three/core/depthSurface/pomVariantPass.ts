/**
 * Instance-owned POM variant selection and state restoration.
 */
import * as THREE from 'three';
import {
  evalEffectivePomReliefM,
  selectPomDepthVariant,
  shouldUseDepthWritePom,
} from '../../../spec/depthSurface';
import { setSharedPomProjScale } from '../atlasPom';
import { resolveCameraWorldPosition } from '../worldFrame';
import {
  POM_DEFAULT_FADE,
  getOrCreatePomDepthPair,
  syncVariantDynamicProps,
  type PomDepthPair,
} from './pomMaterials';
import { getOrBuildPomTiles, nearestMeshDistanceM, updateMeshPomTiles } from './pomTiles';

export const createPomPassState = () => ({
  pomRestores: [] as Array<{ mesh: THREE.Mesh; mat: THREE.Material }>,
  groupRestores: [] as THREE.BufferGeometry[],
  scratchBox: new THREE.Box3(),
  scratchPoint: new THREE.Vector3(),
  scratchCameraWorld: new THREE.Vector3(),
  scratchRes: new THREE.Vector2(),
  scratchTileBox: new THREE.Box3(),
});

export type PomPassState = ReturnType<typeof createPomPassState>;

/** Takes the range `material` of a pair was compiled with. Until then a pair keeps the default. */
function learnFade(
  renderer: THREE.WebGLRenderer,
  pair: PomDepthPair,
  material: THREE.Material,
): void {
  if (pair.fade !== POM_DEFAULT_FADE) return;
  const { uniforms } = renderer.properties.get(material) as {
    uniforms?: Record<string, THREE.IUniform<number>>;
  };
  const start = uniforms?.uAshfoxPomFadeStart;
  const end = uniforms?.uAshfoxPomFadeEnd;
  if (start && end) pair.fade = { start: start.value, end: end.value };
}

function assignMeshVariant(
  state: PomPassState,
  renderer: THREE.WebGLRenderer,
  obj: THREE.Mesh,
  pair: PomDepthPair,
  cameraWorldPos: THREE.Vector3,
  heightPx: number,
  proj11: number,
  isOrtho: boolean,
): void {
  learnFade(renderer, pair, pair.midMat);
  const { start: fadeStart, end: fadeEnd } = pair.fade;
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
  const tiles = getOrBuildPomTiles(obj, state.scratchBox);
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
  learnFade(renderer, pair, pair.nearMat);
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
): void {
  const cameraWorldPos = resolveCameraWorldPosition(camera, state.scratchCameraWorld);
  renderer.getDrawingBufferSize(state.scratchRes);
  const heightPx = state.scratchRes.y;
  const proj11 = Math.abs(camera.projectionMatrix.elements[5] ?? 0);
  const isOrtho = camera instanceof THREE.OrthographicCamera;
  setSharedPomProjScale(0.5 * heightPx * proj11);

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
    assignMeshVariant(state, renderer, obj, pair, cameraWorldPos, heightPx, proj11, isOrtho);
  });
}

export function restorePomState(state: PomPassState): void {
  for (let i = 0; i < state.pomRestores.length; i += 1) {
    state.pomRestores[i]!.mesh.material = state.pomRestores[i]!.mat;
  }
  state.pomRestores.length = 0;
  for (let i = 0; i < state.groupRestores.length; i += 1) state.groupRestores[i]!.clearGroups();
  state.groupRestores.length = 0;
}
