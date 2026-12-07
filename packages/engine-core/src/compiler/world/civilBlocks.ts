import type { CardinalFacing } from '../../project/structure/contract';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldZ3BlockColumn,
  WorldZ3CivilBlocks,
  WorldZ3TileRole,
  WorldZ3VoxelBlock,
  WorldZ3VoxelStep,
} from './contract';
import { gridWorldCoord, sampleGridBilinear, sampleVoxelColumnElevation } from './noise';
import { collectRoadSlopeBlocks } from './roadSlabs';

interface CivilBlocksInput {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly bridges: readonly WorldCompiledBridge[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly caves?: readonly WorldCompiledCave[];
  readonly heights: Float32Array;
  readonly baseHeights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly seaLevel: number;
  readonly cavePortalMask?: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly chunkSize: number;
}

const cardinalDegFromVec = (dx: number, dz: number): 0 | 90 | 180 | 270 => {
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 90 : 270;
  return dz >= 0 ? 180 : 0;
};

const cardinalFacingFromVec = (dx: number, dz: number): CardinalFacing => {
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'east' : 'west';
  return dz >= 0 ? 'south' : 'north';
};

const pushColBlocks = (
  blocks: WorldZ3VoxelBlock[],
  x: number,
  z: number,
  minY: number,
  maxY: number,
  tile: WorldZ3TileRole,
  kind: WorldZ3VoxelBlock['kind'],
  ownerId: string,
): void => {
  for (let y = minY; y <= maxY; y += 1) {
    blocks.push({ x, y, z, shape: 'full', tile, facing: 0, kind, ownerId });
  }
};

const emitBoxFoundation = (
  ownerId: string,
  pos: readonly [number, number, number],
  facingDeg: number,
  footprint: readonly [number, number],
  padY: number,
  input: CivilBlocksInput,
  foundations: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const rot90 = ((Math.round(facingDeg / 90) % 2) + 2) % 2 === 1;
  const rw = rot90 ? footprint[1] : footprint[0];
  const rd = rot90 ? footprint[0] : footprint[1];
  const minX = Math.floor(pos[0] - rw * 0.5);
  const maxX = Math.ceil(pos[0] + rw * 0.5) - 1;
  const minZ = Math.floor(pos[2] - rd * 0.5);
  const maxZ = Math.ceil(pos[2] + rd * 0.5) - 1;
  const topY = Math.round(padY) - 1;
  for (let iz = minZ; iz <= maxZ; iz += 1) {
    for (let ix = minX; ix <= maxX; ix += 1) {
      const rawY = Math.round(
        sampleGridBilinear(input.baseHeights, input.gridSize, input.size, ix + 0.5, iz + 0.5),
      );
      const curY = sampleVoxelColumnElevation(
        input.heights,
        input.gridSize,
        input.size,
        input.chunkSize,
        ix,
        iz,
      );
      const minY = Math.min(topY, rawY, curY);
      foundations.push({ x: ix, z: iz, minY, maxY: topY, kind: 'foundation', ownerId });
      pushColBlocks(blocks, ix, iz, minY, topY, 'stone_brick', 'foundation', ownerId);
    }
  }
};

const collectFoundations = (
  input: CivilBlocksInput,
  foundations: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  for (const s of input.settlements) {
    for (const p of s.placements) {
      emitBoxFoundation(
        `${s.name}.${p.alias}`,
        p.position,
        p.facingDeg,
        p.footprint,
        p.padElevation,
        input,
        foundations,
        blocks,
      );
    }
    for (const b of s.village?.synthBuildings ?? []) {
      emitBoxFoundation(
        `${s.name}.${b.id}`,
        b.position,
        b.facingDeg,
        b.footprint,
        b.baseY,
        input,
        foundations,
        blocks,
      );
    }
  }
};

const rasterizeSegmentCells = (
  ax: number,
  az: number,
  bx: number,
  bz: number,
): readonly (readonly [number, number])[] => {
  const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az)));
  const seen = new Set<string>();
  const cells: [number, number][] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const ix = Math.round(ax + (bx - ax) * t);
    const iz = Math.round(az + (bz - az) * t);
    const key = `${ix},${iz}`;
    if (!seen.has(key)) {
      seen.add(key);
      cells.push([ix, iz]);
    }
  }
  return cells;
};

const collectTerraceWallsAndQuays = (
  s: WorldCompiledSettlement,
  terraceWalls: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  for (const w of s.village?.retainingWalls ?? []) {
    const minY = Math.floor(w.bottomY);
    const maxY = Math.max(minY, Math.ceil(w.topY) - 1);
    const tile: WorldZ3TileRole = w.style === 'quay' ? 'bridge_arch' : 'stone_brick';
    for (const [ix, iz] of rasterizeSegmentCells(w.start[0], w.start[1], w.end[0], w.end[1])) {
      terraceWalls.push({ x: ix, z: iz, minY, maxY, kind: 'terrace_wall', ownerId: w.id });
      pushColBlocks(blocks, ix, iz, minY, maxY, tile, 'retaining_wall', w.id);
    }
  }
  for (const q of s.village?.quays ?? []) {
    const minY = Math.floor(q.bottomY);
    const maxY = Math.max(minY, Math.round(q.topY) - 1);
    for (const [ix, iz] of rasterizeSegmentCells(q.start[0], q.start[1], q.end[0], q.end[1])) {
      pushColBlocks(blocks, ix, iz, minY, maxY, 'stone_brick', 'quay', q.id);
    }
  }
};

const emitSingleStaircase = (
  st: NonNullable<NonNullable<WorldCompiledSettlement['village']>['staircases']>[number],
  stairs: WorldZ3VoxelStep[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const [dx, dz] = [st.end[0] - st.start[0], st.end[2] - st.start[2]];
  const up = st.end[1] >= st.start[1];
  const [fx, fz] = [up ? dx : -dx, up ? dz : -dz];
  const facing = cardinalFacingFromVec(fx, fz);
  const deg = cardinalDegFromVec(fx, fz);
  const [px, pz] = Math.abs(dx) >= Math.abs(dz) ? [0, 1] : [1, 0];
  const halfW = Math.floor(Math.max(1, Math.round(st.width)) * 0.5);
  const cells = rasterizeSegmentCells(st.start[0], st.start[2], st.end[0], st.end[2]);
  cells.forEach(([cx, cz], idx) => {
    const t = cells.length > 1 ? idx / (cells.length - 1) : 0;
    const snapped = Math.round((st.start[1] + (st.end[1] - st.start[1]) * t) * 2) / 2;
    const halfStep = Math.abs(snapped - Math.floor(snapped) - 0.5) < 0.05;
    const iy = Math.floor(snapped);
    for (let a = -halfW; a <= halfW; a += 1) {
      const [wx, wz] = [cx + px * a, cz + pz * a];
      stairs.push({
        x: wx,
        y: iy,
        z: wz,
        facing,
        ...(halfStep ? { halfStep: true } : {}),
        ownerId: st.id,
      });
      blocks.push({
        x: wx,
        y: iy,
        z: wz,
        shape: halfStep ? 'slab' : 'stair',
        tile: 'cobble_road',
        facing: deg,
        kind: 'staircase',
        ownerId: st.id,
      });
      blocks.push({
        x: wx,
        y: iy - 1,
        z: wz,
        shape: 'full',
        tile: 'stone_brick',
        facing: 0,
        kind: 'staircase',
        ownerId: st.id,
      });
    }
  });
};

const collectStaircases = (
  s: WorldCompiledSettlement,
  stairs: WorldZ3VoxelStep[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  for (const st of s.village?.staircases ?? []) emitSingleStaircase(st, stairs, blocks);
};

const emitPlazaCenter = (
  s: WorldCompiledSettlement,
  v: NonNullable<WorldCompiledSettlement['village']>,
  blocks: WorldZ3VoxelBlock[],
): void => {
  if (v.center === 'none') return;
  const [px, py, pz] = [
    Math.round(v.plazaCenter[0]),
    Math.round(v.plazaElevation),
    Math.round(v.plazaCenter[1]),
  ];
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const shape = dx === 0 && dz === 0 ? 'slab' : 'wall';
      blocks.push({
        x: px + dx,
        y: py,
        z: pz + dz,
        shape,
        tile: 'stone_brick',
        facing: 0,
        kind: 'well',
        ownerId: `${s.name}:center`,
      });
    }
  }
};

const collectPlazaAndFort = (s: WorldCompiledSettlement, blocks: WorldZ3VoxelBlock[]): void => {
  const v = s.village;
  if (!v) return;
  emitPlazaCenter(s, v, blocks);
  for (const w of v.fortification?.wallSegments ?? []) {
    const minY = Math.floor(w.baseY);
    const maxY = Math.max(minY, Math.ceil(w.topY) - 1);
    for (const [ix, iz] of rasterizeSegmentCells(w.start[0], w.start[1], w.end[0], w.end[1])) {
      pushColBlocks(blocks, ix, iz, minY, maxY, 'stone_brick', 'gatehouse', w.id);
    }
  }
};

const emitShoulderNeighbors = (
  idx: number,
  rY: number,
  input: CivilBlocksInput,
  seen: Set<number>,
  roadShoulders: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const n = input.gridSize;
  for (const nIdx of [idx - 1, idx + 1, idx - n, idx + n]) {
    if (seen.has(nIdx) || input.roadMask[nIdx]! >= 0.25 || input.riverMask[nIdx]! > 0.25) continue;
    const nY = Math.round(input.heights[nIdx]!);
    const isEmbankment = rY - nY >= 2;
    const isSteepCut = nY - rY > 4;
    if (!isEmbankment && !isSteepCut) continue;
    seen.add(nIdx);
    const ix = Math.round(gridWorldCoord(nIdx % n, n, input.size));
    const iz = Math.round(gridWorldCoord(Math.floor(nIdx / n), n, input.size));
    const [minY, maxY] = isSteepCut ? [rY, nY - 1] : [nY, rY - 1];
    roadShoulders.push({ x: ix, z: iz, minY, maxY, kind: 'retaining_shoulder' });
    pushColBlocks(
      blocks,
      ix,
      iz,
      minY,
      maxY,
      isSteepCut ? 'stone_brick' : 'alpine_cliff',
      isSteepCut ? 'retaining_wall' : 'road_shoulder',
      'road',
    );
  }
};

const collectRoadShoulders = (
  input: CivilBlocksInput,
  roadShoulders: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  if (input.roads.length === 0) return;
  const n = input.gridSize;
  const seen = new Set<number>();
  for (let gz = 1; gz < n - 1; gz += 1) {
    for (let gx = 1; gx < n - 1; gx += 1) {
      const idx = gz * n + gx;
      if (input.roadMask[idx]! < 0.92 || input.riverMask[idx]! > 0.25) continue;
      emitShoulderNeighbors(
        idx,
        Math.round(input.heights[idx]!),
        input,
        seen,
        roadShoulders,
        blocks,
      );
    }
  }
};

/** Synthesizes all Z³ civil architecture into canonical integer voxel blocks and column records. */
export const compileWorldCivilBlocks = (
  input: CivilBlocksInput,
): { readonly civilBlocks: readonly WorldZ3VoxelBlock[]; readonly z3Civil: WorldZ3CivilBlocks } => {
  const foundations: WorldZ3BlockColumn[] = [];
  const terraceWalls: WorldZ3BlockColumn[] = [];
  const stairs: WorldZ3VoxelStep[] = [];
  const roadShoulders: WorldZ3BlockColumn[] = [];
  const civilBlocks: WorldZ3VoxelBlock[] = [];
  collectFoundations(input, foundations, civilBlocks);
  for (const s of input.settlements) {
    collectTerraceWallsAndQuays(s, terraceWalls, civilBlocks);
    collectStaircases(s, stairs, civilBlocks);
    collectPlazaAndFort(s, civilBlocks);
  }
  collectRoadShoulders(input, roadShoulders, civilBlocks);
  for (const b of input.bridges) {
    if (b.blocks?.length) civilBlocks.push(...b.blocks);
  }
  const occupiedCols = new Set<string>(civilBlocks.map((b) => `${b.x},${b.z}`));
  collectRoadSlopeBlocks(input, occupiedCols, stairs, roadShoulders, civilBlocks);
  return {
    civilBlocks,
    z3Civil: { foundations, terraceWalls, stairs, roadShoulders },
  };
};
