import * as THREE from 'three';

import { compileTerrainTileSurfaces, type StructureProduct } from '@ashfox/engine-core';

type PlayableMeta = StructureProduct['playableMeta'];
type CardinalFacing = PlayableMeta['interactables'][number]['facing'];
type TileSurface =
  ReturnType<typeof compileTerrainTileSurfaces> extends ReadonlyMap<string, infer V> ? V : never;

const FACING_DELTA: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

let cachedTileSurfaces: ReadonlyMap<string, TileSurface> | null = null;
const getTileSurfaces = (): ReadonlyMap<string, TileSurface> => {
  if (!cachedTileSurfaces) cachedTileSurfaces = compileTerrainTileSurfaces();
  return cachedTileSurfaces;
};

const createSurfaceMaterial = (
  tileName: string,
  repeatX: number,
  repeatZ: number,
  tint: string,
  roughness: number,
  disposables: (() => void)[],
): THREE.MeshStandardMaterial => {
  const surface = getTileSurfaces().get(tileName);
  let map: THREE.DataTexture | null = null;
  if (surface) {
    map = new THREE.DataTexture(surface.rgba, surface.size, surface.size, THREE.RGBAFormat);
    map.colorSpace = THREE.SRGBColorSpace;
    map.magFilter = THREE.NearestFilter;
    map.minFilter = THREE.NearestFilter;
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.RepeatWrapping;
    map.repeat.set(Math.max(1, Math.round(repeatX)), Math.max(1, Math.round(repeatZ)));
    map.needsUpdate = true;
  }
  const mat = new THREE.MeshStandardMaterial({ color: tint, map, roughness, metalness: 0.02 });
  disposables.push(() => {
    map?.dispose();
    mat.dispose();
  });
  return mat;
};

const addStageBox = (
  group: THREE.Group,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  material: THREE.Material,
  disposables: (() => void)[],
): void => {
  const geometry = new THREE.BoxGeometry(Math.max(0.4, w), h, Math.max(0.4, d));
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(x, y, z);
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  group.add(mesh);
  disposables.push(() => geometry.dispose());
};

interface EntryApron {
  readonly x: number;
  readonly z: number;
  readonly facing: CardinalFacing;
}

const inferOutwardFacing = (x: number, z: number, halfW: number, halfD: number): CardinalFacing => {
  const rx = Math.abs(x) / Math.max(1, halfW);
  const rz = Math.abs(z) / Math.max(1, halfD);
  if (rx > rz) return x >= 0 ? 'east' : 'west';
  return z >= 0 ? 'south' : 'north';
};

const collectEntryAprons = (
  size: readonly [number, number, number],
  playableMeta: PlayableMeta,
): readonly EntryApron[] => {
  const halfW = size[0] / 2;
  const halfD = size[2] / 2;
  const candidates: EntryApron[] = playableMeta.sockets
    .filter((s) => s.schema === 'std.entry' && s.position[1] <= 2)
    .map((s) => ({ x: s.position[0], z: s.position[2], facing: s.normal }));
  if (candidates.length === 0) {
    for (const item of playableMeta.interactables) {
      if (item.kind === 'door' && item.position[1] <= 2) {
        const [wx, _wy, wz] = item.position;
        candidates.push({ x: wx, z: wz, facing: inferOutwardFacing(wx, wz, halfW, halfD) });
      }
    }
  }
  const unique: EntryApron[] = [];
  for (const c of candidates) {
    if (unique.some((u) => Math.hypot(u.x - c.x, u.z - c.z) < 1.6)) continue;
    unique.push(c);
    if (unique.length >= 3) break;
  }
  return unique;
};

const appendEntryPath = (
  group: THREE.Group,
  apron: EntryApron,
  halfW: number,
  halfD: number,
  cobbleMat: THREE.Material,
  mossMat: THREE.Material,
  disposables: (() => void)[],
): void => {
  const [dx, dz] = FACING_DELTA[apron.facing];
  const edgeDist =
    dx !== 0 ? Math.max(1.2, halfW - dx * apron.x) : Math.max(1.2, halfD - dz * apron.z);
  const pathLen = Math.min(edgeDist, 4.2);
  const mainLen = pathLen * 0.72;
  const cx = apron.x + dx * (mainLen * 0.5 + 0.25);
  const cz = apron.z + dz * (mainLen * 0.5 + 0.25);
  const isX = dx !== 0;
  addStageBox(
    group,
    isX ? mainLen : 1.7,
    0.024,
    isX ? 1.7 : mainLen,
    cx,
    -0.012,
    cz,
    cobbleMat,
    disposables,
  );
  const step1 = mainLen + 0.65;
  const step2 = mainLen + 1.25;
  if (step1 <= edgeDist) {
    addStageBox(
      group,
      isX ? 0.65 : 1.15,
      0.022,
      isX ? 1.15 : 0.65,
      apron.x + dx * step1 - dz * 0.18,
      -0.011,
      apron.z + dz * step1 + dx * 0.18,
      mossMat,
      disposables,
    );
  }
  if (step2 <= edgeDist) {
    addStageBox(
      group,
      isX ? 0.52 : 0.9,
      0.02,
      isX ? 0.9 : 0.52,
      apron.x + dx * step2 + dz * 0.22,
      -0.01,
      apron.z + dz * step2 - dx * 0.22,
      cobbleMat,
      disposables,
    );
  }
};

/**
 * Builds an observation-only voxel diorama plinth strictly at `y <= 0` using canonical engine
 * procedural terrain tile surfaces (`compileTerrainTileSurfaces`).
 */
export const createObservationDiorama = (
  size: readonly [number, number, number],
  isTree: boolean,
  playableMeta: PlayableMeta,
  twilight: boolean,
  disposables: (() => void)[],
): THREE.Group => {
  const group = new THREE.Group();
  group.name = 'ashfoxObservationDiorama';
  const tint = twilight ? '#8d9cb0' : '#ffffff';
  const margin = Math.max(2.2, Math.min(3.8, Math.max(size[0], size[2]) * 0.18));
  const topW = size[0] + margin * 2;
  const topD = size[2] + margin * 2;
  // A grass plinth blends into the canopy under studio lighting and widens its silhouette.
  const groundMat = createSurfaceMaterial(
    isTree ? 'dirt' : 'grass_top',
    topW / 2,
    topD / 2,
    tint,
    0.94,
    disposables,
  );
  const soilMat = createSurfaceMaterial('dirt', topW / 2, 1, tint, 0.96, disposables);
  const stoneMat = createSurfaceMaterial('alpine_rock', topW / 2, 1, tint, 0.92, disposables);
  const cobbleMat = createSurfaceMaterial('cobble_road', 2, 2, tint, 0.9, disposables);
  const mossMat = createSurfaceMaterial('moss', 1, 1, tint, 0.92, disposables);
  addStageBox(group, topW, 0.16, topD, 0, -0.088, 0, groundMat, disposables);
  addStageBox(group, topW - 0.5, 0.29, topD - 0.5, 0, -0.313, 0, soilMat, disposables);
  addStageBox(group, topW - 1.3, 0.39, topD - 1.3, 0, -0.653, 0, stoneMat, disposables);
  for (const apron of collectEntryAprons(size, playableMeta)) {
    appendEntryPath(group, apron, topW / 2 - 0.3, topD / 2 - 0.3, cobbleMat, mossMat, disposables);
  }
  return group;
};
