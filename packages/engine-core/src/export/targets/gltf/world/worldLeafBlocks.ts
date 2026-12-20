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
    const [x, y] = [slot % cols, Math.floor(slot / cols)];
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

interface LeafCtx {
  readonly vol: ChunkVoxelVolume;
  readonly cache: CoarseLeafCache;
  readonly canopy: CanopyVolumeField;
  readonly light?: LightBakeField;
  readonly fringe: boolean;
  readonly solidOrLeaf: (cx: number, ly: number, cz: number) => boolean;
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
  solidOrLeaf: LeafCtx['solidOrLeaf'],
  fx: number,
  fy: number,
  fz: number,
  face: FaceDef,
  ci: number,
): number => {
  const [su, sv] = CORNER_SIGNS[ci]!;
  const [ux, uy, uz] = [face.uAxis[0] * su, face.uAxis[1] * su, face.uAxis[2] * su];
  const [vx, vy, vz] = [face.vAxis[0] * sv, face.vAxis[1] * sv, face.vAxis[2] * sv];
  const s1 = solidOrLeaf(fx + ux, fy + uy, fz + uz) ? 1 : 0;
  const s2 = solidOrLeaf(fx + vx, fy + vy, fz + vz) ? 1 : 0;
  const c = s1 && s2 ? 1 : solidOrLeaf(fx + ux + vx, fy + uy + vy, fz + uz + vz) ? 1 : 0;
  return LEAF_AO_CURVE[s1 + s2 + c]!;
};

const makeSolidOrLeaf = (vol: ChunkVoxelVolume, lv: ChunkLeafVolume, c: CoarseLeafCache) => {
  const { packed, stride, height, threshold } = c;
  return (cx: number, ly: number, cz: number): boolean => {
    if (getLayerLocal(vol, cx, ly, cz) >= 0) return true;
    if (!packed) return getLeafLocal(lv, cx, ly, cz) > 0;
    const [px, pz] = [cx + 1, cz + 1];
    if (px < 0 || px >= stride || pz < 0 || pz >= stride || ly < 0 || ly >= height) return false;
    return packed[(pz * stride + px) * height + ly]! >>> 16 >= threshold;
  };
};

const pushLeafFringe = (
  st: LeafCtx,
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
  const [fnx, fny, fnz] = face.normal;
  if (fny < 0) return;
  const hash =
    Math.abs(
      Math.imul(cx + 37, 73856093) ^ Math.imul(ly + 11, 19349663) ^ Math.imul(cz + 53, 83492791),
    ) & 3;
  if (hash !== 0) return;
  const { inset, reach, droop } = CANOPY_FRINGE_SPEC;
  const { out, vol } = st;
  const [baseVert, sx, sy] = [out.positions.length / 3, vol.stepM, vol.stepY];
  const [c0, c1] = [face.corners[2]!, face.corners[3]!];
  const p0x = x0 + (c0[0] + (c1[0] - c0[0]) * inset) * sx;
  const p0y = y0 + (c0[1] + (c1[1] - c0[1]) * inset) * sy;
  const p0z = z0 + (c0[2] + (c1[2] - c0[2]) * inset) * sx;
  const p1x = x0 + (c1[0] + (c0[0] - c1[0]) * inset) * sx;
  const p1y = y0 + (c1[1] + (c0[1] - c1[1]) * inset) * sy;
  const p1z = z0 + (c1[2] + (c0[2] - c1[2]) * inset) * sx;
  const [ox, oy, oz] = [fnx * reach * sx, (fny * reach - droop) * sy, fnz * reach * sx];
  out.positions.push(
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
    out.normals.push(blendedN[0], blendedN[1], blendedN[2]);
    out.colors.push(shade, shade, shade, 1);
    out.uv1.push(Math.round(h * 64), clamp01(h / 10) * 0.55);
  }
  out.uvs.push(rect[0], rect[1], rect[2], rect[1], rect[2], rect[3], rect[0], rect[3]);
  samplePositionsLight(st, baseVert, face.normal);
  out.indices.push(baseVert, baseVert + 1, baseVert + 2, baseVert, baseVert + 2, baseVert + 3);
};

const pushLeafFace = (
  st: LeafCtx,
  cx: number,
  ly: number,
  cz: number,
  baseY: number,
  rect: readonly [number, number, number, number],
  face: FaceDef,
): void => {
  const { vol, canopy, cache, out, aos, solidOrLeaf } = st;
  const [nx, ny, nz] = [cx + face.normal[0], ly + face.normal[1], cz + face.normal[2]];
  if (ny >= 0 && solidOrLeaf(nx, ny, nz)) return;
  const [sx, sz, sy] = [
    clamp(nx + 1, 0, vol.stride - 1),
    clamp(nz + 1, 0, vol.stride - 1),
    clamp(ny, 0, vol.height - 1),
  ];
  const sky = Math.max(0.28, vol.skyLight[(sz * vol.stride + sx) * vol.height + sy]! / 255);
  const b = cache.bounds;
  const cIdx = ((cz - b[4]!) * canopy.strideX + cx - b[0]!) * canopy.height + ly - b[2]!;
  const interiorAo = canopy.interiorAo[cIdx]!;
  const blendedN = blendVolumeNormal(face.normal, [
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
  let [lastH, avgShade] = [0.25, sky * interiorAo];
  for (let ci = 0; ci < 4; ci += 1) {
    const c = face.corners[ci]!;
    const [wx, wy, wz] = [x0 + c[0] * vol.stepM, y0 + c[1] * vol.stepY, z0 + c[2] * vol.stepM];
    out.positions.push(wx, wy, wz);
    out.normals.push(blendedN[0], blendedN[1], blendedN[2]);
    const ao = vertexAo(solidOrLeaf, nx, ny, nz, face, ci);
    aos[ci] = ao;
    const shade = ao * sky * interiorAo;
    if (ci === 0) avgShade = shade;
    out.colors.push(shade, shade, shade, 1);
    lastH = Math.max(0.25, wy - baseY);
    out.uv1.push(Math.round(lastH * 64), clamp01(lastH / 10) * 0.55);
  }
  out.uvs.push(rect[0], rect[3], rect[2], rect[3], rect[2], rect[1], rect[0], rect[1]);
  samplePositionsLight(st, baseVert, face.normal);
  const flip = aos[0] + aos[2] > aos[1] + aos[3];
  const [i0, i1, i2, i3] = flip
    ? [baseVert, baseVert + 1, baseVert + 2, baseVert + 3]
    : [baseVert + 1, baseVert + 2, baseVert + 3, baseVert];
  out.indices.push(i0, i1, i2, i0, i2, i3);
  if (shouldEmitFaceFringe(true, nx < 0 || nx >= vol.n || nz < 0 || nz >= vol.n, st.fringe)) {
    pushLeafFringe(st, cx, ly, cz, x0, y0, z0, rect, face, blendedN, avgShade, lastH);
  }
};

const emitLeafColumn = (
  st: LeafCtx,
  lv: ChunkLeafVolume,
  rectOf: (code: number) => readonly [number, number, number, number] | null,
  cx: number,
  cz: number,
  iy0: number,
  iy1: number,
): void => {
  const { packed, stride, height, threshold, baseY: baseYs } = st.cache;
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
    const baseY = baseYs ? baseYs[idx]! : lv.baseY[idx]!;
    for (let fi = 0; fi < 6; fi += 1) pushLeafFace(st, cx, ly, cz, baseY, rect, VOXEL_FACES[fi]!);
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
  const cache = buildCoarseLeafCache(lv, factor, vol.n, vol.height);
  if (!cache) return null;
  const { bounds: b, stride, height, threshold, packed } = cache;
  const [minX, maxX, minY, maxY, minZ, maxZ] = [b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!];
  const isLeaf = packed
    ? (px: number, py: number, pz: number) =>
        packed[((minZ + pz + 1) * stride + minX + px + 1) * height + minY + py]! >>> 16 >= threshold
    : (px: number, py: number, pz: number) =>
        lv.cells[leafVoxelIndex(lv, minX + px + 1, minY + py, minZ + pz + 1)]! > 0;
  const canopy = computeCanopyVolumeField(
    maxX - minX + 1,
    maxY - minY + 1,
    maxZ - minZ + 1,
    isLeaf,
    (px, py, pz) => getLayerLocal(vol, minX + px, minY + py, minZ + pz) >= 0,
  );
  const st: LeafCtx = {
    vol,
    cache,
    canopy,
    light,
    fringe: fringeEnabled,
    solidOrLeaf: makeSolidOrLeaf(vol, lv, cache),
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
