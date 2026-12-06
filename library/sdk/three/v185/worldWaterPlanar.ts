import * as THREE from 'three';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  SDK_DEFAULT_WATER_TUNING,
  type AshfoxWaterTuningSpec,
} from './tuning';
import {
  ASHFOX_POM_ENABLE_UNIFORM,
  applyObliqueClipToProjArray,
  computeReflectedCameraPose,
  computeUnderwaterBlend,
} from './worldWaterMath';

export interface AshfoxWaterHeightBins {
  readonly heights?: Float32Array;
  readonly waterTops?: Float32Array;
  readonly gridSize?: number;
  readonly size?: number;
}

export interface AshfoxWaterElevationGrid {
  readonly minX: number;
  readonly minZ: number;
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  readonly maxWaterY: Float32Array;
  readonly wetMask: Uint8Array;
  readonly skirtY: number;
}

export interface AshfoxWaterMeshEntry {
  readonly mesh: THREE.Mesh;
  readonly bounds: THREE.Box3;
}

export interface AshfoxWaterCameraSample {
  readonly waterY: number;
  readonly submerged: boolean;
  readonly uwY: number;
  readonly hasBelow: boolean;
}

export interface AshfoxPlanarWaterController {
  refreshMeshes(
    meshes: Set<THREE.Mesh>,
    seaLevel?: number,
    heightBins?: AshfoxWaterHeightBins | null,
  ): void;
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
  restoreFog(scene: THREE.Scene): void;
  dispose(scene: THREE.Scene): void;
}

const ASHFOX_BIAS_MAT = new THREE.Matrix4().makeScale(0.5, 0.5, 0.5).setPosition(0.5, 0.5, 0.5);
const WATER_GRID_CELL_M = 4;
const WATER_GRID_MAX_DIM = 256;
const WATER_SKIRT_SPAN_M = 1024;
const REFL_POS_EPS_SQ = 0.02 * 0.02;
const REFL_QUAT_EPS = 1e-4;
const REFL_MAX_SKIP_FRAMES = 2;

export function isAshfoxObjectVisible(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (!cur.visible) return false;
  }
  return true;
}

function isLod12WaterMesh(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (/_LOD[12](?:_|$)/i.test(cur.name || '')) return true;
  }
  return false;
}

function createEmptyElevationGrid(
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  skirtY = -Infinity,
): AshfoxWaterElevationGrid {
  const spanX = Math.max(WATER_GRID_CELL_M, maxX - minX);
  const spanZ = Math.max(WATER_GRID_CELL_M, maxZ - minZ);
  const cellSize = Math.max(
    WATER_GRID_CELL_M,
    Math.ceil(Math.max(spanX, spanZ) / WATER_GRID_MAX_DIM),
  );
  const cols = Math.max(1, Math.ceil(spanX / cellSize));
  const rows = Math.max(1, Math.ceil(spanZ / cellSize));
  const maxWaterY = new Float32Array(cols * rows);
  maxWaterY.fill(-Infinity);
  return {
    minX,
    minZ,
    cellSize,
    cols,
    rows,
    maxWaterY,
    wetMask: new Uint8Array(cols * rows),
    skirtY,
  };
}

function buildGridFromHeightBins(bins: AshfoxWaterHeightBins): AshfoxWaterElevationGrid | null {
  const { heights, waterTops, gridSize, size } = bins;
  if (!heights || !waterTops || !gridSize || !size || gridSize <= 0 || size <= 0) return null;
  if (heights.length < gridSize * gridSize || waterTops.length < gridSize * gridSize) return null;
  const half = size * 0.5;
  const grid = createEmptyElevationGrid(-half, -half, half, half);
  const step = size / gridSize;
  for (let gz = 0; gz < gridSize; gz += 1) {
    const cz0 = Math.max(0, Math.floor((gz * step) / grid.cellSize));
    const cz1 = Math.min(grid.rows - 1, Math.floor(((gz + 1) * step - 1e-4) / grid.cellSize));
    for (let gx = 0; gx < gridSize; gx += 1) {
      const idx = gz * gridSize + gx;
      const w = waterTops[idx]!;
      if (w <= heights[idx]! + 0.05) continue;
      const cx0 = Math.max(0, Math.floor((gx * step) / grid.cellSize));
      const cx1 = Math.min(grid.cols - 1, Math.floor(((gx + 1) * step - 1e-4) / grid.cellSize));
      for (let cz = cz0; cz <= cz1; cz += 1) {
        const rowOff = cz * grid.cols;
        for (let cx = cx0; cx <= cx1; cx += 1) {
          const cIdx = rowOff + cx;
          grid.wetMask[cIdx] = 1;
          if (w > grid.maxWaterY[cIdx]!) grid.maxWaterY[cIdx] = w;
        }
      }
    }
  }
  return grid;
}

function pointInTri2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): boolean {
  const d0 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
  const d1 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
  const d2 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
  const hasNeg = d0 < -1e-5 || d1 < -1e-5 || d2 < -1e-5;
  const hasPos = d0 > 1e-5 || d1 > 1e-5 || d2 > 1e-5;
  return !(hasNeg && hasPos);
}

function markGridCell(grid: AshfoxWaterElevationGrid, cx: number, cz: number, y: number): void {
  if (cx < 0 || cx >= grid.cols || cz < 0 || cz >= grid.rows) return;
  const idx = cz * grid.cols + cx;
  grid.wetMask[idx] = 1;
  if (y > grid.maxWaterY[idx]!) grid.maxWaterY[idx] = y;
}

function rasterizeWaterTri(
  grid: AshfoxWaterElevationGrid,
  v0: THREE.Vector3,
  v1: THREE.Vector3,
  v2: THREE.Vector3,
  y: number,
): void {
  const tMinX = Math.min(v0.x, v1.x, v2.x);
  const tMaxX = Math.max(v0.x, v1.x, v2.x);
  const tMinZ = Math.min(v0.z, v1.z, v2.z);
  const tMaxZ = Math.max(v0.z, v1.z, v2.z);
  const gx0 = Math.max(0, Math.floor((tMinX - grid.minX) / grid.cellSize));
  const gx1 = Math.min(grid.cols - 1, Math.floor((tMaxX - grid.minX) / grid.cellSize));
  const gz0 = Math.max(0, Math.floor((tMinZ - grid.minZ) / grid.cellSize));
  const gz1 = Math.min(grid.rows - 1, Math.floor((tMaxZ - grid.minZ) / grid.cellSize));
  if (gx1 < gx0 || gz1 < gz0) return;
  if (gx1 - gx0 <= 2 && gz1 - gz0 <= 2) {
    for (let cz = gz0; cz <= gz1; cz += 1) {
      for (let cx = gx0; cx <= gx1; cx += 1) markGridCell(grid, cx, cz, y);
    }
    return;
  }
  markGridCell(
    grid,
    Math.floor((v0.x - grid.minX) / grid.cellSize),
    Math.floor((v0.z - grid.minZ) / grid.cellSize),
    y,
  );
  markGridCell(
    grid,
    Math.floor((v1.x - grid.minX) / grid.cellSize),
    Math.floor((v1.z - grid.minZ) / grid.cellSize),
    y,
  );
  markGridCell(
    grid,
    Math.floor((v2.x - grid.minX) / grid.cellSize),
    Math.floor((v2.z - grid.minZ) / grid.cellSize),
    y,
  );
  for (let cz = gz0; cz <= gz1; cz += 1) {
    const zMid = grid.minZ + (cz + 0.5) * grid.cellSize;
    for (let cx = gx0; cx <= gx1; cx += 1) {
      const xMid = grid.minX + (cx + 0.5) * grid.cellSize;
      if (pointInTri2D(xMid, zMid, v0.x, v0.z, v1.x, v1.z, v2.x, v2.z)) {
        markGridCell(grid, cx, cz, y);
      }
    }
  }
}

export function buildWaterElevationGrid(
  meshes: Iterable<THREE.Mesh>,
  heightBins?: AshfoxWaterHeightBins | null,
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
    if (bounds.max.x - bounds.min.x <= WATER_GRID_MAX_DIM * WATER_GRID_CELL_M &&
        bounds.max.z - bounds.min.z <= WATER_GRID_MAX_DIM * WATER_GRID_CELL_M) {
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
  let skirtY = -Infinity;
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (const mesh of lod0Meshes) {
    const pos = mesh.geometry?.getAttribute('position');
    if (!pos) continue;
    const mw = mesh.matrixWorld;
    const idx = mesh.geometry.index;
    const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    for (let t = 0; t < triCount; t += 1) {
      const i0 = idx ? idx.getX(t * 3) : t * 3;
      const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      v0.fromBufferAttribute(pos, i0).applyMatrix4(mw);
      v1.fromBufferAttribute(pos, i1).applyMatrix4(mw);
      v2.fromBufferAttribute(pos, i2).applyMatrix4(mw);
      e1.subVectors(v1, v0);
      e2.subVectors(v2, v0);
      n.crossVectors(e1, e2);
      const len = n.length();
      if (len < 1e-6 || Math.abs(n.y / len) < 0.75) continue;
      const y = (v0.y + v1.y + v2.y) / 3;
      const spanX = Math.max(v0.x, v1.x, v2.x) - Math.min(v0.x, v1.x, v2.x);
      const spanZ = Math.max(v0.z, v1.z, v2.z) - Math.min(v0.z, v1.z, v2.z);
      if (spanX > WATER_SKIRT_SPAN_M || spanZ > WATER_SKIRT_SPAN_M) {
        if (y > skirtY) skirtY = y;
      }
      rasterizeWaterTri(grid, v0, v1, v2, y);
    }
  }
  return {
    entries,
    grid: skirtY > -Infinity ? { ...grid, skirtY } : grid,
  };
}

function sampleGridSubmergedY(grid: AshfoxWaterElevationGrid, wx: number, wz: number): number {
  const gx = Math.floor((wx - grid.minX) / grid.cellSize);
  const gz = Math.floor((wz - grid.minZ) / grid.cellSize);
  if (gx >= 0 && gx < grid.cols && gz >= 0 && gz < grid.rows) {
    const idx = gz * grid.cols + gx;
    if (grid.wetMask[idx] === 1) return grid.maxWaterY[idx]!;
  }
  return grid.skirtY;
}

function probeGridNeighborhood(
  grid: AshfoxWaterElevationGrid,
  camY: number,
  probeX: number,
  probeZ: number,
): { readonly found: boolean; readonly y: number } {
  const px = Math.floor((probeX - grid.minX) / grid.cellSize);
  const pz = Math.floor((probeZ - grid.minZ) / grid.cellSize);
  const minGx = Math.max(0, px - 4);
  const maxGx = Math.min(grid.cols - 1, px + 4);
  const minGz = Math.max(0, pz - 4);
  const maxGz = Math.min(grid.rows - 1, pz + 4);
  let bestScore = Infinity;
  let bestY = -Infinity;
  let found = false;
  for (let cz = minGz; cz <= maxGz; cz += 1) {
    const cellZ = grid.minZ + (cz + 0.5) * grid.cellSize;
    const dz = cellZ - probeZ;
    const rowOff = cz * grid.cols;
    for (let cx = minGx; cx <= maxGx; cx += 1) {
      const idx = rowOff + cx;
      if (grid.wetMask[idx] === 0) continue;
      const wy = grid.maxWaterY[idx]!;
      if (wy >= camY - 0.05) continue;
      const cellX = grid.minX + (cx + 0.5) * grid.cellSize;
      const dx = cellX - probeX;
      const score = dx * dx + dz * dz;
      if (score < bestScore) {
        bestScore = score;
        bestY = wy;
        found = true;
      }
    }
  }
  return { found, y: bestY };
}

export function resolveCameraWaterSample(
  grid: AshfoxWaterElevationGrid,
  camPos: THREE.Vector3,
  lookDir: THREE.Vector3,
  fallbackY: number,
  prevReflY?: number,
): AshfoxWaterCameraSample {
  const cellY = sampleGridSubmergedY(grid, camPos.x, camPos.z);
  const submerged = cellY > -Infinity && camPos.y < cellY + 0.08;
  const uwY = submerged ? cellY : fallbackY;
  let probe = probeGridNeighborhood(
    grid,
    camPos.y,
    camPos.x + lookDir.x * 16,
    camPos.z + lookDir.z * 16,
  );
  if (!probe.found) {
    probe = probeGridNeighborhood(
      grid,
      camPos.y,
      camPos.x + lookDir.x * 48,
      camPos.z + lookDir.z * 48,
    );
  }
  let hasBelow = probe.found;
  let bestY = hasBelow ? probe.y : fallbackY;
  if (!hasBelow && grid.skirtY > -Infinity && grid.skirtY < camPos.y - 0.05) {
    hasBelow = true;
    bestY = grid.skirtY;
  }
  if (hasBelow && prevReflY !== undefined && Math.abs(bestY - prevReflY) <= 0.15) {
    bestY = prevReflY;
  }
  return { waterY: submerged ? uwY : bestY, submerged, uwY, hasBelow };
}

function quatMaxDelta(a: THREE.Quaternion, b: THREE.Quaternion): number {
  const dPos = Math.max(
    Math.abs(a.x - b.x),
    Math.abs(a.y - b.y),
    Math.abs(a.z - b.z),
    Math.abs(a.w - b.w),
  );
  const dNeg = Math.max(
    Math.abs(a.x + b.x),
    Math.abs(a.y + b.y),
    Math.abs(a.z + b.z),
    Math.abs(a.w + b.w),
  );
  return Math.min(dPos, dNeg);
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
  tuning: AshfoxWaterTuningSpec,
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
  reflMatrix.copy(ASHFOX_BIAS_MAT).multiply(reflCam.projectionMatrix).multiply(reflCam.matrixWorldInverse);
}

export function createAshfoxPlanarWaterController(
  waterTuning: AshfoxWaterTuningSpec = SDK_DEFAULT_WATER_TUNING,
): AshfoxPlanarWaterController {
  let entries: AshfoxWaterMeshEntry[] = [];
  let grid = createEmptyElevationGrid(-1, -1, 1, 1);
  let seaFallback = 0;
  let reflRT: THREE.WebGLRenderTarget | null = null;
  let rtW = 0;
  let rtH = 0;
  let lastWaterY: number | undefined;
  let hasCachedRefl = false;
  let lastRenderedWaterY = NaN;
  let reflSkipFrames = 0;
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
  let uwFog: THREE.FogExp2 | null = null;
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
    const type = renderer.capabilities.isWebGL2 ? THREE.HalfFloatType : THREE.UnsignedByteType;
    reflRT = new THREE.WebGLRenderTarget(w, h, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type,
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
    camera.getWorldPosition(camPos);
    camera.getWorldDirection(camFwd);
    const sample = resolveCameraWaterSample(grid, camPos, camFwd, seaFallback);
    const uw = computeUnderwaterBlend(camPos.y, sample.uwY, sample.submerged);
    for (const m of mats) {
      m.uniforms.uIsUnderwater!.value = uw;
      m.uniforms.uWaterY!.value = sample.waterY;
    }
    if (uw > 0.01) {
      if (savedFog === undefined) savedFog = scene.fog;
      const baseCol = savedFog && 'color' in savedFog ? savedFog.color : uwColor;
      const baseDen = savedFog && savedFog instanceof THREE.FogExp2 ? savedFog.density : 0.0012;
      const targetDen = 0.075 - Math.max(0, Math.min(1, uwClarity)) * 0.045;
      if (!uwFog) uwFog = new THREE.FogExp2(uwColor.clone(), targetDen);
      uwFog.color.copy(baseCol).lerp(uwColor, uw);
      uwFog.density = baseDen + (targetDen - baseDen) * uw;
      scene.fog = uwFog;
    } else {
      restoreFog(scene);
    }
    return uw;
  };
  const renderReflection: AshfoxPlanarWaterController['renderReflection'] = (
    renderer,
    scene,
    camera,
    mats,
    meshes,
  ) => {
    if (camera) camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    if (!renderer || !camera || meshes.size === 0) {
      hasCachedRefl = false;
      for (const m of mats) m.uniforms.uHasPlanarRefl!.value = 0;
      return;
    }
    camera.updateMatrixWorld();
    projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(projScreenMatrix);
    let hasVisibleMesh = false;
    for (const entry of entries) {
      if (isAshfoxObjectVisible(entry.mesh) && frustum.intersectsBox(entry.bounds)) {
        hasVisibleMesh = true;
        break;
      }
    }
    if (!hasVisibleMesh) {
      hasCachedRefl = false;
      for (const m of mats) m.uniforms.uHasPlanarRefl!.value = 0;
      return;
    }
    camera.getWorldPosition(camPos);
    camera.getWorldDirection(camFwd);
    const sample = resolveCameraWaterSample(grid, camPos, camFwd, seaFallback, lastWaterY);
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
    setupMirroredCamera(reflCam, camera, camPos, camFwd, camUp, sample.waterY, waterTuning, reflMatrix);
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
    if (!firstPass) renderer.shadowMap.autoUpdate = false;
    try {
      ASHFOX_POM_ENABLE_UNIFORM.value = 0;
      renderer.setRenderTarget(rt);
      renderer.clear();
      renderer.render(scene, reflCam);
    } finally {
      ASHFOX_POM_ENABLE_UNIFORM.value = 1;
      renderer.setRenderTarget(prevRT);
      renderer.xr.enabled = prevXr;
      renderer.shadowMap.autoUpdate = prevSh;
      for (const [m, v] of vis) m.visible = v;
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
      lastWaterY = undefined;
      hasCachedRefl = false;
      reflSkipFrames = 0;
    },
    updateUnderwater,
    renderReflection,
    restoreFog,
    dispose(scene) {
      restoreFog(scene);
      reflRT?.dispose();
      reflRT = null;
      entries = [];
      grid = createEmptyElevationGrid(-1, -1, 1, 1);
      hasCachedRefl = false;
    },
  };
}
