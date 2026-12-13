import * as THREE from 'three';
import { refreshWorldTransform } from './worldFrame';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import {
  WATER_GRID_CELL_M,
  WATER_GRID_MAX_DIM,
  WATER_SKIRT_SPAN_M,
  buildGridFromHeightBins,
  computeUnderwaterBlend,
  createEmptyElevationGrid,
  resolveCameraWaterSample,
  stampWaterTriCells,
  type AshfoxWaterElevationGrid,
  type AshfoxWaterHeightBinsInput,
} from './worldWaterMath';

export type { AshfoxWaterHeightBins, AshfoxWaterHeightBinsInput } from './worldWaterMath';
export { resolveCameraWaterSample } from './worldWaterMath';

export interface AshfoxUnderwaterController {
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
  dispose(scene: THREE.Scene): void;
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
  readonly grid: AshfoxWaterElevationGrid;
} {
  const lod0Meshes: THREE.Mesh[] = [];
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const mesh of meshes) {
    mesh.updateWorldMatrix(true, false);
    const bounds = new THREE.Box3().setFromObject(mesh);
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
  if (fromBins) return { grid: fromBins };
  if (minX === Infinity) {
    minX = -WATER_SKIRT_SPAN_M * 0.5;
    minZ = -WATER_SKIRT_SPAN_M * 0.5;
    maxX = WATER_SKIRT_SPAN_M * 0.5;
    maxZ = WATER_SKIRT_SPAN_M * 0.5;
  }
  const grid = createEmptyElevationGrid(minX, minZ, maxX, maxZ);
  const skirtY = stampMeshTrianglesToGrid(grid, lod0Meshes);
  return { grid: skirtY > -Infinity ? { ...grid, skirtY } : grid };
}
export function createAshfoxUnderwaterController(
  waterTuning: WaterTuningSpec = WORLD_WATER_TUNING,
): AshfoxUnderwaterController {
  let grid = createEmptyElevationGrid(-1, -1, 1, 1);
  let seaFallback = 0;
  const camPos = new THREE.Vector3();
  const camFwd = new THREE.Vector3();
  const uwColor = new THREE.Color(
    waterTuning.underwaterTint[0],
    waterTuning.underwaterTint[1],
    waterTuning.underwaterTint[2],
  );
  let savedFog: THREE.Scene['fog'] | undefined;
  const uwFog = new THREE.FogExp2(uwColor.clone(), 0);
  const underwaterSample = { waterY: 0, submerged: false, uwY: 0, hasBelow: false };
  const underwaterCameraWorld = new THREE.Matrix4();
  let underwaterSampleValid = false;
  let underwaterBlend = 0;

  const restoreFog = (scene: THREE.Scene): void => {
    if (savedFog !== undefined) {
      scene.fog = savedFog;
      savedFog = undefined;
    }
  };

  const updateUnderwater: AshfoxUnderwaterController['updateUnderwater'] = (
    scene,
    camera,
    mats,
    uwClarity,
  ) => {
    if (!camera) return 0;
    refreshWorldTransform(camera);
    if (!underwaterSampleValid || !underwaterCameraWorld.equals(camera.matrixWorld)) {
      camPos.setFromMatrixPosition(camera.matrixWorld);
      camFwd.setFromMatrixColumn(camera.matrixWorld, 2).normalize().negate();
      resolveCameraWaterSample(grid, camPos, camFwd, seaFallback, underwaterSample);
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

  return {
    refreshMeshes(meshes, seaLevel = 0, heightBins) {
      seaFallback = seaLevel;
      grid = buildWaterElevationGrid(meshes, heightBins).grid;
      underwaterSampleValid = false;
    },
    getWaterGrid: () => grid,
    updateUnderwater,
    dispose: restoreFog,
  };
}
