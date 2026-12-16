import * as THREE from 'three';
import { refreshWorldTransform } from './worldFrame';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import {
  WATER_GRID_CELL_M,
  WATER_GRID_MAX_DIM,
  WATER_SKIRT_SPAN_M,
  computeUnderwaterBlend,
  createEmptyElevationGrid,
  resolveCameraWaterSample,
  stampWaterTriCells,
  type AshfoxWaterElevationGrid,
} from './worldWaterMath';

export { resolveCameraWaterSample } from './worldWaterMath';

export interface WaterGridBounds {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}

export interface AshfoxUnderwaterController {
  refreshMeshes(meshes: Set<THREE.Mesh>, seaLevel?: number): boolean;
  getWaterGrid(): AshfoxWaterElevationGrid;
  updateUnderwater(
    scene: THREE.Scene,
    camera: THREE.Camera | undefined,
    mats: Set<THREE.ShaderMaterial>,
    uwClarity: number,
  ): number;
  dispose(scene: THREE.Scene): void;
}

interface MeshStamp {
  readonly geometry: THREE.BufferGeometry;
  readonly matrix: THREE.Matrix4;
  readonly cells: Int32Array;
  readonly ys: Float32Array;
  readonly skirtY: number;
}

const BOX = new THREE.Box3();
const V0 = new THREE.Vector3();
const V1 = new THREE.Vector3();
const V2 = new THREE.Vector3();
const E1 = new THREE.Vector3();
const E2 = new THREE.Vector3();
const NORM = new THREE.Vector3();

function isLod12WaterMesh(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    const raw = (cur.userData as { ashfoxLod?: unknown } | undefined)?.ashfoxLod;
    if (raw === 1 || raw === 2) return true;
    const tag = typeof raw === 'string' ? raw.trim() : cur.name || '';
    const m = /(?:^|_)LOD([0-2])(?:_|$)/i.exec(tag);
    if (m && (m[1] === '1' || m[1] === '2')) return true;
  }
  return false;
}

function rasterizeMeshTriangles(
  grid: AshfoxWaterElevationGrid,
  mesh: THREE.Mesh,
  touched?: number[],
): number {
  const pos = mesh.geometry?.getAttribute('position');
  if (!pos) return -Infinity;
  const mw = mesh.matrixWorld;
  const idx = mesh.geometry.index;
  const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  const gridMaxX = grid.minX + grid.cols * grid.cellSize;
  const gridMaxZ = grid.minZ + grid.rows * grid.cellSize;
  let skirtY = -Infinity;
  for (let t = 0; t < triCount; t += 1) {
    V0.fromBufferAttribute(pos, idx ? idx.getX(t * 3) : t * 3).applyMatrix4(mw);
    V1.fromBufferAttribute(pos, idx ? idx.getX(t * 3 + 1) : t * 3 + 1).applyMatrix4(mw);
    V2.fromBufferAttribute(pos, idx ? idx.getX(t * 3 + 2) : t * 3 + 2).applyMatrix4(mw);
    NORM.crossVectors(E1.subVectors(V1, V0), E2.subVectors(V2, V0));
    const len = NORM.length();
    if (len < 1e-6 || Math.abs(NORM.y / len) < 0.75) continue;
    const minX = Math.min(V0.x, V1.x, V2.x);
    const maxX = Math.max(V0.x, V1.x, V2.x);
    const minZ = Math.min(V0.z, V1.z, V2.z);
    const maxZ = Math.max(V0.z, V1.z, V2.z);
    const avgY = (V0.y + V1.y + V2.y) / 3;
    if (
      maxX - minX > WATER_SKIRT_SPAN_M ||
      maxZ - minZ > WATER_SKIRT_SPAN_M ||
      maxX < grid.minX ||
      minX > gridMaxX ||
      maxZ < grid.minZ ||
      minZ > gridMaxZ
    ) {
      if (avgY > skirtY) skirtY = avgY;
    } else {
      stampWaterTriCells(grid, V0.x, V0.z, V1.x, V1.z, V2.x, V2.z, avgY, touched);
    }
  }
  return skirtY;
}

function collectLod0Meshes(
  meshes: Iterable<THREE.Mesh>,
  fixedBounds?: WaterGridBounds,
): { readonly lod0: THREE.Mesh[]; readonly bounds: WaterGridBounds } {
  const lod0: THREE.Mesh[] = [];
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  const maxSpan = WATER_GRID_MAX_DIM * WATER_GRID_CELL_M;
  for (const mesh of meshes) {
    if (isLod12WaterMesh(mesh)) continue;
    mesh.updateWorldMatrix(true, false);
    const geo = mesh.geometry;
    if (geo && !geo.boundingBox) geo.computeBoundingBox();
    if (geo?.boundingBox) BOX.copy(geo.boundingBox).applyMatrix4(mesh.matrixWorld);
    else BOX.setFromObject(mesh);
    if (BOX.isEmpty()) continue;
    lod0.push(mesh);
    if (!fixedBounds && BOX.max.x - BOX.min.x <= maxSpan && BOX.max.z - BOX.min.z <= maxSpan) {
      if (BOX.min.x < minX) minX = BOX.min.x;
      if (BOX.min.z < minZ) minZ = BOX.min.z;
      if (BOX.max.x > maxX) maxX = BOX.max.x;
      if (BOX.max.z > maxZ) maxZ = BOX.max.z;
    }
  }
  const half = WATER_SKIRT_SPAN_M * 0.5;
  const bounds =
    fixedBounds ??
    (minX === Infinity
      ? { minX: -half, minZ: -half, maxX: half, maxZ: half }
      : { minX, minZ, maxX, maxZ });
  return { lod0, bounds };
}

export function buildWaterElevationGrid(
  meshes: Iterable<THREE.Mesh>,
  fixedBounds?: WaterGridBounds,
): { readonly grid: AshfoxWaterElevationGrid } {
  const { lod0, bounds } = collectLod0Meshes(meshes, fixedBounds);
  const grid = createEmptyElevationGrid(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ);
  let skirtY = -Infinity;
  for (const mesh of lod0) {
    skirtY = Math.max(skirtY, rasterizeMeshTriangles(grid, mesh));
  }
  return { grid: skirtY > -Infinity ? { ...grid, skirtY } : grid };
}

export function createAshfoxUnderwaterController(
  waterTuning: WaterTuningSpec = WORLD_WATER_TUNING,
  fixedBounds?: WaterGridBounds,
): AshfoxUnderwaterController {
  let grid = createEmptyElevationGrid(-1, -1, 1, 1);
  let scratch: AshfoxWaterElevationGrid | null = null;
  let layoutKey = '';
  const meshCache = new Map<THREE.Mesh, MeshStamp>();
  const activeSet = new Set<THREE.Mesh>();
  const touched: number[] = [];
  let seaFallback = 0;
  const camPos = new THREE.Vector3();
  const camFwd = new THREE.Vector3();
  const uwColor = new THREE.Color(...waterTuning.underwaterTint);
  let savedFog: THREE.Scene['fog'] | undefined;
  const uwFog = new THREE.FogExp2(uwColor.clone(), 0);
  const sample = { waterY: 0, submerged: false, uwY: 0, hasBelow: false };
  const lastCamWorld = new THREE.Matrix4();
  let sampleValid = false;
  let uwBlend = 0;

  const restoreFog = (scene: THREE.Scene): void => {
    if (savedFog !== undefined) {
      scene.fog = savedFog;
      savedFog = undefined;
    }
  };

  return {
    refreshMeshes(meshes, seaLevel = 0) {
      seaFallback = seaLevel;
      const { lod0, bounds } = collectLod0Meshes(meshes, fixedBounds);
      const nextKey = `${bounds.minX},${bounds.minZ},${bounds.maxX},${bounds.maxZ}`;
      const layoutChanged = nextKey !== layoutKey;
      activeSet.clear();
      for (const m of lod0) activeSet.add(m);
      let dirty = layoutChanged || activeSet.size !== meshCache.size;
      for (const m of meshCache.keys()) {
        if (!activeSet.has(m)) {
          meshCache.delete(m);
          dirty = true;
        }
      }
      if (!dirty) {
        for (const m of lod0) {
          const hit = meshCache.get(m);
          if (!hit || hit.geometry !== m.geometry || !hit.matrix.equals(m.matrixWorld)) {
            dirty = true;
            break;
          }
        }
      }
      if (!dirty) return false;
      if (layoutChanged) {
        grid = createEmptyElevationGrid(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ);
        scratch = createEmptyElevationGrid(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ);
        meshCache.clear();
        layoutKey = nextKey;
      } else {
        grid.wetMask.fill(0);
        grid.maxWaterY.fill(-Infinity);
      }
      let skirtY = -Infinity;
      for (const m of lod0) {
        let stamp = meshCache.get(m);
        if (!stamp || stamp.geometry !== m.geometry || !stamp.matrix.equals(m.matrixWorld)) {
          touched.length = 0;
          const meshSkirt = rasterizeMeshTriangles(scratch!, m, touched);
          const cells = new Int32Array(touched.length);
          const ys = new Float32Array(touched.length);
          for (let i = 0; i < touched.length; i += 1) {
            const c = touched[i]!;
            cells[i] = c;
            ys[i] = scratch!.maxWaterY[c]!;
            scratch!.wetMask[c] = 0;
            scratch!.maxWaterY[c] = -Infinity;
          }
          stamp = {
            geometry: m.geometry,
            matrix: m.matrixWorld.clone(),
            cells,
            ys,
            skirtY: meshSkirt,
          };
          meshCache.set(m, stamp);
        }
        if (stamp.skirtY > skirtY) skirtY = stamp.skirtY;
        for (let i = 0; i < stamp.cells.length; i += 1) {
          const c = stamp.cells[i]!;
          grid.wetMask[c] = 1;
          if (stamp.ys[i]! > grid.maxWaterY[c]!) grid.maxWaterY[c] = stamp.ys[i]!;
        }
      }
      grid = { ...grid, skirtY };
      sampleValid = false;
      return true;
    },
    getWaterGrid: () => grid,
    updateUnderwater(scene, camera, mats, uwClarity) {
      if (!camera) return 0;
      refreshWorldTransform(camera);
      if (!sampleValid || !lastCamWorld.equals(camera.matrixWorld)) {
        camPos.setFromMatrixPosition(camera.matrixWorld);
        camFwd.setFromMatrixColumn(camera.matrixWorld, 2).normalize().negate();
        resolveCameraWaterSample(grid, camPos, camFwd, seaFallback, sample);
        uwBlend = computeUnderwaterBlend(camPos.y, sample.uwY, sample.submerged);
        lastCamWorld.copy(camera.matrixWorld);
        sampleValid = true;
      }
      for (const m of mats) m.uniforms.uIsUnderwater!.value = uwBlend;
      if (uwBlend > 0.01) {
        if (savedFog === undefined) savedFog = scene.fog;
        const baseCol = savedFog && 'color' in savedFog ? savedFog.color : uwColor;
        const baseDen = savedFog instanceof THREE.FogExp2 ? savedFog.density : 0.0012;
        const targetDen = 0.075 - Math.max(0, Math.min(1, uwClarity)) * 0.045;
        uwFog.color.copy(baseCol).lerp(uwColor, uwBlend);
        uwFog.density = baseDen + (targetDen - baseDen) * uwBlend;
        scene.fog = uwFog;
      } else {
        restoreFog(scene);
      }
      return uwBlend;
    },
    dispose(scene) {
      meshCache.clear();
      activeSet.clear();
      scratch = null;
      layoutKey = '';
      restoreFog(scene);
    },
  };
}
