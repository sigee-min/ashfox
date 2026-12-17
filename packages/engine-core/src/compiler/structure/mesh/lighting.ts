import { WORLD_FACE_EDGE as edge } from '../../../../../library/sdk/spec/worldManifest';
import {
  appendLightRgba,
  bakeVoxelBounce,
  createVoxelScratch,
  type VoxelColumn,
  type VoxelFrame,
} from '../../../lighting/voxelBounce';
import { propagateBlockLight } from '../../../lighting/voxelLight';
import { classifyContact, packFaceEdgeWord, remapFaceEdgeToUv } from '../../../math/faceEdge';
import { aoQuadFlip, VOXEL_AO_CURVE, voxelAoLevel } from '../../../math/voxelAo';
import type { CompiledModel } from '../../../model/compiled';
import { CUBE_FACE_FRAMES, mapCubeFaces, type CubeFaceDirection } from '../../../model/scene';
import type { IntVec3 } from '../../../project/structure/contract';
import { srgbChannelToLinear } from '../../../textures/colorSpace';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type EmissiveAliases,
  type PlayableLight,
  type StructureBakedBatch,
  type StructureGrid,
  type StructureLightingField,
  type StructureProduct,
} from '../contract';
import { collectInteriorLights } from '../meta';
import {
  DIR_OFFSETS6,
  nativeVoxelAt,
  ROOM_INSIDE,
  ROOM_NEAR,
  roomFlagsAt,
  structureFrameOffset,
} from '../spatial';
import { describeBlockState, type BlockDescriptor } from '../tiles';
import {
  createMeshBatchBuffers,
  finalizeMeshBatchBuffers,
  structureTileTextureId,
  tileMeanSrgb,
  type CachedBlockState,
} from './atlas';
import type { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';

export const isInsideEnclosedRoom = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
): boolean => (roomFlagsAt(grid, x, y, z) & ROOM_INSIDE) !== 0;

export const isNearEnclosedRoom = (grid: StructureGrid, x: number, y: number, z: number): boolean =>
  (roomFlagsAt(grid, x, y, z) & ROOM_NEAR) !== 0;

const occluderAt = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
  maxY: number,
): 0 | 1 => {
  const size = grid.size;
  const w = size[0];
  const h = size[1];
  const d = size[2];
  const yLim = h < maxY ? h : maxY;
  if (x < 0 || x >= w || y < 0 || y >= yLim || z < 0 || z >= d) return 0;
  const idx = (y * d + z) * w + x;
  const v = grid.voxels[idx]!;
  return v > 0 && grid.customTags[idx] === null && descs[v]!.solidOpaque ? 1 : 0;
};

const aoCorner = (
  s1: 0 | 1,
  s2: 0 | 1,
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  cx: number,
  cy: number,
  cz: number,
  maxY: number,
): number =>
  s1 === 1 && s2 === 1 ? 3 : voxelAoLevel(s1, s2, occluderAt(grid, descs, cx, cy, cz, maxY));

const faceAo4 = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  sx: number,
  sy: number,
  sz: number,
  uAxis: IntVec3,
  vAxis: IntVec3,
  maxY: number,
): number => {
  const ux = uAxis[0];
  const uy = uAxis[1];
  const uz = uAxis[2];
  const vx = vAxis[0];
  const vy = vAxis[1];
  const vz = vAxis[2];
  const nU = occluderAt(grid, descs, sx - ux, sy - uy, sz - uz, maxY);
  const pU = occluderAt(grid, descs, sx + ux, sy + uy, sz + uz, maxY);
  const nV = occluderAt(grid, descs, sx - vx, sy - vy, sz - vz, maxY);
  const pV = occluderAt(grid, descs, sx + vx, sy + vy, sz + vz, maxY);
  const ao0 = aoCorner(nU, nV, grid, descs, sx - ux - vx, sy - uy - vy, sz - uz - vz, maxY);
  const ao1 = aoCorner(pU, nV, grid, descs, sx + ux - vx, sy + uy - vy, sz + uz - vz, maxY);
  const ao2 = aoCorner(pU, pV, grid, descs, sx + ux + vx, sy + uy + vy, sz + uz + vz, maxY);
  const ao3 = aoCorner(nU, pV, grid, descs, sx - ux + vx, sy - uy + vy, sz - uz + vz, maxY);
  return (ao0 << 12) | (ao1 << 8) | (ao2 << 4) | ao3;
};

/** Writes one linear vertex color: the face occlusion factor times the corner AO factor. */
const writeVertexShade = (
  out: number[],
  offset: number,
  fr: number,
  fg: number,
  fb: number,
  ao: number,
): void => {
  const factor = VOXEL_AO_CURVE[ao]!;
  out[offset] = clamp01(fr * factor);
  out[offset + 1] = clamp01(fg * factor);
  out[offset + 2] = clamp01(fb * factor);
};

type Mesh = Pick<StructureBakedBatch, 'positions' | 'normals' | 'uvs'>;

type P3 = readonly [number, number, number];

const artificial = { surfaceFlags: [] };

export interface SurfaceContact {
  readonly ground: number;
  readonly water: number;
}

function kind(grid: StructureGrid, p: P3, n: P3, d: P3, contact: SurfaceContact) {
  const x = p[0] + d[0],
    y = p[1] + d[1],
    z = p[2] + d[2];
  if (d[1] < 0) {
    if (p[1] === contact.water) return edge.kindWaterContact;
    if (p[1] === contact.ground) return edge.kindGroundContact;
  }
  const at = (a: number, b: number, c: number) => nativeVoxelAt(grid, a, b, c) - 1;
  const beside = at(x, y, z);
  const front = at(x + n[0], y + n[1], z + n[2]);
  const back = at(p[0] - n[0], p[1] - n[1], p[2] - n[2]);
  return classifyContact(artificial, front, beside, at(...p), d[1] < 0, back);
}

function lowestLayer(grid: StructureGrid) {
  const area = grid.size[0] * grid.size[2];
  for (let i = 0; i < grid.voxels.length; i++)
    if (grid.voxels[i]! > 0 && grid.customTags[i] === null) return Math.floor(i / area);
  return 0;
}

// Resolve the actual UV axes after rotation, demotion and the final atlas collapse.
function quad(mesh: Mesh, i: number, origin: P3, grid: StructureGrid, contact: SurfaceContact) {
  const { positions: p, normals: n, uvs: uv } = mesh;
  const k = i * 3,
    j = i * 2;
  const normal: P3 = [n[k]!, n[k + 1]!, n[k + 2]!];
  const axis = (a: number, b: number) => Math.sign(p[k + b + a]! - p[k + a]!);
  const dir = (b: number): P3 => [axis(0, b), axis(1, b), axis(2, b)];
  const u = dir(3),
    v = dir(9);
  const span = (b: number) =>
    Math.max(...[0, 1, 2].map((a) => Math.abs(p[k + b + a]! - p[k + a]!)));
  const sample = (b: number, d: P3) => {
    const cell = (a: number) =>
      Math.floor(
        p[k + b + a]! -
          origin[a]! -
          0.001 * (normal[a]! + d[a]! + (b === 0 ? -1 : 1) * (d === u || d === nu ? v : u)[a]!),
      );
    return kind(grid, [cell(0), cell(1), cell(2)], normal, d, contact);
  };
  const nu: P3 = [-u[0], -u[1], -u[2]],
    nv: P3 = [-v[0], -v[1], -v[2]];
  const rot = uv[j] === uv[j + 2];
  const word = packFaceEdgeWord(sample(0, nu), sample(6, u), sample(0, nv), sample(6, v));
  return remapFaceEdgeToUv(word, span(3), span(9), rot, uv[j + 1]! > uv[j + 7]!);
}

export function structureFaceSampler(
  { grid, lighting }: Pick<StructureProduct, 'grid' | 'lighting'>,
  placement?: SurfaceContact,
) {
  const origin = structureFrameOffset(grid),
    contact = placement ?? { ground: lowestLayer(grid), water: -1 };
  return (mesh: Mesh) => {
    const count = mesh.positions.length / 3;
    const faceEdge = new Uint8Array(2 * count),
      faceSt = new Uint8Array(2 * count);
    const exposure = new Float32Array(count).fill(1);
    for (let i = 0; i + 3 < count; i += 4) {
      const data = quad(mesh, i, origin, grid, contact);
      const at = (a: number) =>
        Math.floor(
          (mesh.positions[i * 3 + a]! + mesh.positions[i * 3 + 6 + a]!) / 2 -
            origin[a]! +
            mesh.normals[i * 3 + a]! * 0.001,
        );
      const x = at(0),
        y = at(1),
        z = at(2);
      const [w, h, d] = grid.size;
      const sky =
        x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d
          ? lighting.sky[(y * d + z) * w + x]! / 255
          : 1;
      for (let v = i; v < i + 4; v++) {
        faceEdge.set(data.edge, 2 * v);
        faceSt.set(data.st, 2 * v);
        exposure[v] = sky;
      }
    }
    return { faceEdge, faceSt, exposure };
  };
}

/** Geometry-only view of the canonical frames for lighting and mesh consumers. */
export const FACE_BASIS = CUBE_FACE_FRAMES;

export const FACE_CORNER_TABLE = mapCubeFaces((dir) => CUBE_FACE_FRAMES[dir].corners);

/** Runtime light descriptor defaults for an emissive block or prop. */
interface EmissiveProfile {
  readonly kind: PlayableLight['kind'];
  readonly color: string;
  readonly intensity: number;
  readonly radius: number;
}

const profile = (
  kind: PlayableLight['kind'],
  color: string,
  intensity: number,
  radius: number,
): EmissiveProfile => ({ kind, color, intensity, radius });

const PROFILES = {
  soul: profile('soul_lantern', '#78ebff', 1.15, 7),
  prop: profile('emissive_prop', '#6ee6f5', 0.95, 6),
  lantern: profile('lantern', '#ffd080', 1.2, 8),
  hearth: profile('hearth', '#ffa555', 1.35, 9),
  furnace: profile('hearth', '#ff964b', 0.95, 6),
  torch: profile('torch', '#ffc36e', 0.95, 6),
} as const satisfies Record<string, EmissiveProfile>;

export const collectEmissiveAliases = (
  customModels: Readonly<Record<string, CompiledModel>>,
): EmissiveAliases => {
  const aliases: Record<string, true> = {};
  for (const [alias, model] of Object.entries(customModels)) {
    for (const tex of Object.values(model.textures)) {
      if (tex.renderMode === 'emissive') {
        aliases[alias] = true;
        break;
      }
    }
  }
  return aliases;
};

const precomputeStateProfiles = (
  descs: readonly BlockDescriptor[],
): readonly (EmissiveProfile | null)[] =>
  descs.map((desc) => (desc.emissive ? PROFILES[desc.emissive] : null));

interface RingQueue {
  readonly queue: Int32Array;
  readonly inQueue: Uint8Array;
  head: number;
  tail: number;
  count: number;
}

const createRingQueue = (vol: number): RingQueue => ({
  queue: new Int32Array(vol),
  inQueue: new Uint8Array(vol),
  head: 0,
  tail: 0,
  count: 0,
});

const enqueueRing = (ring: RingQueue, idx: number): void => {
  if (ring.inQueue[idx] !== 0) return;
  ring.inQueue[idx] = 1;
  ring.queue[ring.tail] = idx;
  ring.tail = ring.tail + 1 === ring.queue.length ? 0 : ring.tail + 1;
  ring.count += 1;
};

const dequeueRing = (ring: RingQueue): number => {
  const idx = ring.queue[ring.head]!;
  ring.head = ring.head + 1 === ring.queue.length ? 0 : ring.head + 1;
  ring.count -= 1;
  ring.inQueue[idx] = 0;
  return idx;
};

const isPassableAt = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  const idx = (y * d + z) * w + x;
  return (
    grid.customTags[idx] !== null ||
    grid.voxels[idx]! <= 0 ||
    !descs[grid.voxels[idx]!]!.solidOpaque
  );
};

interface SkyCtx {
  readonly grid: StructureGrid;
  readonly descs: readonly BlockDescriptor[];
  readonly sky: Uint8Array;
  readonly ring: RingQueue;
}

const seedSkyColumn = (ctx: SkyCtx, x: number, z: number): void => {
  const [w, h, d] = ctx.grid.size;
  let light = 255;
  for (let y = h - 1; y >= 0; y -= 1) {
    const idx = (y * d + z) * w + x;
    const v = ctx.grid.voxels[idx]!;
    if (v > 0 && ctx.grid.customTags[idx] === null && ctx.descs[v]!.solidOpaque) break;
    if (v > 0 && (ctx.descs[v]!.foliage || ctx.descs[v]!.clinging))
      light = Math.max(64, light - 56);
    ctx.sky[idx] = light;
    enqueueRing(ctx.ring, idx);
  }
};

const stepSkyNeighbors = (ctx: SkyCtx, cur: number): void => {
  const [w, _h, d] = ctx.grid.size;
  const curVal = ctx.sky[cur]!;
  if (curVal <= 28) return;
  const x = cur % w;
  const z = Math.floor(cur / w) % d;
  const y = Math.floor(cur / (w * d));
  for (const [dx, dy, dz] of DIR_OFFSETS6) {
    const nx = x + dx;
    const ny = y + dy;
    const nz = z + dz;
    if (!isPassableAt(ctx.grid, ctx.descs, nx, ny, nz)) continue;
    const nextVal = curVal - (dy < 0 ? 16 : 32);
    const nIdx = (ny * d + nz) * w + nx;
    if (nextVal > ctx.sky[nIdx]!) {
      ctx.sky[nIdx] = nextVal;
      enqueueRing(ctx.ring, nIdx);
    }
  }
};

const floodSkyLight = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  sky: Uint8Array,
  ring: RingQueue,
): void => {
  const [w, _h, d] = grid.size;
  const ctx: SkyCtx = { grid, descs, sky, ring };
  for (let z = 0; z < d; z += 1) for (let x = 0; x < w; x += 1) seedSkyColumn(ctx, x, z);
  while (ring.count > 0) stepSkyNeighbors(ctx, dequeueRing(ring));
};

const lightProfileAt = (
  grid: StructureGrid,
  emissiveAliases: EmissiveAliases,
  stateProfiles: readonly (EmissiveProfile | null)[],
  idx: number,
): EmissiveProfile | null => {
  const v = grid.voxels[idx]!;
  if (v <= 0) return null;
  const tag = grid.customTags[idx]!;
  return stateProfiles[v] ?? (tag && emissiveAliases[tag] === true ? PROFILES.prop : null);
};

/** Emits one runtime light descriptor per emissive block or prop; nothing is baked into COLOR_0. */
const collectBlockLights = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  emissiveAliases: EmissiveAliases,
): readonly PlayableLight[] => {
  const [w, h, d] = grid.size;
  const [dx, dy, dz] = structureFrameOffset(grid);
  const stateProfiles = precomputeStateProfiles(descs);
  const lights: PlayableLight[] = [];
  for (let idx = 0; idx < w * h * d; idx += 1) {
    const active = lightProfileAt(grid, emissiveAliases, stateProfiles, idx);
    if (!active) continue;
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    lights.push({
      id: `light_${lights.length}`,
      position: [x + 0.5 + dx, y + 0.5 + dy, z + 0.5 + dz],
      color: active.color,
      intensity: active.intensity,
      radius: active.radius,
      kind: active.kind,
    });
  }
  return lights;
};

export const collectStructureLights = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  emissiveAliases: EmissiveAliases,
): readonly PlayableLight[] =>
  collectInteriorLights(grid, collectBlockLights(grid, descs, emissiveAliases));

/**
 * Sky visibility (view-independent occlusion) plus the runtime light descriptors. Block,
 * torch, window and interior bounce light are never baked: the engine lights the structure
 * from the compiled light descriptors.
 */
export const computeStructureLighting = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  emissiveAliases: EmissiveAliases,
): {
  readonly lighting: StructureLightingField;
  readonly lights: readonly PlayableLight[];
} => {
  const sky = new Uint8Array(grid.size[0] * grid.size[1] * grid.size[2]);
  floodSkyLight(grid, descs, sky, createRingQueue(sky.length));
  return {
    lighting: { size: grid.size, sky },
    lights: collectStructureLights(grid, descs, emissiveAliases),
  };
};

/** Occlusion floor for cells the sky never reaches (closed rooms, below ground). */
const SKY_OCCLUSION_FLOOR = 0.4;

/** Linear sky-visibility occlusion in [SKY_OCCLUSION_FLOOR, 1]: a scalar, never a colour. */
const sampleSkyVisibility = (
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
): number => {
  const size = lighting.size;
  const w = size[0];
  const d = size[2];
  if (x < 0 || x >= w || y >= size[1] || z < 0 || z >= d) return 1;
  if (y < 0) return SKY_OCCLUSION_FLOOR;
  const open = lighting.sky[(y * d + z) * w + x]! / 255;
  return SKY_OCCLUSION_FLOOR + (1 - SKY_OCCLUSION_FLOOR) * open;
};

/** Trilinear sky-visibility sample in block coordinates, shared by shell and sub-voxel interiors. */
export const sampleSkyVisibilitySmooth = (
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
): number => {
  const gx = x - 0.5;
  const gy = y - 0.5;
  const gz = z - 0.5;
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const z0 = Math.floor(gz);
  const fx = gx - x0;
  const fy = gy - y0;
  const fz = gz - z0;
  const s = (dx: number, dy: number, dz: number) =>
    sampleSkyVisibility(lighting, x0 + dx, y0 + dy, z0 + dz);
  const c00 = s(0, 0, 0) * (1 - fx) + s(1, 0, 0) * fx;
  const c10 = s(0, 1, 0) * (1 - fx) + s(1, 1, 0) * fx;
  const c01 = s(0, 0, 1) * (1 - fx) + s(1, 0, 1) * fx;
  const c11 = s(0, 1, 1) * (1 - fx) + s(1, 1, 1) * fx;
  const c0 = c00 * (1 - fy) + c10 * fy;
  const c1 = c01 * (1 - fy) + c11 * fy;
  return c0 * (1 - fz) + c1 * fz;
};

interface FaceShadeInfo {
  readonly aoCode: number;
  readonly flip: boolean;
  readonly skyByte: number;
  readonly colors: readonly number[];
}

export interface MutableFaceShadeInfo {
  aoCode: number;
  flip: boolean;
  skyByte: number;
  colors: number[];
}

export const SHARED_FACE_SHADE: MutableFaceShadeInfo = {
  aoCode: 0,
  flip: false,
  skyByte: 255,
  colors: [],
};

const EMISSIVE_FACE_SHADE: FaceShadeInfo = Object.freeze({
  aoCode: 0,
  flip: false,
  skyByte: 255,
  colors: Object.freeze([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]),
});

const writeShadeOut = (
  aoCode: number,
  flip: boolean,
  skyByte: number,
  colors: number[],
  outShade?: MutableFaceShadeInfo,
): FaceShadeInfo => {
  if (!outShade) return { aoCode, flip, skyByte, colors };
  outShade.aoCode = aoCode;
  outShade.flip = flip;
  outShade.skyByte = skyByte;
  outShade.colors = colors;
  return outShade;
};

export const computeFaceShade = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
  dir: CubeFaceDirection,
  isEmissive: boolean,
  maxY: number,
  useSampleCell = true,
  outColors?: number[],
  outShade?: MutableFaceShadeInfo,
): FaceShadeInfo => {
  if (isEmissive) {
    if (!outColors) return EMISSIVE_FACE_SHADE;
    outColors.fill(1, 0, 12);
    return writeShadeOut(0, false, 255, outColors, outShade);
  }
  const basis = FACE_BASIS[dir];
  const sx = x + basis.normal[0];
  const sy = y + basis.normal[1];
  const sz = z + basis.normal[2];
  const packedAo = faceAo4(grid, descs, sx, sy, sz, basis.uAxis, basis.vAxis, maxY);
  const ao0 = (packedAo >> 12) & 3;
  const ao1 = (packedAo >> 8) & 3;
  const ao2 = (packedAo >> 4) & 3;
  const ao3 = packedAo & 3;
  const sky = useSampleCell
    ? sampleSkyVisibility(lighting, sx, sy, sz)
    : sampleSkyVisibility(lighting, x, y, z);
  const colors = outColors ?? new Array<number>(12);
  writeVertexShade(colors, 0, sky, sky, sky, ao0);
  writeVertexShade(colors, 3, sky, sky, sky, ao1);
  writeVertexShade(colors, 6, sky, sky, sky, ao2);
  writeVertexShade(colors, 9, sky, sky, sky, ao3);
  return writeShadeOut(
    (ao0 << 6) | (ao1 << 4) | (ao2 << 2) | ao3,
    aoQuadFlip(ao0, ao1, ao2, ao3),
    Math.round(sky * 255),
    colors,
    outShade,
  );
};

type Cell = readonly [number, number, number];

const HALO = 1;

type LightInputs = Pick<StructureProduct, 'id' | 'surfaces' | 'grid' | 'lighting' | 'playableMeta'>;

const makeGrid = (size: Cell) => {
  const [w, h, d] = size;
  const width = w + HALO * 2;
  const height = h + HALO * 2;
  const depth = d + HALO * 2;
  const materials = new Uint32Array(width * height * depth);
  const sky = new Uint8Array(materials.length).fill(255);
  const lightOccluders = new Uint8Array(materials.length);
  const index = (x: number, y: number, z: number): number => (z * width + x) * height + y;
  const columnAt = (x: number, z: number): VoxelColumn | undefined =>
    x >= 0 && x < width && z >= 0 && z < depth
      ? { materials, sky, x, z, width, height, depth, base: index(x, 0, z), y0: 0 }
      : undefined;
  return { materials, sky, lightOccluders, index, columnAt, size: [width, height, depth] as const };
};

const seedCell = (
  seeds: number[],
  cells: ReturnType<typeof makeGrid>,
  x: number,
  y: number,
  z: number,
): void => {
  const [w, h, d] = cells.size;
  if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d) seeds.push(cells.index(x, y, z));
};

const collectSeeds = (
  product: LightInputs,
  cells: ReturnType<typeof makeGrid>,
  origin: Cell,
): number[] => {
  const seeds: number[] = [];
  for (const {
    position: [x, y, z],
  } of product.playableMeta.lights) {
    seedCell(
      seeds,
      cells,
      Math.floor(x - origin[0]) + HALO,
      Math.floor(y - origin[1]) + HALO,
      Math.floor(z - origin[2]) + HALO,
    );
  }
  for (const room of product.grid.interiors ?? []) {
    for (const box of room.ir.boxes) {
      if (!box.lightSource) continue;
      const [x, y, z] = box.from_16.map(
        (lo, axis) => Math.floor((lo + box.to_16[axis]!) / (2 * SUBVOXEL_UNITS_PER_BLOCK)) + HALO,
      );
      seedCell(seeds, cells, x!, y!, z!);
    }
  }
  return seeds;
};

const shellAlbedoTile = (desc: BlockDescriptor, continuousBark: boolean): string =>
  continuousBark && desc.bark ? desc.side : desc.top;

const projectShell = (
  product: LightInputs,
  cells: ReturnType<typeof makeGrid>,
  seeds: number[],
): Float64Array => {
  const { grid, lighting } = product;
  const descs = grid.states.map(describeBlockState);
  const [w, h, d] = grid.size;
  const solidStates = new Set<number>();
  for (let i = 0; i < w * h * d; i += 1) {
    const state = grid.voxels[i]!;
    const x = i % w;
    const z = Math.floor(i / w) % d;
    const y = Math.floor(i / (w * d));
    const cell = cells.index(x + HALO, y + HALO, z + HALO);
    cells.sky[cell] = lighting.sky[i]!;
    if (state <= 0 || grid.customTags[i] !== null) continue;
    const desc = descs[state]!;
    if (desc.emissive || desc.layer === 'emissive') seeds.push(cell);
    if (desc.solidOpaque || desc.doorOpen === false) cells.lightOccluders[cell] = 1;
    if (desc.solidOpaque) {
      cells.materials[cell] = state;
      solidStates.add(state);
    }
  }
  const albedo = new Float64Array((descs.length - 1) * 3);
  const continuousBark = grid.auditProfile === 'tree';
  for (const state of solidStates) {
    const rgb = tileMeanSrgb(shellAlbedoTile(descs[state]!, continuousBark), product);
    if (rgb) albedo.set(rgb.map(srgbChannelToLinear), (state - 1) * 3);
  }
  return albedo;
};

export type StructureBatchLight = (
  batch: Pick<StructureBakedBatch, 'positions' | 'normals'>,
) => readonly number[];

/** Projects the shell, playable lights and interior emissive materials into one voxel field. */
export const prepareStructureLightBake = (product: LightInputs): StructureBatchLight => {
  const origin = structureFrameOffset(product.grid);
  const frame: VoxelFrame = { origin, step: [1, 1, 1], padding: [HALO, HALO, HALO] };
  const cells = makeGrid(product.grid.size);
  const seeds = collectSeeds(product, cells, origin);
  const albedo = projectShell(product, cells, seeds);
  const block =
    seeds.length > 0 ? propagateBlockLight(cells.size, cells.lightOccluders, seeds, 1) : null;
  const sampler = bakeVoxelBounce(
    {
      size: cells.size,
      columnAt: cells.columnAt,
      albedo,
      groundAlbedo: [0.16, 0.12, 0.08],
      skyAt: (column, idx) => column.sky[idx]!,
      blockAt: (x, y, z) => {
        const [w, h, d] = cells.size;
        return block && x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d
          ? block[cells.index(x, y, z)]!
          : 0;
      },
    },
    createVoxelScratch(product.grid.states.length - 1),
  );
  return ({ positions, normals }) => {
    const out: number[] = [];
    for (let i = 0; i < positions.length; i += 3) {
      const normal: Cell = [normals[i]!, normals[i + 1]!, normals[i + 2]!];
      appendLightRgba(sampler.vertexRgba(positions, i, normal, frame), out);
    }
    return out;
  };
};

type BakedBatchLayer = StructureBakedBatch['layer'];

export interface BatchDraft {
  readonly layer: BakedBatchLayer;
  readonly tileId: string;
  readonly textureId: string;
  readonly positions: GrowableFloat64;
  readonly normals: GrowableFloat64;
  readonly uvs: GrowableFloat64;
  readonly colors: GrowableFloat64;
  readonly indices: GrowableUint32;
}

export const createBatchDraft = (
  layer: BakedBatchLayer,
  tileId: string,
  textureId: string,
): BatchDraft => ({
  layer,
  tileId,
  textureId,
  ...createMeshBatchBuffers(),
});

export const finalizeBatchDraft = (batch: BatchDraft, originY = 0): StructureBakedBatch => ({
  layer: batch.layer,
  textureId: batch.textureId,
  ...finalizeMeshBatchBuffers(batch, originY),
  pomBounds: [],
});

export interface NonFullScratch {
  readonly from: [number, number, number];
  readonly to: [number, number, number];
  readonly uvs: number[];
  readonly colors: number[];
}

export const writeSpecBoxBounds = (
  from: [number, number, number],
  to: [number, number, number],
  pos: readonly [number, number, number],
  spec: {
    readonly from: readonly [number, number, number];
    readonly to: readonly [number, number, number];
  },
  hw: number,
  hd: number,
): void => {
  from[0] = pos[0] + spec.from[0] / 16 - hw;
  from[1] = pos[1] + spec.from[1] / 16;
  from[2] = pos[2] + spec.from[2] / 16 - hd;
  to[0] = pos[0] + spec.to[0] / 16 - hw;
  to[1] = pos[1] + spec.to[1] / 16;
  to[2] = pos[2] + spec.to[2] / 16 - hd;
};

export interface MeshCtx {
  readonly grid: StructureGrid;
  readonly descriptors: readonly BlockDescriptor[];
  readonly parsedStates: readonly CachedBlockState[];
  readonly lighting: StructureLightingField;
  readonly maxY: number;
  readonly batches: BatchStore;
}

/** Owns the primary key-indexed batch map and per-layer tile lookup index. */
export class BatchStore {
  readonly batches = new Map<string, BatchDraft>();
  private readonly byLayer: Record<BakedBatchLayer, Map<string, BatchDraft>> = {
    opaque: new Map(),
    cutout: new Map(),
    emissive: new Map(),
    translucent: new Map(),
  };

  get(layer: BakedBatchLayer, tileId: string): BatchDraft {
    const byTile = this.byLayer[layer];
    let batch = byTile.get(tileId);
    if (batch) return batch;
    const textureId = structureTileTextureId(layer, tileId);
    const key = `${layer}:${textureId}`;
    batch = this.batches.get(key);
    if (!batch) {
      batch = createBatchDraft(layer, tileId, textureId);
      this.batches.set(key, batch);
    }
    byTile.set(tileId, batch);
    return batch;
  }

  getOrCreateRaw(key: string, create: () => BatchDraft): BatchDraft {
    let batch = this.batches.get(key);
    if (!batch) {
      batch = create();
      this.batches.set(key, batch);
    }
    return batch;
  }

  values(): IterableIterator<BatchDraft> {
    return this.batches.values();
  }
}

export const pushQuad = (
  batch: BatchDraft,
  dir: CubeFaceDirection,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  uvs: readonly number[],
  colors: readonly number[],
  flip: boolean,
): void => {
  const base = batch.positions.length / 3;
  const { corners: t, normal: n } = CUBE_FACE_FRAMES[dir];
  const [fx, fy, fz] = from;
  const [tx, ty, tz] = to;
  const [nx, ny, nz] = n;
  batch.positions.push3(t[0]! ? tx : fx, t[1]! ? ty : fy, t[2]! ? tz : fz);
  batch.positions.push3(t[3]! ? tx : fx, t[4]! ? ty : fy, t[5]! ? tz : fz);
  batch.positions.push3(t[6]! ? tx : fx, t[7]! ? ty : fy, t[8]! ? tz : fz);
  batch.positions.push3(t[9]! ? tx : fx, t[10]! ? ty : fy, t[11]! ? tz : fz);
  for (let i = 0; i < 4; i += 1) batch.normals.push3(nx, ny, nz);
  for (let i = 0; i < 8; i += 2) batch.uvs.push2(uvs[i]!, uvs[i + 1]!);
  for (let i = 0; i < 12; i += 3) batch.colors.push3(colors[i]!, colors[i + 1]!, colors[i + 2]!);
  batch.indices.pushQuadIndices(base, flip);
};

export const pushOrientedQuad = (
  batch: BatchDraft,
  v0: readonly [number, number, number],
  v1: readonly [number, number, number],
  v2: readonly [number, number, number],
  v3: readonly [number, number, number],
  normal: readonly [number, number, number],
  uvs: readonly number[],
  colors: readonly number[],
): void => {
  const base = batch.positions.length / 3;
  batch.positions.push3(v0[0], v0[1], v0[2]);
  batch.positions.push3(v1[0], v1[1], v1[2]);
  batch.positions.push3(v2[0], v2[1], v2[2]);
  batch.positions.push3(v3[0], v3[1], v3[2]);
  for (let i = 0; i < 4; i += 1) batch.normals.push3(normal[0], normal[1], normal[2]);
  for (let i = 0; i < 8; i += 2) batch.uvs.push2(uvs[i]!, uvs[i + 1]!);
  for (let i = 0; i < 12; i += 3) batch.colors.push3(colors[i]!, colors[i + 1]!, colors[i + 2]!);
  batch.indices.pushQuadIndices(base, false);
};

export const buildBottomStairMask = (
  descriptors: readonly BlockDescriptor[],
  parsedStates: readonly CachedBlockState[],
): Uint8Array => {
  const out = new Uint8Array(descriptors.length);
  for (let v = 1; v < out.length; v += 1) {
    if (descriptors[v]!.shape === 'stair' && parsedStates[v]!.parsed.properties.half !== 'top') {
      out[v] = 1;
    }
  }
  return out;
};

export const buildMaskByPredicate = (
  descriptors: readonly BlockDescriptor[],
  pred: (desc: BlockDescriptor) => boolean,
): Uint8Array => {
  const out = new Uint8Array(descriptors.length);
  for (let v = 1; v < out.length; v += 1) {
    if (pred(descriptors[v]!)) out[v] = 1;
  }
  return out;
};

export const emitRuns = (
  u0: number,
  uLimit: number,
  ok: (u: number) => boolean,
  emit: (a: number, b: number) => number,
): number => {
  let count = 0;
  for (let u = u0; u < uLimit;) {
    if (!ok(u)) {
      u += 1;
      continue;
    }
    let u1 = u;
    while (u1 + 1 < uLimit && ok(u1 + 1)) u1 += 1;
    count += emit(u, u1);
    u = u1 + 1;
  }
  return count;
};
