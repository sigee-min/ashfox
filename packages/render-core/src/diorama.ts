import * as THREE from 'three';

import { bakeSurfaceTexture, type StructureProduct } from '@ashfox/engine-core';

type PlayableMeta = StructureProduct['playableMeta'];
type CardinalFacing = PlayableMeta['interactables'][number]['facing'];
const FACING_DELTA: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

const createSurfaceMaterial = (
  surfaces: StructureProduct['surfaces'],
  tileName: string,
  repeatX: number,
  repeatZ: number,
  tint: string,
  roughness: number,
  disposables: (() => void)[],
): THREE.MeshStandardMaterial => {
  const record = surfaces.find((r) => r.value.tiles.includes(tileName));
  if (!record) throw new Error('Missing diorama surface ' + tileName);
  const surface = bakeSurfaceTexture(record.recipe.value, 128);
  const map = new THREE.DataTexture(surface.rgba, surface.size, surface.size, THREE.RGBAFormat);
  map.colorSpace = THREE.SRGBColorSpace;
  map.magFilter = map.minFilter = THREE.NearestFilter;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(Math.max(1, Math.round(repeatX)), Math.max(1, Math.round(repeatZ)));
  map.needsUpdate = true;
  const mat = new THREE.MeshStandardMaterial({ color: tint, map, roughness, metalness: 0.02 });
  disposables.push(() => {
    map.dispose();
    mat.dispose();
  });
  return mat;
};

const addStageBox = (
  group: THREE.Group,
  [w, h, d]: readonly [number, number, number],
  [x, y, z]: readonly [number, number, number],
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

const collectEntryAprons = (
  [w, , d]: readonly [number, number, number],
  playableMeta: PlayableMeta,
) => {
  const [halfW, halfD] = [w / 2, d / 2];
  const candidates = playableMeta.sockets
    .filter((s) => s.schema === 'std.entry' && s.position[1] <= 2)
    .map((s) => ({ x: s.position[0], z: s.position[2], facing: s.normal }));
  if (candidates.length === 0) {
    for (const item of playableMeta.interactables) {
      if (item.kind !== 'door' || item.position[1] > 2) continue;
      const [wx, , wz] = item.position;
      const facing: CardinalFacing =
        Math.abs(wx) / Math.max(1, halfW) > Math.abs(wz) / Math.max(1, halfD)
          ? wx >= 0
            ? 'east'
            : 'west'
          : wz >= 0
            ? 'south'
            : 'north';
      candidates.push({ x: wx, z: wz, facing });
    }
  }
  const aprons: { x: number; z: number; facing: CardinalFacing }[] = [];
  for (const c of candidates) {
    if (aprons.some((u) => Math.hypot(u.x - c.x, u.z - c.z) < 1.6)) continue;
    aprons.push(c);
    if (aprons.length >= 3) break;
  }
  return aprons;
};

/**
 * Builds an observation-only voxel diorama plinth strictly at `y <= 0` using canonical engine
 * procedural terrain tile surfaces (`bakeSurfaceTexture`).
 */
export const createObservationDiorama = (
  surfaces: StructureProduct['surfaces'],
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
  const [topW, topD] = [size[0] + margin * 2, size[2] + margin * 2];
  // A grass plinth blends into the canopy under studio lighting and widens its silhouette.
  const mat = (tile: string, rx: number, rz: number, rough: number) =>
    createSurfaceMaterial(surfaces, tile, rx, rz, tint, rough, disposables);
  const [groundMat, soilMat, stoneMat, cobbleMat, mossMat] = [
    mat(isTree ? 'dirt' : 'grass_top', topW / 2, topD / 2, 0.94),
    mat('dirt', topW / 2, 1, 0.96),
    mat('alpine_rock', topW / 2, 1, 0.92),
    mat('cobble_road', 2, 2, 0.9),
    mat('moss', 1, 1, 0.92),
  ];
  addStageBox(group, [topW, 0.16, topD], [0, -0.088, 0], groundMat, disposables);
  addStageBox(group, [topW - 0.5, 0.29, topD - 0.5], [0, -0.313, 0], soilMat, disposables);
  addStageBox(group, [topW - 1.3, 0.39, topD - 1.3], [0, -0.653, 0], stoneMat, disposables);
  const [limW, limD] = [topW / 2 - 0.3, topD / 2 - 0.3];
  for (const apron of collectEntryAprons(size, playableMeta)) {
    const [dx, dz] = FACING_DELTA[apron.facing];
    const isX = dx !== 0;
    const edgeDist = isX ? Math.max(1.2, limW - dx * apron.x) : Math.max(1.2, limD - dz * apron.z);
    const mainLen = Math.min(edgeDist, 4.2) * 0.72;
    const slabs: readonly (readonly [number, number, number, number, number, THREE.Material])[] = [
      [mainLen * 0.5 + 0.25, 0, mainLen, 1.7, 0.024, cobbleMat],
      [mainLen + 0.65, -0.18, 0.65, 1.15, 0.022, mossMat],
      [mainLen + 1.25, 0.22, 0.52, 0.9, 0.02, cobbleMat],
    ];
    for (const [fwd, side, along, across, h, material] of slabs) {
      if (fwd > mainLen && fwd > edgeDist) continue;
      addStageBox(
        group,
        [isX ? along : across, h, isX ? across : along],
        [apron.x + dx * fwd + dz * side, -h / 2, apron.z + dz * fwd - dx * side],
        material,
        disposables,
      );
    }
  }
  return group;
};
