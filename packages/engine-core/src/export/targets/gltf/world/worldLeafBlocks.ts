/**
 * Voxel leaf-block mesher (`world_leaf_block`) and canopy skylight attenuation over the
 * canonical chunk-aligned `ChunkLeafVolume`. Emits real exposed axis-aligned voxel faces
 * with internal-face culling across chunk borders, voxel AO, canopy-attenuated sky light,
 * baked point lights, and continuous world-height-anchored wind sway (zero cards or lobes).
 */
import { clamp, clamp01 } from '@ashfox/internal-contracts';
import {
  CANOPY_FRINGE_SPEC,
  blendVolumeNormal,
  computeCanopyVolumeField,
  shouldEmitFaceFringe,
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
import { computeOrthogonalTangents } from '../mesh/tangent';
import { linearVertexColors } from '../../../../textures/vertexColor';
import { sourceTable } from './surfaceRegistry';
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { getLeafLocal, leafVoxelIndex, type ChunkLeafVolume } from './worldLeafVolume';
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

// Softened voxel AO curve so leaf crowns keep lush interior depth without turning black.
const LEAF_AO_CURVE = [1.0, 0.86, 0.72, 0.58] as const;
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

const sampleCoarseLeaf = (
  lv: ChunkLeafVolume,
  cx: number,
  ly: number,
  cz: number,
  factor: number,
): { readonly code: number; readonly baseY: number } => {
  if (factor <= 1) {
    const code = getLeafLocal(lv, cx, ly, cz);
    if (code <= 0) return { code: 0, baseY: 0 };
    const idx = leafVoxelIndex(lv, cx + 1, ly, cz + 1);
    return { code, baseY: lv.baseY[idx]! };
  }
  const x0 = cx * factor;
  const y0 = ly * factor;
  const z0 = cz * factor;
  const threshold = factor >= 4 ? Math.ceil(factor * factor * 0.4) : 2;
  let count = 0;
  let pick = 0;
  let pickBase = 0;
  for (let dz = 0; dz < factor; dz += 1) {
    const lz = z0 + dz;
    if (lz < -1 || lz > lv.n) continue;
    for (let dx = 0; dx < factor; dx += 1) {
      const lx = x0 + dx;
      if (lx < -1 || lx > lv.n) continue;
      for (let dy = 0; dy < factor; dy += 1) {
        const y = y0 + dy;
        if (y < 0 || y >= lv.height) continue;
        const c = getLeafLocal(lv, lx, y, lz);
        if (c <= 0) continue;
        count += 1;
        if (pick === 0) {
          pick = c;
          pickBase = lv.baseY[leafVoxelIndex(lv, lx + 1, y, lz + 1)]!;
        }
      }
    }
  }
  return count >= threshold ? { code: pick, baseY: pickBase } : { code: 0, baseY: 0 };
};

const isOpaqueSolid = (vol: ChunkVoxelVolume, cx: number, ly: number, cz: number): boolean =>
  getLayerLocal(vol, cx, ly, cz) >= 0;

const isLeafOrOpaque = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  cx: number,
  ly: number,
  cz: number,
  factor: number,
): boolean => isOpaqueSolid(vol, cx, ly, cz) || sampleCoarseLeaf(lv, cx, ly, cz, factor).code > 0;

// Crop inside leaf_cluster's transparent card margin (6.5%+) so voxel faces meet cleanly with zero wireframe gaps.
const LEAF_TILE_UV_INSET = 0.18;

const buildTileRectResolver = (catalog: SurfaceCatalog) => {
  const table = sourceTable(catalog);
  const { cols, rows } = table.draftSpec;
  const inset = LEAF_TILE_UV_INSET;
  const cache = new Map<number, readonly [number, number, number, number] | null>();
  return (code: number): readonly [number, number, number, number] | null => {
    const hit = cache.get(code);
    if (hit !== undefined) return hit;
    const slot = table.leaves.slots[code - 1];
    if (slot === undefined) {
      cache.set(code, null);
      return null;
    }
    const x = slot % cols;
    const y = Math.floor(slot / cols);
    const rect: readonly [number, number, number, number] = [
      (x + inset) / cols,
      (y + inset) / rows,
      (x + 1 - inset) / cols,
      (y + 1 - inset) / rows,
    ];
    cache.set(code, rect);
    return rect;
  };
};

const vertexAoFactor = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  fx: number,
  fy: number,
  fz: number,
  face: FaceDef,
  cornerIdx: number,
  factor: number,
): number => {
  const [su, sv] = CORNER_SIGNS[cornerIdx]!;
  const ux = face.uAxis[0] * su;
  const uy = face.uAxis[1] * su;
  const uz = face.uAxis[2] * su;
  const vx = face.vAxis[0] * sv;
  const vy = face.vAxis[1] * sv;
  const vz = face.vAxis[2] * sv;
  const s1 = isLeafOrOpaque(vol, lv, fx + ux, fy + uy, fz + uz, factor) ? 1 : 0;
  const s2 = isLeafOrOpaque(vol, lv, fx + vx, fy + vy, fz + vz, factor) ? 1 : 0;
  const c =
    s1 && s2
      ? 1
      : isLeafOrOpaque(vol, lv, fx + ux + vx, fy + uy + vy, fz + uz + vz, factor)
        ? 1
        : 0;
  return LEAF_AO_CURVE[s1 + s2 + c]!;
};

interface LeafEmitState {
  readonly vol: ChunkVoxelVolume;
  readonly lv: ChunkLeafVolume;
  readonly factor: number;
  readonly light?: LightBakeField;
  readonly canopy: CanopyVolumeField | null;
  readonly canopyOriginX: number;
  readonly canopyOriginY: number;
  readonly canopyOriginZ: number;
  readonly fringeEnabled: boolean;
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: number[];
  readonly lightBake: number[];
  readonly indices: number[];
  readonly faceCorners: number[];
  readonly aos: [number, number, number, number];
}

const leafBoundingBox = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  factor: number,
): readonly [number, number, number, number, number, number] | null => {
  const nX = Math.max(1, Math.floor(vol.n / factor));
  const nY = Math.max(1, Math.floor(vol.height / factor));
  let [minX, maxX, minY, maxY, minZ, maxZ] = [nX + 1, -2, nY, -1, nX + 1, -2];
  for (let cz = -1; cz <= nX; cz += 1) {
    for (let cx = -1; cx <= nX; cx += 1) {
      for (let ly = 0; ly < nY; ly += 1) {
        if (sampleCoarseLeaf(lv, cx, ly, cz, factor).code <= 0) continue;
        minX = Math.min(minX, cx);
        maxX = Math.max(maxX, cx);
        minY = Math.min(minY, ly);
        maxY = Math.max(maxY, ly);
        minZ = Math.min(minZ, cz);
        maxZ = Math.max(maxZ, cz);
      }
    }
  }
  return maxX < minX || maxY < minY || maxZ < minZ ? null : [minX, maxX, minY, maxY, minZ, maxZ];
};

const buildCanopyField = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  factor: number,
): {
  readonly field: CanopyVolumeField | null;
  readonly ox: number;
  readonly oy: number;
  readonly oz: number;
} => {
  const bounds = leafBoundingBox(vol, lv, factor);
  if (!bounds) return { field: null, ox: 0, oy: 0, oz: 0 };
  const [minX, maxX, minY, maxY, minZ, maxZ] = bounds;
  const field = computeCanopyVolumeField(
    maxX - minX + 1,
    maxY - minY + 1,
    maxZ - minZ + 1,
    (px, py, pz) => sampleCoarseLeaf(lv, minX + px, minY + py, minZ + pz, factor).code > 0,
    (px, py, pz) => isOpaqueSolid(vol, minX + px, minY + py, minZ + pz),
  );
  return { field, ox: minX, oy: minY, oz: minZ };
};

const emitLeafFringeQuad = (
  st: LeafEmitState,
  cx: number,
  ly: number,
  cz: number,
  x0: number,
  y0: number,
  z0: number,
  rect: readonly [number, number, number, number],
  face: FaceDef,
  blendedN: readonly [number, number, number],
  shade: number,
  h: number,
): void => {
  const { vol } = st;
  const [fnx, fny, fnz] = face.normal;
  // Deterministic selective fringe on exposed horizontal/upper outer faces (zero cross-chunk drift).
  if (fny < 0) return;
  const hash =
    Math.abs(
      Math.imul(cx + 37, 73856093) ^ Math.imul(ly + 11, 19349663) ^ Math.imul(cz + 53, 83492791),
    ) & 3;
  if (hash !== 0) return;
  const inset = CANOPY_FRINGE_SPEC.inset;
  const reach = CANOPY_FRINGE_SPEC.reach;
  const droop = CANOPY_FRINGE_SPEC.droop;
  const baseVert = st.positions.length / 3;
  const sx = vol.stepM;
  const sy = vol.stepY;
  // Anchor strictly along one face edge so the fringe never floats or detaches on chunk unload.
  const c0 = face.corners[2]!;
  const c1 = face.corners[3]!;
  const p0x = x0 + (c0[0] + (c1[0] - c0[0]) * inset) * sx;
  const p0y = y0 + (c0[1] + (c1[1] - c0[1]) * inset) * sy;
  const p0z = z0 + (c0[2] + (c1[2] - c0[2]) * inset) * sx;
  const p1x = x0 + (c1[0] + (c0[0] - c1[0]) * inset) * sx;
  const p1y = y0 + (c1[1] + (c0[1] - c1[1]) * inset) * sy;
  const p1z = z0 + (c1[2] + (c0[2] - c1[2]) * inset) * sx;
  const ox = fnx * reach * sx;
  const oy = (fny * reach - droop) * sy;
  const oz = fnz * reach * sx;
  st.positions.push(
    p0x,
    p0y,
    p0z,
    p1x,
    p1y,
    p1z,
    p1x + ox,
    p1y + oy,
    p1z + oz,
    p0x + ox,
    p0y + oy,
    p0z + oz,
  );
  for (let i = 0; i < 4; i += 1) {
    st.normals.push(blendedN[0], blendedN[1], blendedN[2]);
    st.colors.push(shade, shade, shade, 1);
    st.uv1.push(Math.round(h * 64), clamp01(h / 10) * 0.55);
  }
  st.uvs.push(rect[0], rect[1], rect[2], rect[1], rect[2], rect[3], rect[0], rect[3]);
  if (st.light) {
    for (let i = 0; i < 4; i += 1) {
      st.faceCorners[i * 3] = st.positions[(baseVert + i) * 3]!;
      st.faceCorners[i * 3 + 1] = st.positions[(baseVert + i) * 3 + 1]!;
      st.faceCorners[i * 3 + 2] = st.positions[(baseVert + i) * 3 + 2]!;
    }
    sampleQuadLightBake(st.light, st.faceCorners, face.normal, st.lightBake);
  }
  st.indices.push(baseVert, baseVert + 1, baseVert + 2, baseVert, baseVert + 2, baseVert + 3);
};

const emitLeafFaceQuad = (
  st: LeafEmitState,
  cx: number,
  ly: number,
  cz: number,
  baseY: number,
  rect: readonly [number, number, number, number],
  face: FaceDef,
): void => {
  const { vol, lv, factor, light, canopy, faceCorners, aos } = st;
  const nx = cx + face.normal[0];
  const ny = ly + face.normal[1];
  const nz = cz + face.normal[2];
  if (ny >= 0 && isLeafOrOpaque(vol, lv, nx, ny, nz, factor)) return;
  const sx = clamp(nx + 1, 0, vol.stride - 1);
  const sz = clamp(nz + 1, 0, vol.stride - 1);
  const sy = clamp(ny, 0, vol.height - 1);
  const sky = Math.max(0.28, vol.skyLight[(sz * vol.stride + sx) * vol.height + sy]! / 255);
  let blendedN: readonly [number, number, number] = face.normal;
  let interiorAo = 1;
  if (canopy) {
    const lx = cx - st.canopyOriginX;
    const lyy = ly - st.canopyOriginY;
    const lz = cz - st.canopyOriginZ;
    if (
      lx >= 0 &&
      lx < canopy.strideX &&
      lyy >= 0 &&
      lyy < canopy.height &&
      lz >= 0 &&
      lz < canopy.strideZ
    ) {
      const cIdx = (lz * canopy.strideX + lx) * canopy.height + lyy;
      interiorAo = canopy.interiorAo[cIdx]!;
      blendedN = blendVolumeNormal(face.normal, [
        canopy.normals[cIdx * 3]!,
        canopy.normals[cIdx * 3 + 1]!,
        canopy.normals[cIdx * 3 + 2]!,
      ]);
    }
  }
  const x0 = vol.originX + cx * vol.stepM;
  const y0 = vol.minY + ly * vol.stepY;
  const z0 = vol.originZ + cz * vol.stepM;
  const baseVert = st.positions.length / 3;
  let lastH = 0.25;
  let avgShade = sky * interiorAo;
  for (let ci = 0; ci < 4; ci += 1) {
    const c = face.corners[ci]!;
    const wx = x0 + c[0] * vol.stepM;
    const wy = y0 + c[1] * vol.stepY;
    const wz = z0 + c[2] * vol.stepM;
    faceCorners[ci * 3] = wx;
    faceCorners[ci * 3 + 1] = wy;
    faceCorners[ci * 3 + 2] = wz;
    st.positions.push(wx, wy, wz);
    st.normals.push(blendedN[0], blendedN[1], blendedN[2]);
    const ao = vertexAoFactor(vol, lv, nx, ny, nz, face, ci, factor);
    aos[ci] = ao;
    const shade = ao * sky * interiorAo;
    if (ci === 0) avgShade = shade;
    st.colors.push(shade, shade, shade, 1);
    const h = Math.max(0.25, wy - baseY);
    lastH = h;
    st.uv1.push(Math.round(h * 64), clamp01(h / 10) * 0.55);
  }
  st.uvs.push(rect[0], rect[3], rect[2], rect[3], rect[2], rect[1], rect[0], rect[1]);
  if (light) sampleQuadLightBake(light, faceCorners, face.normal, st.lightBake);
  if (aos[0] + aos[2] > aos[1] + aos[3]) {
    st.indices.push(baseVert, baseVert + 1, baseVert + 2, baseVert, baseVert + 2, baseVert + 3);
  } else {
    st.indices.push(baseVert + 1, baseVert + 2, baseVert + 3, baseVert + 1, baseVert + 3, baseVert);
  }
  const crossChunk = nx < 0 || nx >= vol.n || nz < 0 || nz >= vol.n;
  if (shouldEmitFaceFringe(true, crossChunk, st.fringeEnabled)) {
    emitLeafFringeQuad(st, cx, ly, cz, x0, y0, z0, rect, face, blendedN, avgShade, lastH);
  }
};

/**
 * Emits real axis-aligned exposed voxel leaf faces from `lv` for LOD0/LOD1/LOD2 with internal-face
 * culling across chunk boundaries, connected-canopy outward volume normals, interior distance AO,
 * canopy-attenuated sky light, baked point lighting, optional exposed-face fringes, and continuous
 * height-anchored sway attributes.
 */
export const emitWorldLeafBlocks = (
  catalog: SurfaceCatalog,
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume | null | undefined,
  factor = 1,
  light?: LightBakeField,
  fringeEnabled = true,
): LeafBlockMeshBuffer | null => {
  if (!lv || lv.count === 0) return null;
  const rectOf = buildTileRectResolver(catalog);
  const canopyPack = buildCanopyField(vol, lv, factor);
  const st: LeafEmitState = {
    vol,
    lv,
    factor,
    light,
    canopy: canopyPack.field,
    canopyOriginX: canopyPack.ox,
    canopyOriginY: canopyPack.oy,
    canopyOriginZ: canopyPack.oz,
    fringeEnabled,
    positions: [],
    normals: [],
    uvs: [],
    uv1: [],
    colors: [],
    lightBake: [],
    indices: [],
    faceCorners: new Array<number>(12),
    aos: [1, 1, 1, 1],
  };
  for (let cz = 0; cz < vol.n; cz += 1) {
    for (let cx = 0; cx < vol.n; cx += 1) {
      for (let ly = 0; ly < vol.height; ly += 1) {
        const cell = sampleCoarseLeaf(lv, cx, ly, cz, factor);
        if (cell.code <= 0) continue;
        const rect = rectOf(cell.code);
        if (!rect) continue;
        for (let fi = 0; fi < 6; fi += 1) {
          emitLeafFaceQuad(st, cx, ly, cz, cell.baseY, rect, VOXEL_FACES[fi]!);
        }
      }
    }
  }
  if (st.indices.length === 0) return null;
  return {
    positions: st.positions,
    normals: st.normals,
    uvs: st.uvs,
    uv1: st.uv1,
    colors: st.colors,
    lightBake: st.lightBake,
    indices: st.indices,
  };
};

/** Compiles quantized voxel leaf-block geometry within `bounds`. */
export const compileLeafBlocksPrimitive = (
  writer: GltfBinaryWriter,
  buf: LeafBlockMeshBuffer,
  bounds: PositionBounds,
  materialIdx: number,
  includeTangents = true,
): GltfPrimitive => {
  const tangents =
    includeTangents && buf.indices.length >= 3
      ? computeOrthogonalTangents(buf.positions, buf.normals, buf.uvs, buf.indices)
      : undefined;
  return compileGltfPrimitive(
    writer,
    normalizePositionsWithBounds(buf.positions, bounds),
    buf.normals,
    buf.uvs,
    undefined,
    materialIdx,
    buf.indices,
    linearVertexColors(buf.colors, 4),
    tangents,
    buf.uv1,
    undefined,
    undefined,
    undefined,
    undefined,
    lightBakeStream(buf.lightBake, buf.positions.length / 3),
  );
};
