import { WORLD_FACE_EDGE as edge } from '../../../../../library/sdk/spec/worldManifest';
import { classifyContact, packFaceEdgeWord, remapFaceEdgeToUv } from '../../../math/faceEdge';
import { VOXEL_AO_CURVE, voxelAoLevel } from '../../../math/voxelAo';
import type { CompiledModel } from '../../../model/compiled';
import { CUBE_FACE_FRAMES, mapCubeFaces } from '../../../model/scene';
import type { IntVec3 } from '../../../project/structure/contract';
import {
  emissionEmitsPointLight,
  hexToLinearRgb,
  linearRgbToHex,
  type EmissionRecord,
} from '../../../project/program/syntax/emission';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  type EmissiveAliases,
  type PlayableLight,
  type StructureBakedBatch,
  type StructureGrid,
  type StructureLightingField,
  type StructureProduct,
} from '../contract';
import { collectInteriorLights } from '../meta/playable';
import {
  DIR_OFFSETS6,
  nativeVoxelAt,
  ROOM_INSIDE,
  ROOM_NEAR,
  roomFlagsAt,
  structureFrameOffset,
} from '../spatial';
import { type BlockDescriptor } from '../tiles';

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

export const faceAo4 = (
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
export const writeVertexShade = (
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

/** Runtime light descriptor derived from a canonical linear `EmissionRecord`. */
interface ActiveLightDescriptor {
  readonly kind: PlayableLight['kind'];
  readonly color: string;
  readonly intensity: number;
  readonly radius: number;
}

const PROP_FALLBACK_EMISSION: EmissionRecord = Object.freeze({
  intensity: 0.95,
  color: Object.freeze(hexToLinearRgb('#6ee6f5') as [number, number, number]),
  radius: 6,
});

const PROP_FALLBACK_LIGHT: ActiveLightDescriptor = Object.freeze({
  kind: 'emissive_prop',
  color: '#6ee6f5',
  intensity: PROP_FALLBACK_EMISSION.intensity,
  radius: PROP_FALLBACK_EMISSION.radius,
});

const classifyBlockLightKind = (
  desc: BlockDescriptor,
  emission: EmissionRecord,
): PlayableLight['kind'] => {
  if (desc.interact === 'furnace' || (desc.furniture && !desc.overlay)) return 'hearth';
  if (desc.overlay && desc.passable) return 'torch';
  return emission.color[2] > emission.color[0] ? 'soul_lantern' : 'lantern';
};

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
): readonly (ActiveLightDescriptor | null)[] =>
  descs.map((desc) => {
    const emission = desc.emissive;
    if (!emissionEmitsPointLight(emission)) return null;
    return {
      kind: classifyBlockLightKind(desc, emission),
      color: linearRgbToHex(emission.color),
      intensity: emission.intensity,
      radius: emission.radius,
    };
  });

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
  stateProfiles: readonly (ActiveLightDescriptor | null)[],
  idx: number,
): ActiveLightDescriptor | null => {
  const v = grid.voxels[idx]!;
  if (v <= 0) return null;
  const tag = grid.customTags[idx]!;
  return stateProfiles[v] ?? (tag && emissiveAliases[tag] === true ? PROP_FALLBACK_LIGHT : null);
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
      id: `light_${x}_${y}_${z}`,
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
export const sampleSkyVisibility = (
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

export interface FaceShadeInfo {
  readonly aoCode: number;
  readonly flip: boolean;
  readonly skyByte: number;
  readonly colors: readonly number[];
}
