import type { CompiledModel } from '../../../model/compiled';
import type { CubeFaceDirection } from '../../../model/scene';
import type { IntVec3 } from '../../../project/structure/contract';
import type { BlockDescriptor } from '../tiles/blocks';
import { isFoliageTile } from '../tiles/treeBlocks';
import type { PlayableLight, StructureGrid, StructureLightingField } from '../contract';
import { DIR_OFFSETS6 } from '../gridQuery';
import { aoQuadFlip } from '../../../math/voxelAo';
import { collectInteriorLights } from '../meta/interiorLights';
import { structureFrameOffset } from '../meta/frame';
import {
  faceAo4,
  quantizeFaceTint,
  sampleVertexWeather,
  writeVertexShade,
  type VertexWeatherSample,
} from '../weather/vertexWeather';

interface FaceBasis {
  readonly normal: IntVec3;
  readonly uAxis: IntVec3;
  readonly vAxis: IntVec3;
}

/**
 * Face frames only. No per-direction shade lives here: COLOR_0 carries albedo tint and
 * view-independent occlusion, and the engine lights each face from its normal.
 */
export const FACE_BASIS: Readonly<Record<CubeFaceDirection, FaceBasis>> = {
  north: { normal: [0, 0, -1], uAxis: [-1, 0, 0], vAxis: [0, 1, 0] },
  south: { normal: [0, 0, 1], uAxis: [1, 0, 0], vAxis: [0, 1, 0] },
  east: { normal: [1, 0, 0], uAxis: [0, 0, -1], vAxis: [0, 1, 0] },
  west: { normal: [-1, 0, 0], uAxis: [0, 0, 1], vAxis: [0, 1, 0] },
  up: { normal: [0, 1, 0], uAxis: [1, 0, 0], vAxis: [0, 0, -1] },
  down: { normal: [0, -1, 0], uAxis: [1, 0, 0], vAxis: [0, 0, 1] },
};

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
  rune: profile('emissive_prop', '#6ee6f5', 0.95, 6),
  lantern: profile('lantern', '#ffd080', 1.2, 8),
  hearth: profile('hearth', '#ffa555', 1.35, 9),
  furnace: profile('hearth', '#ff964b', 0.95, 6),
  torch: profile('torch', '#ffc36e', 0.95, 6),
} as const satisfies Record<string, EmissiveProfile>;

const emissiveProfileForTag = (tag: string, desc: BlockDescriptor): EmissiveProfile | null => {
  if (tag.includes('soul')) return PROFILES.soul;
  if (tag.includes('rune')) return PROFILES.rune;
  if (tag.includes('lantern') || tag.includes('lamp')) return PROFILES.lantern;
  return desc.emissive ? PROFILES[desc.emissive] : null;
};

const collectEmissiveAliases = (
  customModels: Readonly<Record<string, CompiledModel>>,
): ReadonlySet<string> => {
  const aliases = new Set<string>();
  for (const [alias, model] of Object.entries(customModels)) {
    for (const tex of Object.values(model.textures)) {
      if (tex.renderMode === 'emissive') {
        aliases.add(alias);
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
    if (v > 0 && isFoliageTile(ctx.descs[v]!.top)) light = Math.max(64, light - 56);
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
  descs: readonly BlockDescriptor[],
  emissiveAliases: ReadonlySet<string>,
  stateProfiles: readonly (EmissiveProfile | null)[],
  idx: number,
): EmissiveProfile | null => {
  const v = grid.voxels[idx]!;
  if (v <= 0) return null;
  const tag = grid.customTags[idx]!;
  if (!tag) return stateProfiles[v]!;
  return emissiveProfileForTag(tag, descs[v]!) ?? (emissiveAliases.has(tag) ? PROFILES.rune : null);
};

/** Emits one runtime light descriptor per emissive block or prop; nothing is baked into COLOR_0. */
const collectBlockLights = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  customModels: Readonly<Record<string, CompiledModel>>,
): readonly PlayableLight[] => {
  const [w, h, d] = grid.size;
  const [dx, dy, dz] = structureFrameOffset(grid);
  const emissiveAliases = collectEmissiveAliases(customModels);
  const stateProfiles = precomputeStateProfiles(descs);
  const lights: PlayableLight[] = [];
  for (let idx = 0; idx < w * h * d; idx += 1) {
    const active = lightProfileAt(grid, descs, emissiveAliases, stateProfiles, idx);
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

/**
 * Sky visibility (view-independent occlusion) plus the runtime light descriptors. Block,
 * torch, window and interior bounce light are never baked: the engine lights the structure
 * from the compiled light descriptors.
 */
export const computeStructureLighting = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  customModels: Readonly<Record<string, CompiledModel>> = {},
): {
  readonly lighting: StructureLightingField;
  readonly lights: readonly PlayableLight[];
} => {
  const sky = new Uint8Array(grid.size[0] * grid.size[1] * grid.size[2]);
  floodSkyLight(grid, descs, sky, createRingQueue(sky.length));
  return {
    lighting: { size: grid.size, sky },
    lights: collectInteriorLights(grid, collectBlockLights(grid, descs, customModels)),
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
  readonly quantizedTint: number;
  readonly colors: readonly number[];
}

export interface MutableFaceShadeInfo {
  aoCode: number;
  flip: boolean;
  quantizedTint: number;
  colors: number[];
}

export const SHARED_FACE_SHADE: MutableFaceShadeInfo = {
  aoCode: 0,
  flip: false,
  quantizedTint: 32767,
  colors: [],
};

const EMISSIVE_FACE_SHADE: FaceShadeInfo = Object.freeze({
  aoCode: 0,
  flip: false,
  quantizedTint: 32767,
  colors: Object.freeze([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]),
});

const WEATHER_SCRATCH: VertexWeatherSample = { r: 1, g: 1, b: 1, bucket: 0 };

const writeShadeOut = (
  aoCode: number,
  flip: boolean,
  quantizedTint: number,
  colors: number[],
  outShade?: MutableFaceShadeInfo,
): FaceShadeInfo => {
  if (!outShade) return { aoCode, flip, quantizedTint, colors };
  outShade.aoCode = aoCode;
  outShade.flip = flip;
  outShade.quantizedTint = quantizedTint;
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
    return writeShadeOut(0, false, 32767, outColors, outShade);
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
  sampleVertexWeather(grid, descs, lighting, x, y, z, sx, sy, sz, dir, WEATHER_SCRATCH);
  const fr = sky * WEATHER_SCRATCH.r;
  const fg = sky * WEATHER_SCRATCH.g;
  const fb = sky * WEATHER_SCRATCH.b;
  const colors = outColors ?? new Array<number>(12);
  writeVertexShade(colors, 0, fr, fg, fb, ao0);
  writeVertexShade(colors, 3, fr, fg, fb, ao1);
  writeVertexShade(colors, 6, fr, fg, fb, ao2);
  writeVertexShade(colors, 9, fr, fg, fb, ao3);
  return writeShadeOut(
    (ao0 << 6) | (ao1 << 4) | (ao2 << 2) | ao3,
    aoQuadFlip(ao0, ao1, ao2, ao3),
    quantizeFaceTint(fr, fg, fb, WEATHER_SCRATCH.bucket),
    colors,
    outShade,
  );
};

export const FACE_CORNER_TABLE: Readonly<Record<CubeFaceDirection, readonly number[]>> = {
  north: [1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0],
  south: [0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1],
  east: [1, 0, 1, 1, 0, 0, 1, 1, 0, 1, 1, 1],
  west: [0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 1, 0],
  up: [0, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 0],
  down: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1],
};
