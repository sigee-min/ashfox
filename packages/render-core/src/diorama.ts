import * as THREE from 'three';

import { bakeSurfaceTexture, type StructureProduct } from '@ashfox/engine-core';
import type { SurfaceClassId } from '../../../packages/library/sdk/spec/surface';
import { bindWorldRootPom } from '../../../packages/library/sdk/three/adapters/v185';

type PlayableMeta = StructureProduct['playableMeta'];
type CardinalFacing = PlayableMeta['interactables'][number]['facing'];
const FACING_DELTA: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

const toByte = (value: number): number => Math.max(0, Math.min(255, Math.round(value * 255)));

const configureSurfaceTexture = (
  texture: THREE.DataTexture,
  colorSpace: THREE.ColorSpace,
): THREE.DataTexture => {
  texture.colorSpace = colorSpace;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
};

const buildOrmhBytes = (surface: ReturnType<typeof bakeSurfaceTexture>): Uint8Array => {
  const count = surface.size * surface.size;
  if (surface.roughness.length !== count) {
    throw new Error('Diorama surface roughness length mismatch');
  }
  const ormh = new Uint8Array(count * 4);
  const metalByte = toByte(surface.metallic);
  const invRelief = surface.reliefDepthM > 0 ? 1 / surface.reliefDepthM : 0;
  for (let i = 0; i < count; i += 1) {
    const rough = surface.roughness[i];
    if (rough === undefined || !Number.isFinite(rough)) {
      throw new Error(`Diorama surface roughness missing at texel ${i}`);
    }
    ormh[i * 4] = toByte(surface.ao[i] ?? 1);
    ormh[i * 4 + 1] = toByte(rough);
    ormh[i * 4 + 2] = metalByte;
    ormh[i * 4 + 3] = toByte(invRelief > 0 ? (surface.height[i] ?? 0) * invRelief : 0.5);
  }
  return ormh;
};

const buildSobelNormalBytes = (surface: ReturnType<typeof bakeSurfaceTexture>): Uint8Array => {
  const size = surface.size;
  const norms = new Uint8Array(size * size * 4);
  const h = surface.height;
  const at = (x: number, y: number): number =>
    h[(((y % size) + size) % size) * size + (((x % size) + size) % size)] ?? 0;
  const scale = size;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const hUL = at(x - 1, y - 1);
      const hU = at(x, y - 1);
      const hUR = at(x + 1, y - 1);
      const hL = at(x - 1, y);
      const hR = at(x + 1, y);
      const hDL = at(x - 1, y + 1);
      const hD = at(x, y + 1);
      const hDR = at(x + 1, y + 1);
      const nx = (-(hUR + 2 * hR + hDR - hUL - 2 * hL - hDL) / 8) * scale;
      const ny = ((hDL + 2 * hD + hDR - hUL - 2 * hU - hUR) / 8) * scale;
      const len = Math.hypot(nx, ny, 1);
      const idx = (y * size + x) * 4;
      norms[idx] = toByte((nx / len) * 0.5 + 0.5);
      norms[idx + 1] = toByte((ny / len) * 0.5 + 0.5);
      norms[idx + 2] = toByte((1 / len) * 0.5 + 0.5);
      norms[idx + 3] = 255;
    }
  }
  return norms;
};

const resolveDioramaSurfaceClass = (
  record: StructureProduct['surfaces'][number],
): SurfaceClassId =>
  record.value.flags.water
    ? 'glass'
    : record.value.flags.foliage
      ? 'foliage'
      : (record.value.material as SurfaceClassId);

const createSurfaceMaterial = (
  surfaces: StructureProduct['surfaces'],
  tileName: string,
  tint: string,
  disposables: (() => void)[],
): THREE.MeshStandardMaterial => {
  const record = surfaces.find((r) => r.value.tiles.includes(tileName));
  if (!record) throw new Error('Missing diorama surface ' + tileName);
  const surface = bakeSurfaceTexture(record.recipe.value, 128);
  const map = configureSurfaceTexture(
    new THREE.DataTexture(surface.rgba, surface.size, surface.size, THREE.RGBAFormat),
    THREE.SRGBColorSpace,
  );
  const roughnessMap = configureSurfaceTexture(
    new THREE.DataTexture(buildOrmhBytes(surface), surface.size, surface.size, THREE.RGBAFormat),
    THREE.NoColorSpace,
  );
  const normalMap = configureSurfaceTexture(
    new THREE.DataTexture(
      buildSobelNormalBytes(surface),
      surface.size,
      surface.size,
      THREE.RGBAFormat,
    ),
    THREE.NoColorSpace,
  );
  const mat = new THREE.MeshStandardMaterial({
    color: tint,
    map,
    roughnessMap,
    normalMap,
    roughness: 1,
    metalness: 0.02,
  });
  const pomDepthM = Math.min(0.05, Math.max(0.001, surface.reliefDepthM));
  mat.userData.pomDepthM = pomDepthM;
  mat.userData.ashfoxTerrainArray = {
    layers: [
      {
        variation: record.value.variation,
        surfaceClass: resolveDioramaSurfaceClass(record),
        borderLayer: -1,
        connectClass: 0,
        weatheringClass: 'none',
      },
    ],
    rects: [[0, 0, 1, 1]],
  };
  disposables.push(() => {
    map.dispose();
    roughnessMap.dispose();
    normalMap.dispose();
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
  const bw = Math.max(0.4, w);
  const bd = Math.max(0.4, d);
  const geometry = new THREE.BoxGeometry(bw, h, bd);
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
  const norm = geometry.getAttribute('normal') as THREE.BufferAttribute;
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute;
  const vertexCount = pos.count;
  // Write world-space metre UVs so shader-core hex lattice phase matches world terrain.
  for (let i = 0; i < vertexCount; i += 1) {
    const px = pos.getX(i) + x;
    const py = pos.getY(i) + y;
    const pz = pos.getZ(i) + z;
    const nx = Math.abs(norm.getX(i));
    const ny = Math.abs(norm.getY(i));
    const nz = Math.abs(norm.getZ(i));
    if (ny >= nx && ny >= nz) uv.setXY(i, px, pz);
    else if (nx >= nz) uv.setXY(i, norm.getX(i) >= 0 ? -pz : pz, -py);
    else uv.setXY(i, norm.getZ(i) >= 0 ? px : -px, -py);
  }
  uv.needsUpdate = true;
  geometry.setAttribute('ashfoxAtlasLayer', new THREE.Float32BufferAttribute(vertexCount, 1));
  const bounds = new Uint16Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i += 1) {
    bounds[i * 4 + 2] = 65535;
    bounds[i * 4 + 3] = 65535;
  }
  geometry.setAttribute('_pom_bounds', new THREE.Uint16BufferAttribute(bounds, 4, true));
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
 * procedural terrain tile surfaces routed through the shared world-space surface shader authority.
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
  const mat = (tile: string) => createSurfaceMaterial(surfaces, tile, tint, disposables);
  const [groundMat, soilMat, stoneMat, cobbleMat, mossMat] = [
    mat(isTree ? 'dirt' : 'grass_top'),
    mat('dirt'),
    mat('alpine_rock'),
    mat('cobble_road'),
    mat('moss'),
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
  bindWorldRootPom(group, group, { quality: 'high' });
  return group;
};
