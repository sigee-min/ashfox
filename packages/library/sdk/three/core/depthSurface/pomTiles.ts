/**
 * Spatial tile partitioning and per-tile POM depth-variant packing for large meshes.
 */
import * as THREE from 'three';
import { selectPomDepthVariant } from '../../../spec/depthSurface';
import type { PomDepthPair } from './pomMaterials';

export interface PomTileEntry {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly indices: Uint16Array | Uint32Array;
}

export interface PomTilePartition {
  readonly tiles: readonly PomTileEntry[];
  readonly variantFlags: Uint8Array;
  nearCount: number;
  midCount: number;
  farCount: number;
  hasPacked: boolean;
}

const POM_TILE_SIZE_M = 2;
const POM_TILE_SPLIT_MIN_SPAN_M = 16;
const VARIANT_NEAR = 0;
const VARIANT_MID = 1;
const VARIANT_FAR = 2;
const pomTilesByGeo = new WeakMap<THREE.BufferGeometry, PomTilePartition | null>();

export function nearestMeshDistanceM(
  mesh: THREE.Mesh,
  cameraPos: THREE.Vector3,
  scratchBox: THREE.Box3,
  scratchPoint: THREE.Vector3,
): number {
  if (mesh instanceof THREE.InstancedMesh || !mesh.geometry) return 0;
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
  if (!mesh.geometry.boundingBox) return 0;
  scratchBox.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld);
  return scratchBox.clampPoint(cameraPos, scratchPoint).distanceTo(cameraPos);
}

function bucketTriangles(
  pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  srcArr: Uint16Array | Uint32Array,
  bb: THREE.Box3,
  worldSpanX: number,
  worldSpanZ: number,
): Map<number, number[]> {
  const stepLocalX =
    (POM_TILE_SIZE_M / Math.max(worldSpanX, 1e-6)) * Math.max(bb.max.x - bb.min.x, 1e-6);
  const stepLocalZ =
    (POM_TILE_SIZE_M / Math.max(worldSpanZ, 1e-6)) * Math.max(bb.max.z - bb.min.z, 1e-6);
  const buckets = new Map<number, number[]>();
  const triCount = Math.floor(srcArr.length / 3);
  for (let t = 0; t < triCount; t += 1) {
    const i0 = srcArr[t * 3]!;
    const i1 = srcArr[t * 3 + 1]!;
    const i2 = srcArr[t * 3 + 2]!;
    const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    const key =
      Math.floor((cx - bb.min.x) / stepLocalX) * 4096 + Math.floor((cz - bb.min.z) / stepLocalZ);
    let list = buckets.get(key);
    if (!list) buckets.set(key, (list = []));
    list.push(i0, i1, i2);
  }
  return buckets;
}

function buildTileEntries(
  buckets: Map<number, number[]>,
  pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  isU32: boolean,
): PomTileEntry[] {
  const tiles: PomTileEntry[] = [];
  for (const list of buckets.values()) {
    let [minX, minY, minZ, maxX, maxY, maxZ] = [
      Infinity,
      Infinity,
      Infinity,
      -Infinity,
      -Infinity,
      -Infinity,
    ];
    for (let i = 0; i < list.length; i += 1) {
      const vi = list[i]!;
      const [vx, vy, vz] = [pos.getX(vi), pos.getY(vi), pos.getZ(vi)];
      minX = Math.min(minX, vx);
      minY = Math.min(minY, vy);
      minZ = Math.min(minZ, vz);
      maxX = Math.max(maxX, vx);
      maxY = Math.max(maxY, vy);
      maxZ = Math.max(maxZ, vz);
    }
    tiles.push({
      minX,
      minY,
      minZ,
      maxX,
      maxY,
      maxZ,
      indices: isU32 ? new Uint32Array(list) : new Uint16Array(list),
    });
  }
  return tiles;
}

export function getOrBuildPomTiles(
  mesh: THREE.Mesh,
  scratchBox: THREE.Box3,
): PomTilePartition | null {
  if (mesh instanceof THREE.InstancedMesh || !mesh.geometry) return null;
  const geo = mesh.geometry;
  const cached = pomTilesByGeo.get(geo);
  if (cached !== undefined) return cached;
  const { index, attributes } = geo;
  const pos = attributes.position;
  if (!index || !pos || geo.groups.length > 0 || index.count < 3) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  if (!geo.boundingBox) geo.computeBoundingBox();
  const bb = geo.boundingBox;
  if (!bb) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  scratchBox.copy(bb).applyMatrix4(mesh.matrixWorld);
  const worldSpanX = scratchBox.max.x - scratchBox.min.x;
  const worldSpanZ = scratchBox.max.z - scratchBox.min.z;
  if (Math.max(worldSpanX, worldSpanZ) <= POM_TILE_SPLIT_MIN_SPAN_M) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  const srcArr = index.array.subarray(0, geo.drawRange.count) as Uint16Array | Uint32Array;
  const buckets = bucketTriangles(pos, srcArr, bb, worldSpanX, worldSpanZ);
  if (buckets.size <= 1) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  const tiles = buildTileEntries(buckets, pos, srcArr instanceof Uint32Array);
  const partition: PomTilePartition = {
    tiles,
    variantFlags: new Uint8Array(tiles.length),
    nearCount: 0,
    midCount: 0,
    farCount: 0,
    hasPacked: false,
  };
  pomTilesByGeo.set(geo, partition);
  return partition;
}

function packPomTileGroups(mesh: THREE.Mesh, partition: PomTilePartition): void {
  const index = mesh.geometry.index!;
  const dst = index.array as Uint16Array | Uint32Array;
  const counts = [0, 0, 0];
  let offset = 0;
  for (const variant of [VARIANT_NEAR, VARIANT_MID, VARIANT_FAR] as const) {
    const start = offset;
    for (let i = 0; i < partition.tiles.length; i += 1) {
      if (partition.variantFlags[i] === variant) {
        const src = partition.tiles[i]!.indices;
        dst.set(src, offset);
        offset += src.length;
      }
    }
    counts[variant] = offset - start;
  }
  [partition.nearCount, partition.midCount, partition.farCount] = [
    counts[0]!,
    counts[1]!,
    counts[2]!,
  ];
  index.needsUpdate = true;
  partition.hasPacked = true;
}

export function updateMeshPomTiles(
  mesh: THREE.Mesh,
  partition: PomTilePartition,
  pair: PomDepthPair,
  cameraPos: THREE.Vector3,
  heightPx: number,
  proj11: number,
  isOrtho: boolean,
  scratchTileBox: THREE.Box3,
  scratchPoint: THREE.Vector3,
): void {
  let changed = !partition.hasPacked;
  for (let i = 0; i < partition.tiles.length; i += 1) {
    const tile = partition.tiles[i]!;
    scratchTileBox.min.set(tile.minX, tile.minY, tile.minZ);
    scratchTileBox.max.set(tile.maxX, tile.maxY, tile.maxZ);
    scratchTileBox.applyMatrix4(mesh.matrixWorld);
    const dist = scratchTileBox.clampPoint(cameraPos, scratchPoint).distanceTo(cameraPos);
    const v = selectPomDepthVariant(
      dist,
      pair.maxReliefDepthM,
      heightPx,
      proj11,
      pair.fade.start,
      pair.fade.end,
      isOrtho,
    );
    const code = v === 'near' ? VARIANT_NEAR : v === 'mid' ? VARIANT_MID : VARIANT_FAR;
    if (partition.variantFlags[i] !== code) {
      partition.variantFlags[i] = code;
      changed = true;
    }
  }
  if (changed) packPomTileGroups(mesh, partition);
}
