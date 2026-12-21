/**
 * Voxel leaf-block mesher (`world_leaf_block`) and canopy skylight attenuation over the
 * canonical chunk-aligned `ChunkLeafVolume`. Emits pure 1 m whole-cell axis-aligned faces
 * with opaque-neighbor culling, deterministic one-sided ownership for internal leaf contacts
 * (including across chunk seams, zero coplanar double draw), voxel AO, canopy-attenuated sky
 * light, baked point lights, and continuous world-height-anchored wind sway.
 */
import { clamp, clamp01 } from '@ashfox/internal-contracts';
import {
  CANOPY_MAX_DEPTH,
  blendVolumeNormal,
  computeCanopyVolumeField,
  retainCanopyContact,
  type CanopyVolumeField,
} from '../../../../../../library/sdk/spec/voxelGi';
import type { SurfaceCatalog } from '../../../../compiler/surface/surfaceLookup';
import type { GltfPrimitive } from '../contract';
import {
  normalizePositionsWithBounds,
  type GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import { compileGltfPrimitive, lightBakeStream } from '../mesh/primitive';
import { linearVertexColors } from '../../../../textures/vertexColor';
import { sourceTable } from './surfaceRegistry';
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import {
  buildCoarseLeafCache,
  getLeafLocal,
  leafVoxelIndex,
  type ChunkLeafVolume,
  type CoarseLeafCache,
} from './worldLeafVolume';
import { sampleQuadLightBake, type LightBakeField } from './worldLightBake';

export interface LeafBlockMeshBuffer {
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  readonly uv1: readonly number[];
  readonly colors: readonly number[];
  readonly lightBake: readonly number[];
  readonly indices: readonly number[];
}

interface FaceDef {
  readonly normal: readonly [number, number, number];
  readonly corners: readonly [
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
  ];
  readonly uAxis: readonly [number, number, number];
  readonly vAxis: readonly [number, number, number];
}

// CCW outward winding matching right-handed glTF coordinates.
const VOXEL_FACES: readonly FaceDef[] = [
  {
    normal: [1, 0, 0],
    corners: [
      [1, 0, 1],
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
    ],
    uAxis: [0, 0, -1],
    vAxis: [0, 1, 0],
  },
  {
    normal: [-1, 0, 0],
    corners: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
    uAxis: [0, 0, 1],
    vAxis: [0, 1, 0],
  },
  {
    normal: [0, 1, 0],
    corners: [
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
      [0, 1, 0],
    ],
    uAxis: [1, 0, 0],
    vAxis: [0, 0, -1],
  },
  {
    normal: [0, -1, 0],
    corners: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
    uAxis: [1, 0, 0],
    vAxis: [0, 0, 1],
  },
  {
    normal: [0, 0, 1],
    corners: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
    uAxis: [1, 0, 0],
    vAxis: [0, 1, 0],
  },
  {
    normal: [0, 0, -1],
    corners: [
      [1, 0, 0],
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ],
    uAxis: [-1, 0, 0],
    vAxis: [0, 1, 0],
  },
];

// Balanced voxel AO curve so inner crown leaves stay rich shaded green through cutout pores.
const LEAF_AO_CURVE = [1.0, 0.8, 0.62, 0.44] as const;
const CORNER_SIGNS: readonly (readonly [number, number])[] = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, 1],
];

const hasCoarseLeafCell = (
  lv: ChunkLeafVolume,
  factor: number,
  cx: number,
  ly: number,
  cz: number,
): boolean => {
  const x0 = Math.max(0, cx * factor);
  const x1 = Math.min(lv.n, x0 + factor);
  const z0 = Math.max(0, cz * factor);
  const z1 = Math.min(lv.n, z0 + factor);
  const y0 = Math.max(0, ly * factor);
  const y1 = Math.min(lv.height, y0 + factor);
  for (let z = z0; z < z1; z += 1) {
    for (let x = x0; x < x1; x += 1) {
      for (let y = y0; y < y1; y += 1) {
        if (getLeafLocal(lv, x, y, z) > 0) return true;
      }
    }
  }
  return false;
};

/** Every catalog bark layer: canopy shade passes down through trunks and limbs. */
const attenuateSkyColumn = (
  wood: ReadonlySet<number>,
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  base: number,
  factor: number,
  cx: number,
  cz: number,
): void => {
  let shadeDrop = 0;
  for (let ly = vol.height - 1; ly >= 0; ly -= 1) {
    const idx = base + ly;
    if (factor > 1 ? hasCoarseLeafCell(lv, factor, cx, ly, cz) : lv.cells[idx]! > 0) {
      shadeDrop = Math.min(108, shadeDrop + 32);
      continue;
    }
    const solidCode = vol.layers[idx]!;
    if (solidCode !== 0 && !wood.has(solidCode - 1)) {
      shadeDrop = 0;
      continue;
    }
    if (shadeDrop <= 0 || solidCode !== 0) continue;
    const cur = vol.skyLight[idx]!;
    if (cur > 96) vol.skyLight[idx] = Math.min(cur, Math.max(96, cur - shadeDrop));
  }
};

/**
 * Attenuates `vol.skyLight` beneath leaf columns BEFORE terrain lighting bakes so forest floors
 * receive genuine dappled canopy shade without brightening caves or bleeding through ground.
 */
export const attenuateSkyLightUnderLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  factor = 1,
): void => {
  if (lv.count === 0) return;
  const wood = vol.surface.bark;
  if (factor > 1) {
    for (let cz = 0; cz < vol.n; cz += 1) {
      for (let cx = 0; cx < vol.n; cx += 1) {
        const base = ((cz + 1) * vol.stride + (cx + 1)) * vol.height;
        attenuateSkyColumn(wood, vol, lv, base, factor, cx, cz);
      }
    }
    return;
  }
  const s = vol.stride;
  for (let pz = 0; pz < s; pz += 1) {
    for (let px = 0; px < s; px += 1) {
      attenuateSkyColumn(wood, vol, lv, leafVoxelIndex(lv, px, 0, pz), 1, 0, 0);
    }
  }
};

// Minimal epsilon keeps full edge-to-edge porous tiles while staying strictly inside each slot
// after uint16 UV quantization and floor(u * cols) slot remapping.
const LEAF_TILE_UV_INSET = 0.005;

type TileRect = readonly [number, number, number, number];

const buildTileRectResolver = (catalog: SurfaceCatalog) => {
  const table = sourceTable(catalog);
  const { cols, rows } = table.draftSpec;
  const cache = new Map<number, TileRect | null>();
  return (code: number): TileRect | null => {
    const hit = cache.get(code);
    if (hit !== undefined) return hit;
    const slot = table.leaves.slots[code - 1];
    if (slot === undefined) {
      cache.set(code, null);
      return null;
    }
    const [x, y] = [slot % cols, Math.floor(slot / cols)];
    const rect: TileRect = [
      (x + LEAF_TILE_UV_INSET) / cols,
      (y + LEAF_TILE_UV_INSET) / rows,
      (x + 1 - LEAF_TILE_UV_INSET) / cols,
      (y + 1 - LEAF_TILE_UV_INSET) / rows,
    ];
    cache.set(code, rect);
    return rect;
  };
};

interface LeafCtx {
  readonly vol: ChunkVoxelVolume;
  readonly lv: ChunkLeafVolume;
  readonly cache: CoarseLeafCache;
  readonly canopy: CanopyVolumeField;
  readonly padOrigin: readonly [number, number, number];
  readonly factor: number;
  readonly light?: LightBakeField;
  readonly isSolid: (cx: number, ly: number, cz: number) => boolean;
  readonly isLeaf: (cx: number, ly: number, cz: number) => boolean;
  readonly out: { [K in keyof LeafBlockMeshBuffer]: number[] };
  readonly faceCorners: number[];
  readonly aos: [number, number, number, number];
}

const samplePositionsLight = (st: LeafCtx, baseVert: number, normal: FaceDef['normal']): void => {
  if (!st.light) return;
  for (let i = 0; i < 4; i += 1) {
    const o = (baseVert + i) * 3;
    st.faceCorners[i * 3] = st.out.positions[o]!;
    st.faceCorners[i * 3 + 1] = st.out.positions[o + 1]!;
    st.faceCorners[i * 3 + 2] = st.out.positions[o + 2]!;
  }
  sampleQuadLightBake(st.light, st.faceCorners, normal, st.out.lightBake);
};

const vertexAo = (
  isSolid: LeafCtx['isSolid'],
  fx: number,
  fy: number,
  fz: number,
  face: FaceDef,
  ci: number,
): number => {
  const [su, sv] = CORNER_SIGNS[ci]!;
  const [ux, uy, uz] = [face.uAxis[0] * su, face.uAxis[1] * su, face.uAxis[2] * su];
  const [vx, vy, vz] = [face.vAxis[0] * sv, face.vAxis[1] * sv, face.vAxis[2] * sv];
  const s1 = isSolid(fx + ux, fy + uy, fz + uz) ? 1 : 0;
  const s2 = isSolid(fx + vx, fy + vy, fz + vz) ? 1 : 0;
  const c = s1 && s2 ? 1 : isSolid(fx + ux + vx, fy + uy + vy, fz + uz + vz) ? 1 : 0;
  return LEAF_AO_CURVE[s1 + s2 + c]!;
};

const makeIsLeaf = (lv: ChunkLeafVolume, c: CoarseLeafCache) => {
  const { packed, stride, height, threshold } = c;
  return (cx: number, ly: number, cz: number): boolean => {
    if (!packed) return getLeafLocal(lv, cx, ly, cz) > 0;
    const [px, pz] = [cx + 1, cz + 1];
    if (px < 0 || px >= stride || pz < 0 || pz >= stride || ly < 0 || ly >= height) return false;
    return packed[(pz * stride + px) * height + ly]! >>> 16 >= threshold;
  };
};

const sampleSky = (vol: ChunkVoxelVolume, cx: number, ly: number, cz: number): number => {
  const [sx, sz, sy] = [
    clamp(cx + 1, 0, vol.stride - 1),
    clamp(cz + 1, 0, vol.stride - 1),
    clamp(ly, 0, vol.height - 1),
  ];
  return Math.max(0.28, vol.skyLight[(sz * vol.stride + sx) * vol.height + sy]! / 255);
};

/** Resolves one canonical groundY per shared leaf corner from its 8 incident occupied cells. */
const resolveCornerBaseY = (
  lv: ChunkLeafVolume,
  cache: CoarseLeafCache,
  vx: number,
  vy: number,
  vz: number,
): number => {
  const { packed, stride, height, threshold, baseY: coarseBaseY } = cache;
  let maxBaseY = -Infinity;
  for (let i = 0; i < 8; i += 1) {
    const px = vx + (i & 1);
    const ly = vy - 1 + ((i >> 1) & 1);
    const pz = vz + (i >> 2);
    if (px < 0 || px >= stride || pz < 0 || pz >= stride || ly < 0 || ly >= height) continue;
    const idx = packed ? (pz * stride + px) * height + ly : leafVoxelIndex(lv, px, ly, pz);
    const occupied = packed ? packed[idx]! >>> 16 >= threshold : lv.cells[idx]! > 0;
    if (!occupied) continue;
    const by = packed ? coarseBaseY![idx]! : lv.baseY[idx]!;
    if (by > maxBaseY) maxBaseY = by;
  }
  return maxBaseY;
};

export interface LeafNeighborRegion {
  readonly vol: ChunkVoxelVolume;
  readonly lv: ChunkLeafVolume;
}

const CANOPY_HALO_PAD = CANOPY_MAX_DEPTH + 1;
const CELL_KNOWN = 1;
const CELL_LEAF = 2;
const CELL_SOLID = 4;

const cellFlagsOf = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  cx: number,
  ly: number,
  cz: number,
): number => {
  if (ly < 0) return CELL_KNOWN | CELL_SOLID;
  if (ly >= vol.height) return CELL_KNOWN;
  return (
    CELL_KNOWN |
    (getLeafLocal(lv, cx, ly, cz) > 0 ? CELL_LEAF : 0) |
    (getLayerLocal(vol, cx, ly, cz) >= 0 ? CELL_SOLID : 0)
  );
};

const sampleNeighborFlags = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  neighbors: readonly (LeafNeighborRegion | null)[] | undefined,
  cx: number,
  ly: number,
  cz: number,
): number => {
  const dx = cx < 0 ? -1 : cx >= vol.n ? 1 : 0;
  const dz = cz < 0 ? -1 : cz >= vol.n ? 1 : 0;
  if (dx === 0 && dz === 0) return cellFlagsOf(vol, lv, cx, ly, cz);
  const tile = neighbors?.[(dz + 1) * 3 + dx + 1];
  if (tile) {
    const [nx, nz] = [cx - dx * vol.n, cz - dz * vol.n];
    if (nx < 0 || nx >= tile.vol.n || nz < 0 || nz >= tile.vol.n) return 0;
    const nLy = Math.round((vol.minY + ly * vol.stepY - tile.vol.minY) / tile.vol.stepY);
    return cellFlagsOf(tile.vol, tile.lv, nx, nLy, nz);
  }
  // Without a neighbour tile, only the volume's own 1-cell halo carries real occupancy.
  return cx < -1 || cx > vol.n || cz < -1 || cz > vol.n ? 0 : cellFlagsOf(vol, lv, cx, ly, cz);
};

const buildLod0Canopy = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  bounds: readonly number[],
  neighbors: readonly (LeafNeighborRegion | null)[] | undefined,
): {
  readonly canopy: CanopyVolumeField;
  readonly padOrigin: readonly [number, number, number];
} => {
  const [minX, maxX, minY, maxY, minZ, maxZ] = [
    bounds[0]!,
    bounds[1]!,
    bounds[2]!,
    bounds[3]!,
    bounds[4]!,
    bounds[5]!,
  ];
  const [padX0, padX1] = [minX - CANOPY_HALO_PAD, maxX + CANOPY_HALO_PAD];
  const [padY0, padY1] = [
    Math.max(0, minY - CANOPY_HALO_PAD),
    Math.min(vol.height, maxY + CANOPY_HALO_PAD),
  ];
  const [padZ0, padZ1] = [minZ - CANOPY_HALO_PAD, maxZ + CANOPY_HALO_PAD];
  const [sx, sy, sz] = [padX1 - padX0 + 1, padY1 - padY0 + 1, padZ1 - padZ0 + 1];
  const flags = new Uint8Array(sx * sy * sz);
  for (let pz = 0; pz < sz; pz += 1) {
    const cz = padZ0 + pz;
    for (let px = 0; px < sx; px += 1) {
      const cx = padX0 + px;
      const col = (pz * sx + px) * sy;
      for (let py = 0; py < sy; py += 1) {
        flags[col + py] = sampleNeighborFlags(vol, lv, neighbors, cx, padY0 + py, cz);
      }
    }
  }
  const idx = (px: number, py: number, pz: number): number => (pz * sx + px) * sy + py;
  const canopy = computeCanopyVolumeField(
    sx,
    sy,
    sz,
    (px, py, pz) => (flags[idx(px, py, pz)]! & CELL_LEAF) !== 0,
    (px, py, pz) => (flags[idx(px, py, pz)]! & CELL_SOLID) !== 0,
    true,
    (px, py, pz) => (flags[idx(px, py, pz)]! & CELL_KNOWN) !== 0,
  );
  return { canopy, padOrigin: [padX0, padY0, padZ0] };
};

const pushLeafFace = (
  st: LeafCtx,
  cx: number,
  ly: number,
  cz: number,
  rect: TileRect,
  face: FaceDef,
): void => {
  const { vol, lv, canopy, out, aos, isSolid, isLeaf } = st;
  const [nx, ny, nz] = [cx + face.normal[0], ly + face.normal[1], cz + face.normal[2]];
  if (ny >= 0 && isSolid(nx, ny, nz)) return;
  const leafNeighbor = ny >= 0 && isLeaf(nx, ny, nz);
  const [poX, poY, poZ] = st.padOrigin;
  const cIdx = ((cz - poZ) * canopy.strideX + cx - poX) * canopy.height + ly - poY;
  const nIdx = leafNeighbor
    ? ((nz - poZ) * canopy.strideX + nx - poX) * canopy.height + ny - poY
    : cIdx;
  if (leafNeighbor) {
    // At coarse LOD1/LOD2, cull internal leaf contacts inside 2 m / 4 m blocks to stay under chunk
    // GLB caps. At LOD0, emit each retained shell layer (1 and 2) once in the positive direction.
    if (st.factor > 1 || face.normal[0] + face.normal[1] + face.normal[2] < 0) return;
    if (!retainCanopyContact(canopy.depth[cIdx]!, canopy.depth[nIdx]!)) return;
  }
  const sky = leafNeighbor
    ? 0.5 * (sampleSky(vol, cx, ly, cz) + sampleSky(vol, nx, ny, nz))
    : sampleSky(vol, nx, ny, nz);
  const interiorAo = leafNeighbor
    ? 0.5 * (canopy.interiorAo[cIdx]! + canopy.interiorAo[nIdx]!)
    : canopy.interiorAo[cIdx]!;
  const blendedN = leafNeighbor
    ? face.normal
    : blendVolumeNormal(face.normal, [
        canopy.normals[cIdx * 3]!,
        canopy.normals[cIdx * 3 + 1]!,
        canopy.normals[cIdx * 3 + 2]!,
      ]);
  const [x0, y0, z0] = [
    vol.originX + cx * vol.stepM,
    vol.minY + ly * vol.stepY,
    vol.originZ + cz * vol.stepM,
  ];
  const baseVert = out.positions.length / 3;
  for (let ci = 0; ci < 4; ci += 1) {
    const c = face.corners[ci]!;
    const [wx, wy, wz] = [x0 + c[0] * vol.stepM, y0 + c[1] * vol.stepY, z0 + c[2] * vol.stepM];
    out.positions.push(wx, wy, wz);
    out.normals.push(blendedN[0], blendedN[1], blendedN[2]);
    const ao = vertexAo(isSolid, nx, ny, nz, face, ci);
    aos[ci] = ao;
    const shade = ao * sky * interiorAo;
    out.colors.push(shade, shade, shade, 1);
    const baseY = resolveCornerBaseY(lv, st.cache, cx + c[0], ly + c[1], cz + c[2]);
    out.uv1.push(0, clamp01(Math.max(0.25, wy - baseY) / 10) * 0.55);
  }
  out.uvs.push(rect[0], rect[3], rect[2], rect[3], rect[2], rect[1], rect[0], rect[1]);
  samplePositionsLight(st, baseVert, face.normal);
  const flip = aos[0] + aos[2] > aos[1] + aos[3];
  const [i0, i1, i2, i3] = flip
    ? [baseVert, baseVert + 1, baseVert + 2, baseVert + 3]
    : [baseVert + 1, baseVert + 2, baseVert + 3, baseVert];
  out.indices.push(i0, i1, i2, i0, i2, i3);
};

const emitLeafColumn = (
  st: LeafCtx,
  lv: ChunkLeafVolume,
  rectOf: (code: number) => TileRect | null,
  cx: number,
  cz: number,
  iy0: number,
  iy1: number,
): void => {
  const { packed, stride, height, threshold } = st.cache;
  const col = packed
    ? ((cz + 1) * stride + cx + 1) * height
    : leafVoxelIndex(lv, cx + 1, 0, cz + 1);
  for (let ly = iy0; ly <= iy1; ly += 1) {
    const idx = col + ly;
    const raw = packed ? packed[idx]! : lv.cells[idx]!;
    const code = packed ? (raw >>> 16 >= threshold ? raw & 0xffff : 0) : raw;
    if (code <= 0) continue;
    const rect = rectOf(code);
    if (!rect) continue;
    for (let fi = 0; fi < 6; fi += 1) pushLeafFace(st, cx, ly, cz, rect, VOXEL_FACES[fi]!);
  }
};

/**
 * Emits pure axis-aligned whole-cell leaf faces from `lv` for LOD0/LOD1/LOD2 with opaque-neighbor
 * culling, deterministic one-sided internal leaf contacts across chunk seams, outward canopy
 * volume normals, interior depth AO, canopy-attenuated sky light, baked point lighting, and
 * continuous height-anchored sway attributes.
 */
export const emitWorldLeafBlocks = (
  catalog: SurfaceCatalog,
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume | null | undefined,
  factor = 1,
  light?: LightBakeField,
  neighbors?: readonly (LeafNeighborRegion | null)[],
): LeafBlockMeshBuffer | null => {
  if (!lv || lv.count === 0) return null;
  const neighborLeaves =
    factor > 1 && neighbors ? neighbors.map((tile) => tile?.lv ?? null) : undefined;
  const cache = buildCoarseLeafCache(lv, factor, vol.n, vol.height, neighborLeaves);
  if (!cache) return null;
  const { bounds: b, stride, height, threshold, packed } = cache;
  const [minX, maxX, minY, maxY, minZ, maxZ] = [b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!];
  let canopy: CanopyVolumeField;
  let padOrigin: readonly [number, number, number];
  if (packed) {
    const [padX0, padX1] = [Math.max(-1, minX - 1), Math.min(vol.n, maxX + 1)];
    const [padY0, padY1] = [Math.max(0, minY - 1), Math.min(vol.height - 1, maxY + 1)];
    const [padZ0, padZ1] = [Math.max(-1, minZ - 1), Math.min(vol.n, maxZ + 1)];
    canopy = computeCanopyVolumeField(
      padX1 - padX0 + 1,
      padY1 - padY0 + 1,
      padZ1 - padZ0 + 1,
      (px, py, pz) =>
        packed[((padZ0 + pz + 1) * stride + padX0 + px + 1) * height + padY0 + py]! >>> 16 >=
        threshold,
      (px, py, pz) => getLayerLocal(vol, padX0 + px, padY0 + py, padZ0 + pz) >= 0,
      true,
    );
    padOrigin = [padX0, padY0, padZ0];
  } else {
    const built = buildLod0Canopy(vol, lv, b, neighbors);
    canopy = built.canopy;
    padOrigin = built.padOrigin;
  }
  const isSolid = (cx: number, ly: number, cz: number): boolean =>
    getLayerLocal(vol, cx, ly, cz) >= 0;
  const isLeaf = makeIsLeaf(lv, cache);
  const st: LeafCtx = {
    vol,
    lv,
    cache,
    canopy,
    padOrigin,
    factor,
    light,
    isSolid,
    isLeaf,
    out: { positions: [], normals: [], uvs: [], uv1: [], colors: [], lightBake: [], indices: [] },
    faceCorners: new Array<number>(12),
    aos: [1, 1, 1, 1],
  };
  const rectOf = buildTileRectResolver(catalog);
  const [iz0, iz1] = [Math.max(0, minZ), Math.min(vol.n - 1, maxZ)];
  const [ix0, ix1] = [Math.max(0, minX), Math.min(vol.n - 1, maxX)];
  const [iy0, iy1] = [Math.max(0, minY), Math.min(vol.height - 1, maxY)];
  for (let cz = iz0; cz <= iz1; cz += 1) {
    for (let cx = ix0; cx <= ix1; cx += 1) emitLeafColumn(st, lv, rectOf, cx, cz, iy0, iy1);
  }
  return st.out.indices.length === 0 ? null : st.out;
};

/** Compiles quantized voxel leaf-block geometry within `bounds`. */
export const compileLeafBlocksPrimitive = (
  writer: GltfBinaryWriter,
  buf: LeafBlockMeshBuffer,
  bounds: PositionBounds,
  materialIdx: number,
): GltfPrimitive =>
  compileGltfPrimitive(
    writer,
    normalizePositionsWithBounds(buf.positions, bounds),
    buf.normals,
    buf.uvs,
    undefined,
    materialIdx,
    buf.indices,
    linearVertexColors(buf.colors, 4),
    undefined,
    buf.uv1,
    undefined,
    undefined,
    undefined,
    undefined,
    lightBakeStream(buf.lightBake, buf.positions.length / 3),
  );
