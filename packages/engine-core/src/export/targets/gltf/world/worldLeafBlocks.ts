import { FOLIAGE_CUTOFF } from '../../../../../../library/sdk/spec/foliage';
/**
 * Cutout 1m^3 voxel leaf-block mesher, canopy skylight attenuation, LOD1/LOD2 pooling,
 * and canonical `world_leaf_block` glTF material & quantized primitive compiler.
 */
import { clamp01 } from '@ashfox/internal-contracts';
import { aoQuadFlip, VOXEL_AO_CURVE, voxelAoLevel } from '../../../../math/voxelAo';
import { linearFactor } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPrimitive, lightBakeStream } from '../mesh/primitive';
import { normalizePositionsWithBounds, type PositionBounds } from '../mesh/vertexLayout';

import { worldBlockHash } from '../../../../compiler/world/worldBlockHash';
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import type { SurfaceCatalog } from '../../../../compiler/surface/surfaceLookup';
import { sourceTable } from './surfaceRegistry';
import { sampleQuadLightBake, type LightBakeField } from './worldLightBake';
import {
  createEmptyLeafVolume,
  getLeafLocal,
  leafVoxelIndex,
  type ChunkLeafVolume,
} from './worldLeafVolume';

export interface LeafBlockMeshBuffer {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: LinearVertexColors;
  /** `_LIGHT_ST` bytes, 4 per vertex; empty when no light field was baked. */
  readonly lightBake: number[];
  readonly indices: number[];
}

interface LeafFaceAxis {
  readonly normal: readonly [number, number, number];
  readonly uAxis: readonly [number, number, number];
  readonly vAxis: readonly [number, number, number];
  readonly corners: readonly (readonly [number, number, number])[];
}

const LEAF_FACES: readonly LeafFaceAxis[] = [
  {
    normal: [0, 1, 0],
    uAxis: [1, 0, 0],
    vAxis: [0, 0, -1],
    corners: [
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
      [0, 1, 0],
    ],
  },
  {
    normal: [0, -1, 0],
    uAxis: [1, 0, 0],
    vAxis: [0, 0, 1],
    corners: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
  },
  {
    normal: [0, 0, 1],
    uAxis: [1, 0, 0],
    vAxis: [0, 1, 0],
    corners: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
  },
  {
    normal: [0, 0, -1],
    uAxis: [-1, 0, 0],
    vAxis: [0, 1, 0],
    corners: [
      [1, 0, 0],
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ],
  },
  {
    normal: [1, 0, 0],
    uAxis: [0, 0, -1],
    vAxis: [0, 1, 0],
    corners: [
      [1, 0, 1],
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
    ],
  },
  {
    normal: [-1, 0, 0],
    uAxis: [0, 0, 1],
    vAxis: [0, 1, 0],
    corners: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
  },
];

const CORNER_UV_SIGNS: readonly (readonly [number, number])[] = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, 1],
];

/** Every catalog bark layer: canopy shade passes down through trunks and limbs. */
const attenuateSkyColumn = (
  wood: ReadonlySet<number>,
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  base: number,
  h: number,
): void => {
  let shadeDrop = 0;
  for (let ly = h - 1; ly >= 0; ly -= 1) {
    const idx = base + ly;
    if (lv.cells[idx]! > 0) {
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
 * receive genuine dappled voxel canopy shade without ever brightening caves or bleeding through ground.
 */
export const attenuateSkyLightUnderLeaves = (vol: ChunkVoxelVolume, lv: ChunkLeafVolume): void => {
  if (lv.count === 0) return;
  const wood = vol.surface.bark;
  const s = vol.stride;
  const h = vol.height;
  for (let pz = 0; pz < s; pz += 1) {
    for (let px = 0; px < s; px += 1) {
      attenuateSkyColumn(wood, vol, lv, (pz * s + px) * h, h);
    }
  }
};

const pickCoarseLeafCell = (
  lv0: ChunkLeafVolume,
  x0: number,
  y0: number,
  z0: number,
  factor: number,
  votes: Int32Array,
): { readonly code: number; readonly baseY: number } => {
  votes.fill(0);
  const xEnd = Math.min(lv0.n, x0 + factor);
  const zEnd = Math.min(lv0.n, z0 + factor);
  const yEnd = Math.min(lv0.height, y0 + factor);
  let [total, baseSum] = [0, 0];
  for (let z = z0; z < zEnd; z += 1) {
    for (let x = x0; x < xEnd; x += 1) {
      const col = ((z + 1) * lv0.stride + (x + 1)) * lv0.height;
      for (let y = y0; y < yEnd; y += 1) {
        const code = lv0.cells[col + y]!;
        if (code === 0) continue;
        votes[code] = votes[code]! + 1;
        baseSum += lv0.baseY[col + y]!;
        total += 1;
      }
    }
  }
  const minVotes = factor >= 4 ? 3 : 2;
  if (total < minVotes) return { code: 0, baseY: 0 };
  let [bestCode, bestCount] = [0, 0];
  for (let c = 1; c < votes.length; c += 1) {
    if (votes[c]! > bestCount) {
      bestCode = c;
      bestCount = votes[c]!;
    }
  }
  return { code: bestCode, baseY: Math.round(baseSum / total) };
};

/** Pools 1m leaf blocks into `2m` (`LOD1`) or `4m` (`LOD2`) coarse leaf blocks with solid priority. */
export const downsampleLeafVolume = (
  lv0: ChunkLeafVolume,
  volCoarse: ChunkVoxelVolume,
  factor: number,
): ChunkLeafVolume => {
  const out = createEmptyLeafVolume(volCoarse);
  if (lv0.count === 0) return out;
  const votes = new Int32Array(volCoarse.surface.leaves.slots.length + 1);
  for (let cz = 0; cz < out.n; cz += 1) {
    for (let cx = 0; cx < out.n; cx += 1) {
      for (let ly = 0; ly < out.height; ly += 1) {
        if (getLayerLocal(volCoarse, cx, ly, cz) >= 0) continue;
        const picked = pickCoarseLeafCell(
          lv0,
          cx * factor,
          ly * factor,
          cz * factor,
          factor,
          votes,
        );
        if (picked.code === 0) continue;
        const idx = leafVoxelIndex(out, cx + 1, ly, cz + 1);
        out.cells[idx] = picked.code;
        out.baseY[idx] = picked.baseY;
        out.count += 1;
      }
    }
  }
  return out;
};

const isLeafOrSolid = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  cx: number,
  ly: number,
  cz: number,
): 0 | 1 => (getLayerLocal(vol, cx, ly, cz) >= 0 || getLeafLocal(lv, cx, ly, cz) > 0 ? 1 : 0);

const leafCornerAo = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  ax: number,
  ay: number,
  az: number,
  face: LeafFaceAxis,
  su: number,
  sv: number,
): number => {
  const [ux, uy, uz] = face.uAxis;
  const [vx, vy, vz] = face.vAxis;
  const s1 = isLeafOrSolid(vol, lv, ax + ux * su, ay + uy * su, az + uz * su);
  const s2 = isLeafOrSolid(vol, lv, ax + vx * sv, ay + vy * sv, az + vz * sv);
  const c = isLeafOrSolid(
    vol,
    lv,
    ax + ux * su + vx * sv,
    ay + uy * su + vy * sv,
    az + uz * su + vz * sv,
  );
  return voxelAoLevel(s1, s2, c);
};

interface LeafMeshDraft {
  readonly rects: readonly (readonly [number, number, number, number])[];
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: ReturnType<typeof createVertexColorWriter>;
  readonly lightBake: number[];
  readonly light: LightBakeField | undefined;
  readonly indices: number[];
}

const cornerLeafBaseY = (
  lv: ChunkLeafVolume,
  vx: number,
  vy: number,
  vz: number,
  fallback: number,
): number => {
  const pzMin = Math.max(0, vz);
  const pzMax = Math.min(lv.stride - 1, vz + 1);
  const pxMin = Math.max(0, vx);
  const pxMax = Math.min(lv.stride - 1, vx + 1);
  const lyMin = Math.max(0, vy - 1);
  const lyMax = Math.min(lv.height - 1, vy);
  let minBase = Infinity;
  for (let pz = pzMin; pz <= pzMax; pz += 1) {
    for (let px = pxMin; px <= pxMax; px += 1) {
      const col = (pz * lv.stride + px) * lv.height;
      for (let ly = lyMin; ly <= lyMax; ly += 1) {
        if (lv.cells[col + ly]! > 0) minBase = Math.min(minBase, lv.baseY[col + ly]!);
      }
    }
  }
  return Number.isFinite(minBase) ? minBase : fallback;
};

const packLeafSwayUv1 = (wy: number, baseY: number): readonly [number, number] => {
  const relH = wy - baseY;
  if (relH <= 0) return [0, 0];
  const hQ = Math.min(1024, Math.max(1, Math.round(Math.min(16, relH) * 64)));
  const tSway = clamp01((relH / 10) * 0.35);
  return [hQ, tSway];
};

/** Bakes `_LIGHT_ST` for the leaf quad whose first vertex is `base`. */
const bakeLeafQuadLight = (draft: LeafMeshDraft, base: number, face: LeafFaceAxis): void => {
  if (!draft.light) return;
  sampleQuadLightBake(draft.light, draft.positions, face.normal, draft.lightBake, base * 3);
};

// A small world-locked tilt preserves hard silhouettes and keeps the same
// lighting at a shared chunk boundary. Bake and occlusion use the true plane.
const leafNormal = (face: LeafFaceAxis, hash: number): readonly number[] => {
  const a = ((hash & 15) - 7.5) / 48,
    b = (((hash >>> 4) & 15) - 7.5) / 48;
  const length = Math.hypot(1, a, b);
  return face.normal.map((n, k) => (n + a * face.uAxis[k]! + b * face.vAxis[k]!) / length);
};
const leafTone = (wx0: number, wy0: number, wz0: number, seed: number): number =>
  0.95 +
  ((worldBlockHash(Math.floor(wx0) >> 1, Math.floor(wy0) >> 1, Math.floor(wz0) >> 1, seed) & 7) /
    7) *
    0.1;

const emitLeafFace = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  draft: LeafMeshDraft,
  idx: number,
  face: LeafFaceAxis,
  seed: number,
): void => {
  const column = Math.floor(idx / lv.height);
  const cx = (column % lv.stride) - 1;
  const cz = Math.floor(column / lv.stride) - 1;
  const ly = idx % lv.height;
  const code = lv.cells[idx]!;
  const baseY = lv.baseY[idx]!;
  const [nx, ny, nz] = face.normal;
  const [ax, ay, az] = [cx + nx, ly + ny, cz + nz];
  if (isLeafOrSolid(vol, lv, ax, ay, az) !== 0) return;
  const [u0, v0, u1, v1] = draft.rects[code - 1]!;
  const uvCorners: readonly (readonly [number, number])[] = [
    [u0, v1],
    [u1, v1],
    [u1, v0],
    [u0, v0],
  ];
  const wx0 = vol.originX + cx * vol.stepM;
  const wy0 = vol.minY + ly * vol.stepY;
  const wz0 = vol.originZ + cz * vol.stepM;
  const tone = leafTone(wx0, wy0, wz0, seed);
  const skyPx = Math.max(0, Math.min(vol.stride - 1, ax + 1));
  const skyPz = Math.max(0, Math.min(vol.stride - 1, az + 1));
  const skyLy = Math.max(0, Math.min(vol.height - 1, ay));
  const sky = vol.skyLight[(skyPz * vol.stride + skyPx) * vol.height + skyLy]! / 255;
  const skyMul = 0.68 + 0.32 * sky;
  const normal = leafNormal(face, worldBlockHash(wx0, wy0, wz0, seed));
  const base = draft.positions.length / 3;
  const aoLvls: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    const [dx, dy, dz] = face.corners[i]!;
    const [su, sv] = CORNER_UV_SIGNS[i]!;
    const aoLvl = leafCornerAo(vol, lv, ax, ay, az, face, su, sv);
    aoLvls[i] = aoLvl;
    const aoVal = 0.58 + 0.42 * VOXEL_AO_CURVE[aoLvl]!;
    const [px, py, pz] = [wx0 + dx * vol.stepM, wy0 + dy * vol.stepY, wz0 + dz * vol.stepM];
    const [su1, sv1] = packLeafSwayUv1(py, cornerLeafBaseY(lv, cx + dx, ly + dy, cz + dz, baseY));
    draft.positions.push(px, py, pz);
    draft.normals.push(...normal);
    draft.uvs.push(uvCorners[i]![0], uvCorners[i]![1]);
    draft.uv1.push(su1, sv1);
    const shade = Math.min(1, tone * skyMul);
    draft.colors.corner(linearFactor(shade, shade, shade), aoVal, 1);
  }
  bakeLeafQuadLight(draft, base, face);
  const quad = aoQuadFlip(aoLvls[0], aoLvls[1], aoLvls[2], aoLvls[3])
    ? [1, 2, 3, 1, 3, 0]
    : [0, 1, 2, 0, 2, 3];
  for (const q of quad) draft.indices.push(base + q);
};

// Visit the sparse canopy once in mesh order. Halo cells participate in culling only.
const leafIndices = (lv: ChunkLeafVolume) => {
  const indices = new Uint32Array(lv.count);
  let count = 0;
  for (let ly = 0; ly < lv.height; ly += 1) {
    for (let cz = 0; cz < lv.n; cz += 1) {
      const row = (cz + 1) * lv.stride;
      for (let cx = 0; cx < lv.n; cx += 1) {
        const idx = (row + cx + 1) * lv.height + ly;
        if (lv.cells[idx]) indices[count++] = idx;
      }
    }
  }
  return indices.subarray(0, count);
};

/**
 * Meshes exposed faces of `lv` grouped by face axis with neighbor/solid culling, 4-level AO, sway
 * `uv1`, and per-vertex `_LIGHT_ST` when a light field is given.
 */
export const emitLeafBlockMesh = (
  catalog: SurfaceCatalog,
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  seed: number,
  light?: LightBakeField,
): LeafBlockMeshBuffer | null => {
  if (lv.count === 0) return null;
  const table = sourceTable(catalog);
  const { cols, rows } = table.draftSpec;
  const draft: LeafMeshDraft = {
    rects: table.leaves.slots.map((slot) => {
      const x = slot % cols,
        y = Math.floor(slot / cols);
      const inset = 0.05 / 16;
      return [
        (x + inset) / cols,
        (y + inset) / rows,
        (x + 1 - inset) / cols,
        (y + 1 - inset) / rows,
      ] as const;
    }),
    positions: [],
    normals: [],
    uvs: [],
    uv1: [],
    colors: createVertexColorWriter(4),
    lightBake: [],
    light,
    indices: [],
  };
  const occupied = leafIndices(lv);
  for (const face of LEAF_FACES) {
    for (const idx of occupied) emitLeafFace(vol, lv, draft, idx, face, seed);
  }
  if (draft.indices.length === 0) return null;
  return {
    positions: draft.positions,
    normals: draft.normals,
    uvs: draft.uvs,
    uv1: draft.uv1,
    colors: draft.colors.finish(),
    lightBake: draft.lightBake,
    indices: draft.indices,
  };
};

export const foliageMotion = (swayAmplitude: number, swayFrequency: number) => ({
  windSway: true,
  swayAmplitude,
  swayFrequency,
});
/** Canonical `world_leaf_block` alpha-cutout voxel leaf material bound to the packed terrain sheet (NEAREST). */
export const buildTreeLeafBlockMaterial = (leafBaseTexIdx: number): GltfMaterial => ({
  name: 'world_leaf_block',
  pbrMetallicRoughness: {
    baseColorTexture: { index: leafBaseTexIdx },
    metallicFactor: 0,
    roughnessFactor: 0.86,
  },
  alphaMode: 'MASK',
  alphaCutoff: FOLIAGE_CUTOFF,
  doubleSided: true,
  extras: {
    ashfoxFlora: foliageMotion(0.045, 1.15),
    ashfoxSss: { power: 2.2 },
  },
});

/** Compiles quantized voxel leaf-block geometry sharing the parent LOD node's quantization bounds. */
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
    buf.colors,
    undefined,
    buf.uv1,
    undefined,
    undefined,
    undefined,
    undefined,
    lightBakeStream(buf.lightBake, buf.positions.length / 3),
  );
