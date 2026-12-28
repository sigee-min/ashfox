import * as THREE from 'three';
import { refreshWorldTransform } from './worldFrame';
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

type PositionAttr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

interface MeshStamp {
  readonly geometry: THREE.BufferGeometry;
  readonly pos: PositionAttr | null;
  readonly posData: THREE.InterleavedBuffer | null;
  readonly posVersion: number;
  readonly index: THREE.BufferAttribute | null;
  readonly indexVersion: number;
  readonly matrix: THREE.Matrix4;
  readonly cells: Int32Array;
  readonly ys: Float32Array;
  readonly ids: Uint8Array;
  readonly skirt: Skirt;
}

/** The highest water that the grid does not place. */
interface Skirt {
  readonly y: number;
  readonly body: number;
}

const DRY: Skirt = { y: -Infinity, body: 0 };

export function createWaterMedium() {
  return {
    uAshfoxUnderwater: { value: 0 },
    uAshfoxWaterCapture: { value: false },
    uAshfoxWaterExtinction: { value: new THREE.Vector3() },
    uAshfoxWaterScatter: { value: new THREE.Vector3() },
  };
}

type WaterMedium = ReturnType<typeof createWaterMedium>;

export function sceneWaterMedium(scene: THREE.Scene): WaterMedium | undefined {
  return scene.userData.__ashfoxWaterMedium;
}

export function bindWaterMedium(u: Record<string, THREE.IUniform>, medium?: WaterMedium) {
  u.uAshfoxUnderwater!.value = medium?.uAshfoxUnderwater.value ?? 0;
  if (!medium) return;
  u.uAshfoxWaterCapture!.value = medium.uAshfoxWaterCapture.value;
  u.uAshfoxWaterExtinction!.value = medium.uAshfoxWaterExtinction.value;
  u.uAshfoxWaterScatter!.value = medium.uAshfoxWaterScatter.value;
}

function updateWaterMedium(medium: WaterMedium, body: number, u: Record<string, THREE.IUniform>) {
  const ext: THREE.Vector4 = u.uBodyAbsorb!.value[body];
  const albedo: THREE.Vector4 = u.uBodyShallow!.value[body];
  const sky: THREE.Color = u.uSkyIrradiance!.value;
  const sun: THREE.Color = u.uSunColor!.value;
  const cosine = Math.max(0, u.uSunDir!.value.y);
  medium.uAshfoxWaterExtinction.value.set(ext.x, ext.y, ext.z);
  medium.uAshfoxWaterScatter.value.set(
    albedo.x * (sky.r + sun.r * cosine),
    albedo.y * (sky.g + sun.g * cosine),
    albedo.z * (sky.b + sun.b * cosine),
  );
}

const BOX = new THREE.Box3();
const V0 = new THREE.Vector3(),
  V1 = new THREE.Vector3(),
  V2 = new THREE.Vector3(),
  E1 = new THREE.Vector3(),
  E2 = new THREE.Vector3(),
  NORM = new THREE.Vector3();

function isLod12WaterMesh(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    const raw = (cur.userData as { ashfoxLod?: unknown } | undefined)?.ashfoxLod;
    if (raw === 1 || raw === 2) return true;
    const m = /(?:^|_)LOD([0-2])(?:_|$)/i.exec(
      typeof raw === 'string' ? raw.trim() : cur.name || '',
    );
    if (m && (m[1] === '1' || m[1] === '2')) return true;
  }
  return false;
}

function rasterizeMeshTriangles(
  grid: AshfoxWaterElevationGrid,
  mesh: THREE.Mesh,
  touched?: number[],
): Skirt {
  const pos = mesh.geometry?.getAttribute('position');
  if (!pos) return DRY;
  // Each vertex names its water body.
  const uv1 = mesh.geometry.getAttribute('uv1');
  const mw = mesh.matrixWorld;
  const idx = mesh.geometry.index;
  const triCount = Math.floor(
    Math.min(mesh.geometry.drawRange.count, idx ? idx.count : pos.count) / 3,
  );
  const gMaxX = grid.minX + grid.cols * grid.cellSize;
  const gMaxZ = grid.minZ + grid.rows * grid.cellSize;
  let skirt = DRY;
  for (let t = 0; t < triCount; t += 1) {
    const o = t * 3;
    const body = Math.round((uv1?.getY(idx ? idx.getX(o) : o) ?? 0) * 255);
    V0.fromBufferAttribute(pos, idx ? idx.getX(o) : o).applyMatrix4(mw);
    V1.fromBufferAttribute(pos, idx ? idx.getX(o + 1) : o + 1).applyMatrix4(mw);
    V2.fromBufferAttribute(pos, idx ? idx.getX(o + 2) : o + 2).applyMatrix4(mw);
    const len = NORM.crossVectors(E1.subVectors(V1, V0), E2.subVectors(V2, V0)).length();
    if (len < 1e-6 || Math.abs(NORM.y / len) < 0.75) continue;
    const loX = Math.min(V0.x, V1.x, V2.x),
      hiX = Math.max(V0.x, V1.x, V2.x);
    const loZ = Math.min(V0.z, V1.z, V2.z),
      hiZ = Math.max(V0.z, V1.z, V2.z);
    const y = (V0.y + V1.y + V2.y) / 3;
    if (
      hiX - loX > WATER_SKIRT_SPAN_M ||
      hiZ - loZ > WATER_SKIRT_SPAN_M ||
      hiX < grid.minX ||
      loX > gMaxX ||
      hiZ < grid.minZ ||
      loZ > gMaxZ
    ) {
      if (y > skirt.y) skirt = { y, body };
    } else stampWaterTriCells(grid, V0.x, V0.z, V1.x, V1.z, V2.x, V2.z, y, body, touched);
  }
  return skirt;
}

function collectLod0Meshes(
  meshes: Iterable<THREE.Mesh>,
  fixedBounds?: WaterGridBounds,
  meshCache?: Map<THREE.Mesh, MeshStamp>,
) {
  const lod0: THREE.Mesh[] = [];
  let [minX, minZ, maxX, maxZ] = [Infinity, Infinity, -Infinity, -Infinity];
  const maxSpan = WATER_GRID_MAX_DIM * WATER_GRID_CELL_M;
  let allFresh = true;
  for (const mesh of meshes) {
    if (isLod12WaterMesh(mesh)) continue;
    mesh.updateWorldMatrix(true, false);
    const geo = mesh.geometry;
    const fresh = stampValid(meshCache?.get(mesh), mesh);
    if (geo && (!geo.boundingBox || !fresh)) geo.computeBoundingBox();
    if (geo?.boundingBox) BOX.copy(geo.boundingBox).applyMatrix4(mesh.matrixWorld);
    else BOX.setFromObject(mesh);
    if (BOX.isEmpty()) continue;
    if (!fresh) allFresh = false;
    lod0.push(mesh);
    if (!fixedBounds && BOX.max.x - BOX.min.x <= maxSpan && BOX.max.z - BOX.min.z <= maxSpan) {
      minX = Math.min(minX, BOX.min.x);
      minZ = Math.min(minZ, BOX.min.z);
      maxX = Math.max(maxX, BOX.max.x);
      maxZ = Math.max(maxZ, BOX.max.z);
    }
  }
  const half = WATER_SKIRT_SPAN_M * 0.5;
  const bounds =
    fixedBounds ??
    (minX === Infinity
      ? { minX: -half, minZ: -half, maxX: half, maxZ: half }
      : { minX, minZ, maxX, maxZ });
  return { lod0, bounds, allFresh };
}

export function buildWaterElevationGrid(
  meshes: Iterable<THREE.Mesh>,
  fixedBounds?: WaterGridBounds,
): { readonly grid: AshfoxWaterElevationGrid } {
  const { lod0, bounds } = collectLod0Meshes(meshes, fixedBounds);
  const grid = createEmptyElevationGrid(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ);
  let skirt = DRY;
  for (const mesh of lod0) {
    const own = rasterizeMeshTriangles(grid, mesh);
    if (own.y > skirt.y) skirt = own;
  }
  return { grid: { ...grid, skirtY: skirt.y, skirtBody: skirt.body } };
}

const isInterleaved = (pos: PositionAttr | null): pos is THREE.InterleavedBufferAttribute =>
  Boolean(pos && 'isInterleavedBufferAttribute' in pos && pos.isInterleavedBufferAttribute);

const stampValid = (hit: MeshStamp | undefined, m: THREE.Mesh): hit is MeshStamp => {
  if (!hit || hit.geometry !== m.geometry || !hit.matrix.equals(m.matrixWorld)) return false;
  const pos = m.geometry?.getAttribute('position') ?? null;
  const interleaved = isInterleaved(pos);
  const index = m.geometry?.index ?? null;
  return (
    hit.pos === pos &&
    hit.posData === (interleaved ? pos.data : null) &&
    hit.posVersion === (!pos ? -1 : interleaved ? pos.data.version : pos.version) &&
    hit.index === index &&
    hit.indexVersion === (index?.version ?? -1)
  );
};

export function createAshfoxUnderwaterController(fixedBounds?: WaterGridBounds) {
  let grid = createEmptyElevationGrid(-1, -1, 1, 1);
  let scratch: AshfoxWaterElevationGrid | null = null;
  let layoutKey = '';
  const meshCache = new Map<THREE.Mesh, MeshStamp>();
  const touched: number[] = [];
  let seaFallback = 0;
  const camPos = new THREE.Vector3();
  let owner: THREE.Scene | null = null;
  const sample = { waterY: 0, submerged: false, uwY: 0, body: 0 };
  const lastCamWorld = new THREE.Matrix4();
  let sampleValid = false;
  let uwBlend = 0;

  const releaseOwner = (mats?: Set<THREE.ShaderMaterial>): void => {
    if (mats) for (const m of mats) m.uniforms.uAshfoxUnderwater!.value = 0;
    if (!owner) return;
    const medium = sceneWaterMedium(owner);
    if (medium) medium.uAshfoxUnderwater.value = 0;
    delete owner.userData.__ashfoxWaterMedium;
    owner.userData.__ashfoxUnderwater = 0;
    owner = null;
  };

  return {
    refreshMeshes(meshes: Set<THREE.Mesh>, seaLevel = 0) {
      seaFallback = seaLevel;
      const { lod0, bounds, allFresh } = collectLod0Meshes(meshes, fixedBounds, meshCache);
      const nextKey = `${bounds.minX},${bounds.minZ},${bounds.maxX},${bounds.maxZ}`;
      const layoutChanged = nextKey !== layoutKey;
      const active = new Set(lod0);
      let dirty = layoutChanged || active.size !== meshCache.size;
      for (const m of meshCache.keys())
        if (!active.has(m)) {
          meshCache.delete(m);
          dirty = true;
        }
      if (!dirty && allFresh) return false;
      if (layoutChanged) {
        grid = createEmptyElevationGrid(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ);
        scratch = createEmptyElevationGrid(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ);
        meshCache.clear();
        layoutKey = nextKey;
      } else {
        grid.wetMask.fill(0);
        grid.maxWaterY.fill(-Infinity);
      }
      let skirt = DRY;
      for (const m of lod0) {
        let stamp = meshCache.get(m);
        if (!stampValid(stamp, m)) {
          touched.length = 0;
          const meshSkirt = rasterizeMeshTriangles(scratch!, m, touched);
          const ids = new Uint8Array(touched.length);
          const cells = new Int32Array(touched.length);
          const ys = new Float32Array(touched.length);
          for (let i = 0; i < touched.length; i += 1) {
            const c = touched[i]!;
            cells[i] = c;
            ys[i] = scratch!.maxWaterY[c]!;
            ids[i] = scratch!.bodies[c]!;
            scratch!.wetMask[c] = 0;
            scratch!.maxWaterY[c] = -Infinity;
          }
          const pos = m.geometry?.getAttribute('position') ?? null;
          const interleaved = isInterleaved(pos);
          const index = m.geometry?.index ?? null;
          stamp = {
            geometry: m.geometry,
            pos,
            posData: interleaved ? pos.data : null,
            posVersion: !pos ? -1 : interleaved ? pos.data.version : pos.version,
            index,
            indexVersion: index?.version ?? -1,
            matrix: m.matrixWorld.clone(),
            cells,
            ys,
            ids,
            skirt: meshSkirt,
          };
          meshCache.set(m, stamp);
        }
        if (stamp.skirt.y > skirt.y) skirt = stamp.skirt;
        for (let i = 0; i < stamp.cells.length; i += 1) {
          const c = stamp.cells[i]!;
          grid.wetMask[c] = 1;
          if (stamp.ys[i]! > grid.maxWaterY[c]!) {
            grid.maxWaterY[c] = stamp.ys[i]!;
            grid.bodies[c] = stamp.ids[i]!;
          }
        }
      }
      grid = { ...grid, skirtY: skirt.y, skirtBody: skirt.body };
      sampleValid = false;
      return true;
    },
    getWaterGrid: () => grid,
    updateUnderwater(
      scene: THREE.Scene | null,
      camera: THREE.Camera | undefined,
      mats: Set<THREE.ShaderMaterial>,
    ) {
      if (!scene || !camera) {
        if (owner && owner !== scene) releaseOwner(mats);
        return 0;
      }
      refreshWorldTransform(camera);
      if (!sampleValid || !lastCamWorld.equals(camera.matrixWorld)) {
        camPos.setFromMatrixPosition(camera.matrixWorld);
        resolveCameraWaterSample(grid, camPos, seaFallback, sample);
        uwBlend = computeUnderwaterBlend(camPos.y, sample.uwY, sample.submerged);
        lastCamWorld.copy(camera.matrixWorld);
        sampleValid = true;
      }
      if (owner && owner !== scene) releaseOwner();
      const source = mats.values().next().value;
      // Contact remains continuous for callers. Optical paths use the side
      // containing the eye, with the dry side owning the exact plane.
      if (sample.submerged && camPos.y < sample.uwY && source) {
        owner = scene;
        const medium: WaterMedium =
          scene.userData.__ashfoxAerial ?? sceneWaterMedium(scene) ?? createWaterMedium();
        scene.userData.__ashfoxWaterMedium = medium;
        medium.uAshfoxUnderwater.value = 1;
        updateWaterMedium(medium, sample.body, source.uniforms);
        for (const m of mats) bindWaterMedium(m.uniforms, medium);
      } else releaseOwner(mats);
      return uwBlend;
    },
    dispose(_scene?: THREE.Scene | null) {
      meshCache.clear();
      scratch = null;
      layoutKey = '';
      releaseOwner();
    },
  };
}
