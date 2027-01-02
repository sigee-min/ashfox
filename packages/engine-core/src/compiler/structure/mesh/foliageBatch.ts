import { CUBE_FACE_FRAMES } from '../../../model/scene';
import { consumeGreedyRectangle } from '../../../math/greedyRectangle';
import { closedLeafTile, isClosedLeaf } from '../../../textures/surface/materials/shared';
import { writeSliceBounds } from './greedyMask';
import { cellIndices, readCell } from '../bricks';
import {
  computeCanopyVolumeField,
  CANOPY_MAX_DEPTH,
} from '../../../../../library/sdk/spec/voxelGi';
import { hash3d } from '../../../math/noise';
import type { AshfoxBlockSettings } from '../../../settings/index';
import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import type { StructureBakedBatch, StructureGrid, StructureLightingField } from '../contract';
import { DIRS6 } from '../spatial';
import type { BlockDescriptor } from '../tiles';
import { buildPackedStructureAtlases, tileLayerKey } from './atlasSheet';
import { BatchStore } from './batch';
import { emitRankedSprigs } from './sprigLod';
import { crownNormal, SHADE_LIGHT } from './sprigs';
import type { Vec3 } from '../../../model/identity';
import { sampleSkyVisibilitySmooth } from './lighting';

function leafNeighbour(
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  x: number,
  y: number,
  z: number,
) {
  const [w, , d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= maxY || z < 0 || z >= d) return;
  const i = (y * d + z) * w + x;
  const desc = descriptors[readCell(grid.voxels, i)];
  if (!grid.customTags.has(i) && desc?.shape === 'full' && (desc.foliage || desc.solidOpaque))
    return desc;
}

function swayStream(ctx: FoliageEmitCtx, tile: string) {
  const key = tileLayerKey('cutout', tile);
  let uv = ctx.uv1ByKey.get(key);
  if (!uv) ctx.uv1ByKey.set(key, (uv = []));
  return uv;
}

const LEAF_TILE_UV_INSET = 0.005;
const LEAF_TILE_UV_SPAN = 1 - LEAF_TILE_UV_INSET * 2;
// Choose a starting corner and traversal direction. Geometry, winding and sway stay put.
const leafOrientations = Array.from({ length: 8 }, (_, transform) => {
  const corners = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  return corners.flatMap((_, i) => corners[(transform + (transform < 4 ? i : -i)) & 3]!);
});

const leafTurn = (seed: number, x: number, y: number, z: number, dir: (typeof DIRS6)[number]) => {
  // Keep handedness constant across a plane so adjacent crowns cannot form mirror pairs.
  const [nx, ny, nz] = CUBE_FACE_FRAMES[dir].normal;
  const plane = x * nx + y * ny + z * nz;
  const faceSeed = seed ^ DIRS6.indexOf(dir);
  const mirror = hash3d(plane, 0, 0, faceSeed) < 0.5 ? 0 : 4;
  const offset = Math.floor(hash3d(x, y, z, faceSeed) * 4);
  return mirror + ((x + y + z + offset) & 3);
};

function* foliageIndices(
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
) {
  const [w, , d] = grid.size;
  for (const idx of cellIndices(grid.voxels, 1)) {
    if (idx >= maxY * w * d) break;
    if (!grid.customTags.has(idx) && descriptors[readCell(grid.voxels, idx)]!.foliage) yield idx;
  }
}

interface FoliageEmitCtx {
  readonly grid: StructureGrid;
  readonly lighting: StructureLightingField;
  readonly descriptors: readonly BlockDescriptor[];
  readonly maxY: number;
  readonly hw: number;
  readonly hd: number;
  readonly originY: number;
  readonly canopy: ReturnType<typeof buildFoliageCanopy>;
  readonly store: BatchStore;
  readonly from: [number, number, number];
  readonly to: [number, number, number];
  readonly tiers: Map<string, number[]>;
  readonly uv1ByKey: Map<string, number[]>;
}

const emitFoliageFace = (
  ctx: FoliageEmitCtx,
  dir: (typeof DIRS6)[number],
  tileId: string,
  sx: number,
  sy: number,
  sz: number,
  turn: number,
  interior = false,
): void => {
  const draft = ctx.store.get('cutout', tileId);
  const base = draft.positions.length / 3;
  const uv = swayStream(ctx, tileId);
  const corners = CUBE_FACE_FRAMES[dir].corners;
  const coords = leafOrientations[turn]!;
  const ao = ctx.canopy(sx, sy, sz)!.ao;
  for (let i = 0; i < 4; i++) {
    const px = corners[i * 3] ? ctx.to[0] : ctx.from[0];
    const py = corners[i * 3 + 1] ? ctx.to[1] : ctx.from[1];
    const pz = corners[i * 3 + 2] ? ctx.to[2] : ctx.from[2];
    const n = crownNormal(
      ctx.canopy,
      Math.round(px + ctx.hw),
      Math.round(py),
      Math.round(pz + ctx.hd),
    );
    const visibility = ao * sampleSkyVisibilitySmooth(ctx.lighting, px + ctx.hw, py, pz + ctx.hd);
    // The closed species tile already shades the second layer behind its blades.
    const light = interior ? SHADE_LIGHT[0] + SHADE_LIGHT[1] * visibility : visibility;
    draft.positions.push3(px, py, pz);
    draft.normals.push3(...n);
    draft.colors.push3(light, light, light);
    draft.uvs.push2(coords[i * 2]!, coords[i * 2 + 1]!);
    uv.push(0, 0);
  }
  draft.indices.pushQuadIndices(base, false);
};

function emitSprigs(ctx: FoliageEmitCtx, pos: Vec3, tile: string, solid: number, mask: number) {
  const [x, y, z] = pos;
  const draft = ctx.store.get('cutout', tile);
  const uv = swayStream(ctx, tile);
  let tiers = ctx.tiers.get(tile);
  if (!tiers) ctx.tiers.set(tile, (tiers = []));
  const ao = ctx.canopy(x, y, z)!.ao;
  const levels = emitRankedSprigs(
    pos,
    ctx.originY,
    ctx.canopy,
    solid,
    mask,
    (dx, dy, dz, n, u, v, light) => {
      const px = x + 0.5 + dx,
        py = y + 0.5 + dy,
        pz = z + 0.5 + dz;
      const value = ao * sampleSkyVisibilitySmooth(ctx.lighting, px, py, pz) * light;
      draft.positions.push3(px - ctx.hw, py, pz - ctx.hd);
      draft.normals.push3(...n);
      draft.colors.push3(value, value, value);
      draft.uvs.push2(u, v);
      uv.push(0, (1 - v) * 0.65);
    },
    () => {
      draft.indices.pushQuadIndices(draft.positions.length / 3 - 4, false);
    },
  );
  tiers.push(...levels);
}

const RECESS = 0.33;

// Subtract the neighbour's cross-section from this face. Peel one strip
// at a time, keeping only the overlap for the next cut.
function emitBacking(
  ctx: FoliageEmitCtx,
  pos: Vec3,
  dir: (typeof DIRS6)[number],
  tile: string,
  mask: number,
  solid: number,
) {
  const [x, y, z] = pos;
  const {
    normal: [dx, dy, dz],
    bit,
    axes: [axis, u, v],
  } = CUBE_FACE_FRAMES[dir];
  const adjacent = (mask | solid) & bit ? undefined : crownExposure(ctx, [x + dx, y + dy, z + dz]);
  const strips = adjacent ? adjacent.mask & ~mask : 0;
  if (adjacent && !strips) return;
  writeSliceBounds(axis, pos[axis], pos[u], pos[v], 1, 1, ctx.hw, ctx.hd, ctx.from, ctx.to);
  const turn = leafTurn(ctx.grid.seed, x, y, z, dir);
  const emit = () => emitFoliageFace(ctx, dir, closedLeafTile(tile), x, y, z, turn, true);
  for (const side of DIRS6) {
    const {
      bit,
      axes: [a],
      normalSign,
    } = CUBE_FACE_FRAMES[side];
    if (!(mask & bit)) continue;
    const edge = normalSign > 0 ? ctx.to : ctx.from;
    edge[a] -= normalSign * RECESS;
  }
  if (!adjacent) return emit();
  for (const side of DIRS6) {
    const {
      bit,
      axes: [a],
      normalSign,
    } = CUBE_FACE_FRAMES[side];
    if (a === axis || !(strips & bit)) continue;
    const [edge, other] =
      normalSign > 0 ? ([ctx.to, ctx.from] as const) : ([ctx.from, ctx.to] as const);
    const end = other[a];
    other[a] = edge[a] - normalSign * RECESS;
    emit();
    edge[a] = other[a];
    other[a] = end;
  }
}

function crownExposure({ grid, descriptors, maxY }: FoliageEmitCtx, [x, y, z]: Vec3) {
  let mask = 0,
    solid = 0;
  for (const dir of DIRS6) {
    const {
      normal: [dx, dy, dz],
      bit,
    } = CUBE_FACE_FRAMES[dir];
    const neighbour = leafNeighbour(grid, descriptors, maxY, x + dx, y + dy, z + dz);
    if (neighbour?.solidOpaque) solid |= bit;
    if (neighbour) continue;
    mask |= bit;
  }
  return { mask, solid };
}

type Planes = Map<number, Map<string, [number, number][]>>;
function crownPlane(planes: Planes, slice: number, key: string) {
  let plane = planes.get(slice);
  if (!plane) planes.set(slice, (plane = new Map()));
  let cells = plane.get(key);
  if (!cells) plane.set(key, (cells = []));
  return cells;
}

function emitCrown(near: FoliageEmitCtx, shell: FoliageEmitCtx) {
  const { grid, descriptors, maxY } = near;
  const [w, , d] = grid.size;
  const plans = DIRS6.map((): Planes => new Map());
  for (const i of foliageIndices(grid, descriptors, maxY)) {
    const x = i % w,
      y = Math.floor(i / (w * d)),
      z = Math.floor(i / w) % d;
    const pos = [x, y, z] as const;
    const desc = descriptors[readCell(grid.voxels, i)]!;
    const { mask, solid } = crownExposure(near, pos);
    if (mask) emitSprigs(near, pos, desc.side, solid, mask);
    for (const dir of DIRS6) {
      const {
        axes: [axis, u, v],
        opposite,
        bit,
        index,
      } = CUBE_FACE_FRAMES[dir];
      const tile = dir === 'up' ? desc.top : dir === 'down' ? desc.bottom : desc.side;
      if (mask !== 63) emitBacking(near, pos, dir, tile, mask, solid);
      if (!(mask & bit)) continue;
      const planes = plans[index]!;
      const backed = !(mask & CUBE_FACE_FRAMES[opposite].bit);
      const key = backed ? closedLeafTile(tile) : tile;
      const turn = leafTurn(grid.seed, x, y, z, dir);
      crownPlane(planes, pos[axis], key).push([pos[v] * grid.size[u] + pos[u], turn]);
    }
  }
  DIRS6.forEach((dir, index) => mergeCrownPlanes(shell, dir, plans[index]!));
}
function mergeCrownPlanes(shell: FoliageEmitCtx, dir: (typeof DIRS6)[number], planes: Planes) {
  const { grid, hw, hd } = shell;
  const [axis, u, v] = CUBE_FACE_FRAMES[dir].axes;
  const width = grid.size[u],
    height = grid.size[v];
  if (!planes.size) return;
  const mask = new Int32Array(width * height);
  for (const [slice, plane] of planes)
    for (const [tile, cells] of plane) {
      for (const [i, turn] of cells) mask[i] = turn + 1;
      for (const [i, turn] of cells.sort((a, b) => a[0] - b[0])) {
        if (!mask[i]) continue;
        const a = i % width,
          b = Math.floor(i / width);
        const span = consumeGreedyRectangle(
          mask,
          width,
          i,
          Math.min(255, width - a),
          Math.min(255, height - b),
        );
        writeSliceBounds(
          axis,
          slice,
          a,
          b,
          span >>> 16,
          span & 65535,
          hw,
          hd,
          shell.from,
          shell.to,
        );
        const x = shell.from[0] + hw,
          y = shell.from[1],
          z = shell.from[2] + hd;
        emitFoliageFace(shell, dir, tile, x, y, z, turn);
      }
    }
}

const packFoliageDrafts = (
  ctx: FoliageEmitCtx,
  atlas: ReturnType<typeof buildPackedStructureAtlases>,
  keep?: number[],
): StructureBakedBatch => {
  const positions: number[] = [];
  const normals: number[] = [];
  const outUvs: number[] = [];
  const outUv1: number[] = [];
  const outColors: number[] = [];
  const indices: number[] = [];
  let textureId = '';
  const drafts = [...ctx.store.batches.values()];
  let frondCount = 0;
  if (keep) drafts.sort((a, b) => Number(isClosedLeaf(a.tileId)) - Number(isClosedLeaf(b.tileId)));
  for (const draft of drafts) {
    if (keep && !isClosedLeaf(draft.tileId)) {
      for (const tier of ctx.tiers.get(draft.tileId)!) keep.push(tier);
      frondCount = keep.length;
    }
    if (draft.indices.length === 0) continue;
    const key = tileLayerKey('cutout', draft.tileId);
    const rect = atlas.rects.get(key)!;
    textureId = rect.textureId;
    const baseVert = positions.length / 3;
    const posArr = draft.positions.subarray();
    const normArr = draft.normals.subarray();
    const uvArr = draft.uvs.subarray();
    const colArr = draft.colors.subarray();
    const idxArr = draft.indices.subarray();
    const vertCount = posArr.length / 3;
    for (let i = 0; i < vertCount; i += 1) {
      positions.push(posArr[i * 3]!, posArr[i * 3 + 1]! + ctx.originY, posArr[i * 3 + 2]!);
      normals.push(normArr[i * 3]!, normArr[i * 3 + 1]!, normArr[i * 3 + 2]!);
      const u = LEAF_TILE_UV_INSET + uvArr[i * 2]! * LEAF_TILE_UV_SPAN;
      const v = LEAF_TILE_UV_INSET + uvArr[i * 2 + 1]! * LEAF_TILE_UV_SPAN;
      outUvs.push(rect.u0 + u * rect.uSpan, rect.v0 + v * rect.vSpan);
      outColors.push(colArr[i * 3]!, colArr[i * 3 + 1]!, colArr[i * 3 + 2]!);
    }
    const uv1 = ctx.uv1ByKey.get(key)!;
    for (let i = 0; i < uv1.length; i += 1) outUv1.push(uv1[i]!);
    for (let i = 0; i < idxArr.length; i += 1) indices.push(idxArr[i]! + baseVert);
  }
  return {
    layer: 'cutout',
    isFoliage: true,
    frondCount,
    textureId,
    pomBounds: [],
    positions,
    normals,
    uvs: outUvs,
    uv1: outUv1,
    colors: outColors,
    indices,
  };
};

const buildFoliageCanopy = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
) => {
  const [w, , d] = grid.size,
    h = maxY;
  const bins = new Map<string, number[]>();
  const leaves = foliageIndices(grid, descriptors, maxY);
  for (const i of leaves) {
    const k = [(i % w) >> 4, Math.floor(i / (w * d)) >> 4, (Math.floor(i / w) % d) >> 4].join();
    let list = bins.get(k);
    if (!list) bins.set(k, (list = []));
    list.push(i);
  }
  const result = new Map<number, { ao: number; depth: number }>();
  for (const list of bins.values()) {
    const first = list[0]!,
      r = CANOPY_MAX_DEPTH + 1;
    const ox = (first % w) & ~15,
      oy = Math.floor(first / (w * d)) & ~15,
      oz = (Math.floor(first / w) % d) & ~15;
    const x0 = Math.max(0, ox - r),
      y0 = Math.max(0, oy - r),
      z0 = Math.max(0, oz - r);
    const idx = (x: number, y: number, z: number) => ((y + y0) * d + z + z0) * w + x + x0;
    const desc = (i: number) =>
      grid.customTags.has(i) ? undefined : descriptors[readCell(grid.voxels, i)];
    const window = computeCanopyVolumeField(
      Math.min(w, ox + 16 + r) - x0,
      Math.min(h, oy + 16 + r) - y0,
      Math.min(d, oz + 16 + r) - z0,
      (x, y, z) => !!desc(idx(x, y, z))?.foliage,
      (x, y, z) => !!desc(idx(x, y, z))?.solidOpaque,
    );
    for (const i of list) {
      const x = (i % w) - x0,
        z = (Math.floor(i / w) % d) - z0,
        y = Math.floor(i / (w * d)) - y0;
      const j = (z * window.strideX + x) * window.height + y;
      result.set(i, { ao: window.interiorAo[j]!, depth: window.depth[j]! });
    }
  }
  return (x: number, y: number, z: number) =>
    x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d
      ? undefined
      : result.get((y * d + z) * w + x);
};

export const emitVoxelFoliageBatch = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lighting: StructureLightingField,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  blockSettings: AshfoxBlockSettings,
) => {
  const [w, , d] = grid.size;
  const canopy = buildFoliageCanopy(grid, descriptors, maxY);
  const ctx: FoliageEmitCtx = {
    grid,
    lighting,
    descriptors,
    maxY,
    hw: w * 0.5,
    hd: d * 0.5,
    originY: grid.originY ?? 0,
    canopy,
    store: new BatchStore(),
    from: [0, 0, 0],
    to: [0, 0, 0],
    tiers: new Map(),
    uv1ByKey: new Map(),
  };
  const shell: FoliageEmitCtx = { ...ctx, store: new BatchStore(), uv1ByKey: new Map() };
  emitCrown(ctx, shell);
  if (!ctx.store.batches.size) return;
  const requests = Array.from(
    new Map([...ctx.store.batches, ...shell.store.batches]).values(),
    ({ tileId }) => ({
      layer: 'cutout' as const,
      tileId,
    }),
  );
  const atlas = buildPackedStructureAtlases(requests, catalog, blockSettings, 'struct_leaf_atlas');
  const tiers: number[] = [];
  const near = packFoliageDrafts(ctx, atlas, tiers);

  return {
    near,
    middle: crownSubset(near, tiers, 1),
    far: crownSubset(near, tiers, 2),
    shell: packFoliageDrafts(shell, atlas),
    textures: atlas.textures,
  };
};

// Folded wings are contiguous quads. Copy the surviving vertices unchanged,
// including the rooted wind weights, before the shared closed shell.
function crownSubset(
  near: StructureBakedBatch,
  tiers: readonly number[],
  level: 1 | 2,
): StructureBakedBatch {
  const wings = tiers.flatMap((tier, i) => (tier >= level ? [i] : []));
  const frondCount = wings.length;
  for (let i = tiers.length; i < near.indices.length / 6; i++) wings.push(i);
  const select = (source: readonly number[], stride: number, gain = 1) => {
    const values: number[] = [];
    for (const i of wings) {
      const scale = i < tiers.length ? 1 : gain;
      for (let j = 0; j < stride; j++) values.push(source[i * stride + j]! * scale);
    }
    return values;
  };
  const indices: number[] = [];
  for (let i = 0; i < wings.length; i++) {
    const a = i * 4;
    indices.push(a, a + 1, a + 2, a, a + 2, a + 3);
  }
  // As the exterior thins, the visible backing represents sunlit foliage.
  return {
    ...near,
    frondCount,
    positions: select(near.positions, 12),
    normals: select(near.normals, 12),
    colors: select(near.colors, 12, level === 1 ? 10 : 14),
    uvs: select(near.uvs, 8),
    uv1: select(near.uv1!, 8),
    indices,
  };
}
