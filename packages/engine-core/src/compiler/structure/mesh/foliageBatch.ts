import { CUBE_FACE_FRAMES } from '../../../model/scene';
import { consumeGreedyRectangle } from '../../../math/greedyRectangle';
import { closedLeafTile } from '../../../textures/surface/materials/shared';
import { writeSliceBounds } from './greedyMask';
import { cellIndices, readCell } from '../bricks';
import { clamp01 } from '@ashfox/internal-contracts';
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
import { BatchStore, pushQuad } from './batch';
import { computeFaceShade, type MutableFaceShadeInfo } from './lightBake';
import { FACE_BASIS } from './lighting';

function backsLeaf(
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  x: number,
  y: number,
  z: number,
) {
  const [w, , d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= maxY || z < 0 || z >= d) return false;
  const i = (y * d + z) * w + x;
  const desc = descriptors[readCell(grid.voxels, i)];
  return !grid.customTags.has(i) && desc?.shape === 'full' && (desc.foliage || desc.solidOpaque);
}

const writeLeafSwayUv1 = (
  out: number[],
  fromY: number,
  toY: number,
  dir: (typeof DIRS6)[number],
  groundY: number,
  seed: number,
): void => {
  const phase = (seed & 0xfff) / 4096;
  const pack = (y: number): readonly [number, number] => {
    const h = Math.max(0.25, y - groundY);
    const sway = clamp01(h / 10) * 0.65;
    return [Math.round(h * 64) + phase, sway];
  };
  const low = pack(fromY);
  const high = pack(toY);
  if (dir === 'up') {
    out.push(high[0], high[1], high[0], high[1], high[0], high[1], high[0], high[1]);
  } else if (dir === 'down') {
    out.push(low[0], low[1], low[0], low[1], low[0], low[1], low[0], low[1]);
  } else {
    const corners = FACE_BASIS[dir].corners;
    for (let i = 0; i < 4; i += 1) {
      const p = corners[i * 3 + 1] === 1 ? high : low;
      out.push(p[0], p[1]);
    }
  }
};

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
  const [nx, ny, nz] = FACE_BASIS[dir].normal;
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
  readonly colors: number[];
  readonly shadeScratch: MutableFaceShadeInfo;
  readonly from: [number, number, number];
  readonly to: [number, number, number];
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
): void => {
  const shade = computeFaceShade(
    ctx.grid,
    ctx.descriptors,
    ctx.lighting,
    sx,
    sy,
    sz,
    dir,
    false,
    ctx.maxY,
    true,
    ctx.colors,
    ctx.shadeScratch,
  );
  const interiorAo = ctx.canopy(sx, sy, sz);
  for (let i = 0; i < 12; i += 1) ctx.colors[i] = ctx.colors[i]! * interiorAo;
  const draft = ctx.store.get('cutout', tileId);
  pushQuad(draft, dir, ctx.from, ctx.to, leafOrientations[turn]!, ctx.colors, shade.flip);
  const key = tileLayerKey('cutout', tileId);
  let uv1 = ctx.uv1ByKey.get(key);
  if (!uv1) {
    uv1 = [];
    ctx.uv1ByKey.set(key, uv1);
  }
  writeLeafSwayUv1(uv1, ctx.from[1] + ctx.originY, ctx.to[1] + ctx.originY, dir, 0, ctx.grid.seed);
};

// Build the two index streams from the same classified face keys. Only coplanar
// faces of the same species, backing and UV orientation may form a distant rectangle.
function emitCrown(near: FoliageEmitCtx, shell: FoliageEmitCtx) {
  const { grid, descriptors, maxY, hw, hd } = near;
  const [w, , d] = grid.size;
  const leaves = Array.from(foliageIndices(grid, descriptors, maxY));
  for (const dir of DIRS6) {
    const [axis, u, v] = CUBE_FACE_FRAMES[dir].axes;
    const width = grid.size[u];
    const [dx, dy, dz] = FACE_BASIS[dir].normal;
    const planes = new Map<number, Map<string, [number, number][]>>();
    for (const i of leaves) {
      const x = i % w,
        y = Math.floor(i / (w * d)),
        z = Math.floor(i / w) % d;
      if (backsLeaf(grid, descriptors, maxY, x + dx, y + dy, z + dz)) continue;
      const desc = descriptors[readCell(grid.voxels, i)]!;
      const tile = dir === 'up' ? desc.top : dir === 'down' ? desc.bottom : desc.side;
      const key = backsLeaf(grid, descriptors, maxY, x - dx, y - dy, z - dz)
        ? closedLeafTile(tile)
        : tile;
      const pos = [x, y, z] as const;
      let plane = planes.get(pos[axis]);
      if (!plane) planes.set(pos[axis], (plane = new Map()));
      let cells = plane.get(key);
      if (!cells) plane.set(key, (cells = []));
      const turn = leafTurn(grid.seed, x, y, z, dir);
      cells.push([pos[v] * width + pos[u], turn]);
      writeSliceBounds(axis, pos[axis], pos[u], pos[v], 1, 1, hw, hd, near.from, near.to);
      emitFoliageFace(near, dir, key, x, y, z, turn);
    }
    mergeCrownPlanes(shell, dir, planes);
  }
}
function mergeCrownPlanes(
  shell: FoliageEmitCtx,
  dir: (typeof DIRS6)[number],
  planes: Map<number, Map<string, [number, number][]>>,
) {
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
): StructureBakedBatch => {
  const positions: number[] = [];
  const normals: number[] = [];
  const outUvs: number[] = [];
  const outUv1: number[] = [];
  const outColors: number[] = [];
  const indices: number[] = [];
  let textureId = '';
  for (const draft of ctx.store.batches.values()) {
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
  const result = new Map<number, number>();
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
      result.set(i, window.interiorAo[j]!);
    }
  }
  return (x: number, y: number, z: number) => result.get((y * d + z) * w + x)!;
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
  const colors = new Array<number>(12);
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
    colors,
    shadeScratch: { aoCode: 0, flip: false, skyByte: 255, colors },
    from: [0, 0, 0],
    to: [0, 0, 0],
    uv1ByKey: new Map<string, number[]>(),
  };
  const shell: FoliageEmitCtx = { ...ctx, store: new BatchStore(), uv1ByKey: new Map() };
  emitCrown(ctx, shell);
  if (!ctx.store.batches.size) return;
  const requests = Array.from(ctx.store.batches.values(), ({ tileId }) => ({
    layer: 'cutout' as const,
    tileId,
  }));
  const atlas = buildPackedStructureAtlases(requests, catalog, blockSettings, 'struct_leaf_atlas');
  return {
    near: packFoliageDrafts(ctx, atlas),
    shell: packFoliageDrafts(shell, atlas),
    textures: atlas.textures,
  };
};
