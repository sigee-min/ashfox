import { compareText } from '@ashfox/internal-contracts';
import { gateAssembly } from '../../../../library/sdk/language/world';
import { findBridgeDeckAt } from './bridgeDeck';
import { isCorridorHardProtected } from './corridorClearance';
import { kitColumns } from './kitStamp';
import { WORLD_HEIGHT_LIMIT, WORLD_MAX_FOUNDATION_BLOCKS } from '../../project/world/limits';
import type { CardinalFacing } from '../../project/structure/contract';
import type {
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldProduct,
  WorldStructureRef,
  WorldZ3BlockColumn,
  WorldZ3CivilBlocks,
  WorldZ3TileRole,
  WorldZ3VoxelBlock,
  WorldZ3VoxelStep,
} from './contract';
import type { WorldCompiledRetainingWall } from './contractCivil';
import { placementWorldDirection, placementWorldPoint } from './footprint';
import { fbm2d, hash2d } from '../../math/noise';
import { gridWorldCoord, sampleGridBilinear, sampleVoxelColumnElevation } from './noise';
import { collectRoadSlopeBlocks, type RoadSlabsInput } from './roadSlabs';
import { missingDoorSteps } from './village/facade';
import { isUnbuiltGround } from './village/shell';

interface CivilBlocksInput extends RoadSlabsInput {
  readonly rejectFoundation: (actual: string, expected: string) => never;
  readonly structures: NonNullable<WorldProduct['structures']>;
  readonly baseHeights: Float32Array;
  readonly biomes?: Uint8Array;
  readonly biomeProfiles?: import('./biomeProfiles').BiomeProfiles;
}

const FACING_DEG = { north: 0, east: 90, south: 180, west: 270 } as const;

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

type TopTile = (x: number, z: number) => WorldZ3TileRole;

const biomeAt = (input: CivilBlocksInput, idx: number) =>
  input.biomes && input.biomeProfiles ? input.biomeProfiles[input.biomes[idx]!] : undefined;

const dampTileAt = (input: CivilBlocksInput, x: number, z: number): WorldZ3TileRole => {
  if (!input.biomes || !input.biomeProfiles) return input.roadBindings.damp;
  const half = input.size * 0.5;
  const maxG = input.gridSize - 1;
  const cellSize = input.size / maxG;
  const gx = Math.max(0, Math.min(maxG, Math.round((x + 0.5 + half) / cellSize)));
  const gz = Math.max(0, Math.min(maxG, Math.round((z + 0.5 + half) / cellSize)));
  return biomeAt(input, gz * input.gridSize + gx)?.damp ?? input.roadBindings.damp;
};

/** Paving left open round a medieval house: mossy where its walls keep it damp, worn further out. */
const wornApron = (
  placement: WorldCompiledPlacement,
  structureRef: WorldStructureRef | undefined,
  input: CivilBlocksInput,
): TopTile => {
  const { masonry, weathered, path, cobble } = input.roadBindings;
  const isOpen = (x: number, z: number): boolean =>
    isUnbuiltGround({ placement, ...(structureRef ? { structureRef } : {}) }, [x + 0.5, z + 0.5]);
  return (x, z) => {
    if (!isOpen(x, z)) return masonry;
    const patch = fbm2d(x * 0.27, z * 0.27, 6211, 2);
    const grain = hash2d(x, z, 6217, 'decimeter');
    const damp = !isOpen(x + 1, z) || !isOpen(x - 1, z) || !isOpen(x, z + 1) || !isOpen(x, z - 1);
    if (damp && patch > 0) return grain < 0.2 ? dampTileAt(input, x, z) : weathered;
    if (patch < -0.2) return path;
    return grain < 0.15 ? masonry : cobble;
  };
};

const MAX_FOUNDATION_RUN = 2 * WORLD_HEIGHT_LIMIT + 1;

const planBoxFoundation = (
  ownerId: string,
  pos: readonly [number, number, number],
  facingDeg: number,
  footprint: readonly [number, number],
  padY: number,
  input: CivilBlocksInput,
  foundations: WorldZ3BlockColumn[],
  remaining: number,
): number => {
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
      const count = topY - minY + 1;
      if (
        !Number.isSafeInteger(minY) ||
        !Number.isSafeInteger(topY) ||
        count > MAX_FOUNDATION_RUN ||
        count > remaining
      ) {
        return input.rejectFoundation(
          `${ownerId} [${minY}, ${topY}]`,
          `safe foundation runs up to ${MAX_FOUNDATION_RUN} blocks and ${WORLD_MAX_FOUNDATION_BLOCKS} total blocks`,
        );
      }
      remaining -= count;
      foundations.push({ x: ix, z: iz, minY, maxY: topY, kind: 'foundation', ownerId });
    }
  }
  return remaining;
};

const planFortFoundations = (
  s: WorldCompiledSettlement,
  input: CivilBlocksInput,
  foundations: WorldZ3BlockColumn[],
  pads: { start: number; end: number; top: TopTile }[],
  remaining: number,
  plainTop: TopTile,
) => {
  for (const [i, stamp] of (s.village?.fortification?.kit ?? []).entries()) {
    const start = foundations.length;
    const terrain = { ...input, cellSize: input.size / (input.gridSize - 1) };
    const ownerId = s.name + '/fort/' + i;
    const maxY = stamp.position[1] - 1;
    for (const { x, z, height: minY } of kitColumns(terrain, stamp)) {
      if (minY > maxY) continue;
      const count = maxY - minY + 1;
      if (!Number.isSafeInteger(count) || count > MAX_FOUNDATION_RUN || count > remaining)
        input.rejectFoundation(ownerId, 'safe fort foundation');
      remaining -= count;
      foundations.push({ x, z, minY, maxY, kind: 'foundation', ownerId });
    }
    pads.push({ start, end: foundations.length, top: plainTop });
  }
  return remaining;
};
const collectFoundations = (
  input: CivilBlocksInput,
  foundations: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const masonry = input.roadBindings.masonry;
  const plainTop: TopTile = () => masonry;
  let remaining = WORLD_MAX_FOUNDATION_BLOCKS;
  const pads: { start: number; end: number; top: TopTile }[] = [];
  for (const s of input.settlements) {
    remaining = planFortFoundations(s, input, foundations, pads, remaining, plainTop);
    const isWorn = s.village?.theme?.road.wear;
    for (const p of s.placements) {
      const start = foundations.length;
      remaining = planBoxFoundation(
        `${s.name}.${p.alias}`,
        p.position,
        p.facingDeg,
        p.footprint,
        p.padElevation,
        input,
        foundations,
        remaining,
      );
      const top = isWorn ? wornApron(p, input.structures[p.structure], input) : plainTop;
      pads.push({ start, end: foundations.length, top });
    }
  }
  for (const { start, end, top } of pads) {
    for (let i = start; i < end; i++) {
      const { x, z, minY, maxY, ownerId } = foundations[i]!;
      pushColBlocks(blocks, x, z, minY, maxY - 1, masonry, 'foundation', ownerId!);
      pushColBlocks(blocks, x, z, maxY, maxY, top(x, z), 'foundation', ownerId!);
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
  bindings: CivilBlocksInput['roadBindings'],
  terraceWalls: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  for (const w of s.village?.retainingWalls ?? []) {
    const minY = Math.floor(w.bottomY);
    const maxY = Math.max(minY, Math.ceil(w.topY) - 1);
    const tile: WorldZ3TileRole = w.style === 'quay' ? bindings.arch : bindings.masonry;
    for (const [ix, iz] of rasterizeSegmentCells(w.start[0], w.start[1], w.end[0], w.end[1])) {
      terraceWalls.push({ x: ix, z: iz, minY, maxY, kind: 'terrace_wall', ownerId: w.id });
      pushColBlocks(blocks, ix, iz, minY, maxY, tile, 'retaining_wall', w.id);
    }
  }
  for (const q of s.village?.quays ?? []) {
    const minY = Math.floor(q.bottomY);
    const maxY = Math.max(minY, Math.round(q.topY) - 1);
    for (const [ix, iz] of rasterizeSegmentCells(q.start[0], q.start[1], q.end[0], q.end[1])) {
      pushColBlocks(blocks, ix, iz, minY, maxY, bindings.masonry, 'quay', q.id);
    }
  }
};

type ColumnLevel = (x: number, z: number) => number;

/** One candidate tread per paved column with exactly one step up in the climbing direction. */
const staircaseTreads = (
  st: NonNullable<NonNullable<WorldCompiledSettlement['village']>['staircases']>[number],
  colY: ColumnLevel,
): readonly WorldZ3VoxelStep[] => {
  const [dx, dz] = [st.end[0] - st.start[0], st.end[2] - st.start[2]];
  const up = st.end[1] >= st.start[1];
  const [fx, fz] = [Math.sign(up ? dx : -dx), Math.sign(up ? dz : -dz)];
  const [cx, cz] = up ? [st.start[0], st.start[2]] : [st.end[0], st.end[2]];
  const facing = cardinalFacingFromVec(fx, fz);
  const halfW = Math.floor(Math.max(1, Math.round(st.width)) * 0.5);
  return Array.from({ length: halfW * 2 + 1 }, (_, i) => {
    const [x, z] = [cx + Math.abs(fz) * (i - halfW), cz + Math.abs(fx) * (i - halfW)];
    return {
      x,
      y: colY(x, z),
      z,
      facing,
      ownerId: st.id,
      rise: colY(x + fx, z + fz) - colY(x, z),
    };
  })
    .filter((t) => t.rise === 1)
    .map(({ rise: _rise, ...tread }) => tread);
};

const AROUND = [-1, 0, 1].flatMap((x) => [-1, 0, 1].map((z) => [x, z] as const));

/** A tread over lower ground needs a tread there too, or its raised edge is too tall to climb. */
const isTreadReachable = (
  t: WorldZ3VoxelStep,
  laid: ReadonlyMap<string, WorldZ3VoxelStep>,
  colY: ColumnLevel,
): boolean =>
  AROUND.every(([x, z]) => colY(t.x + x, t.z + z) >= t.y || laid.has(`${t.x + x},${t.z + z}`));

const pushTread = (
  t: WorldZ3VoxelStep,
  tile: WorldZ3TileRole,
  baseTile: WorldZ3TileRole,
  stairs: WorldZ3VoxelStep[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const cell = {
    x: t.x,
    z: t.z,
    kind: 'staircase',
    ...(t.ownerId ? { ownerId: t.ownerId } : {}),
  } as const;
  stairs.push(t);
  blocks.push(
    { ...cell, y: t.y, shape: 'stair', tile, facing: FACING_DEG[t.facing] },
    { ...cell, y: t.y - 1, shape: 'full', tile: baseTile, facing: 0 },
  );
};

const collectStaircases = (
  s: WorldCompiledSettlement,
  input: CivilBlocksInput,
  stairs: WorldZ3VoxelStep[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const colY: ColumnLevel = (x, z) =>
    sampleVoxelColumnElevation(input.heights, input.gridSize, input.size, input.chunkSize, x, z);
  const laid = new Map<string, WorldZ3VoxelStep>();
  const treads = (s.village?.staircases ?? []).flatMap((st) => staircaseTreads(st, colY));
  for (const t of [...treads].sort((a, b) => a.y - b.y)) {
    const key = `${t.x},${t.z}`;
    if (laid.has(key) || !isTreadReachable(t, laid, colY)) continue;
    laid.set(key, t);
    pushTread(t, input.roadBindings.cobble, input.roadBindings.masonry, stairs, blocks);
  }
};

/** A stone step under every street door whose sill stands a block above its pad. */
const collectDoorSteps = (
  s: WorldCompiledSettlement,
  input: CivilBlocksInput,
  stairs: WorldZ3VoxelStep[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  for (const p of s.placements) {
    const ref = input.structures[p.structure];
    if (!ref) continue;
    const [inX, , inZ] = placementWorldDirection(p, [0, 0, -1]);
    const facing = cardinalFacingFromVec(Math.round(inX), Math.round(inZ));
    for (const [lx, lz] of missingDoorSteps(ref)) {
      const [wx, wy, wz] = placementWorldPoint(p, [lx, 0, lz]);
      const [x, y, z] = [Math.floor(wx), Math.round(wy), Math.floor(wz)];
      const ownerId = `${s.name}.${p.alias}`;
      pushTread(
        { x, y, z, facing, ownerId },
        input.roadBindings.arch,
        input.roadBindings.masonry,
        stairs,
        blocks,
      );
    }
  }
};

const collectFortWalls = (
  s: WorldCompiledSettlement,
  masonry: WorldZ3TileRole,
  blocks: WorldZ3VoxelBlock[],
): void => {
  const v = s.village;
  if (!v) return;
  for (const w of v.fortification?.wallSegments ?? []) {
    const minY = Math.floor(w.baseY);
    const maxY = Math.max(minY, Math.ceil(w.topY) - 1);
    for (const [ix, iz] of rasterizeSegmentCells(w.start[0], w.start[1], w.end[0], w.end[1])) {
      pushColBlocks(blocks, ix, iz, minY, maxY, masonry, gateAssembly, w.id);
    }
  }
};

const collectRoadRetainingWinners = (
  input: CivilBlocksInput,
): Map<
  string,
  { readonly ix: number; readonly iz: number; readonly wall: WorldCompiledRetainingWall }
> => {
  const winners = new Map<
    string,
    { readonly ix: number; readonly iz: number; readonly wall: WorldCompiledRetainingWall }
  >();
  for (const road of input.roads) {
    for (const wall of road.retainingWalls ?? []) {
      for (const [ix, iz] of rasterizeSegmentCells(
        wall.start[0],
        wall.start[1],
        wall.end[0],
        wall.end[1],
      )) {
        const key = `${ix},${iz}`;
        const prev = winners.get(key);
        if (!prev || compareText(wall.id, prev.wall.id) < 0) {
          winners.set(key, { ix, iz, wall });
        }
      }
    }
  }
  return winners;
};

const isRoadWallExcluded = (
  input: CivilBlocksInput,
  ix: number,
  iz: number,
  gIdx: number,
  finalY: number,
): boolean =>
  input.roadMask[gIdx]! >= 0.52 ||
  isCorridorHardProtected(input.roadMask, gIdx) ||
  input.riverMask[gIdx]! > 0.25 ||
  input.waterLevel[gIdx]! >= finalY - 0.1 ||
  finalY <= input.seaLevel ||
  ((input.cavePortalMask?.[gIdx] ?? 0) & 1) !== 0 ||
  Boolean(findBridgeDeckAt(input.bridges, ix + 0.5, iz + 0.5));

const neighborColSpan = (
  input: CivilBlocksInput,
  ix: number,
  iz: number,
  finalY: number,
): readonly [number, number] | null => {
  let minNb = finalY;
  let maxNb = finalY;
  for (const [dx, dz] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    const ny = sampleVoxelColumnElevation(
      input.heights,
      input.gridSize,
      input.size,
      input.chunkSize,
      ix + dx,
      iz + dz,
    );
    if (ny < minNb) minNb = ny;
    if (ny > maxNb) maxNb = ny;
  }
  const drop = finalY - minNb;
  const rise = maxNb - finalY;
  if (drop === 0 && rise === 0) return null;
  return drop >= rise ? [minNb, finalY - 1] : [finalY, maxNb - 1];
};

const collectRoadRetainingWalls = (
  input: CivilBlocksInput,
  occupiedCols: ReadonlySet<string>,
  terraceWalls: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): Set<string> => {
  const emitted = new Set<string>();
  const winners = collectRoadRetainingWinners(input);
  if (winners.size === 0) return emitted;
  const half = input.size * 0.5;
  const maxG = input.gridSize - 1;
  const cellSize = input.size / maxG;
  const entries = [...winners.entries()].sort(([, a], [, b]) => a.iz - b.iz || a.ix - b.ix);
  for (const [key, { ix, iz, wall }] of entries) {
    if (occupiedCols.has(key)) continue;
    const gx = Math.max(0, Math.min(maxG, Math.round((ix + half) / cellSize)));
    const gz = Math.max(0, Math.min(maxG, Math.round((iz + half) / cellSize)));
    const gIdx = gz * input.gridSize + gx;
    const finalY = sampleVoxelColumnElevation(
      input.heights,
      input.gridSize,
      input.size,
      input.chunkSize,
      ix,
      iz,
    );
    if (isRoadWallExcluded(input, ix, iz, gIdx, finalY)) continue;
    const span = neighborColSpan(input, ix, iz, finalY);
    if (!span) continue;
    const [minY, maxY] = span;
    if (maxY - minY + 1 > MAX_FOUNDATION_RUN) {
      input.rejectFoundation(
        `${wall.id} [${minY}, ${maxY}]`,
        `safe wall runs up to ${MAX_FOUNDATION_RUN}`,
      );
    }
    emitted.add(key);
    terraceWalls.push({ x: ix, z: iz, minY, maxY, kind: 'terrace_wall', ownerId: wall.id });
    pushColBlocks(
      blocks,
      ix,
      iz,
      minY,
      maxY,
      input.roadBindings.masonry,
      'retaining_wall',
      wall.id,
    );
  }
  return emitted;
};

const emitShoulderNeighbors = (
  idx: number,
  rY: number,
  input: CivilBlocksInput,
  seen: Set<number>,
  wallCols: ReadonlySet<string>,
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
    const ix = Math.round(gridWorldCoord(nIdx % n, n, input.size));
    const iz = Math.round(gridWorldCoord(Math.floor(nIdx / n), n, input.size));
    if (wallCols.has(`${ix},${iz}`)) continue;
    seen.add(nIdx);
    const [minY, maxY] = isSteepCut ? [rY, nY - 1] : [nY, rY - 1];
    roadShoulders.push({ x: ix, z: iz, minY, maxY, kind: 'retaining_shoulder' });
    pushColBlocks(
      blocks,
      ix,
      iz,
      minY,
      maxY,
      isSteepCut
        ? input.roadBindings.masonry
        : (biomeAt(input, nIdx)?.embankment ?? input.roadBindings.embankment),
      isSteepCut ? 'retaining_wall' : 'road_shoulder',
      'road',
    );
  }
};

const collectRoadShoulders = (
  input: CivilBlocksInput,
  wallCols: ReadonlySet<string>,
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
        wallCols,
        roadShoulders,
        blocks,
      );
    }
  }
};

const collectOccupiedCols = (blocks: readonly WorldZ3VoxelBlock[]): ReadonlySet<string> => {
  const occupiedCols = new Set<string>();
  let prevX = Number.NaN;
  let prevZ = Number.NaN;
  for (const b of blocks) {
    if (b.x === prevX && b.z === prevZ) continue;
    prevX = b.x;
    prevZ = b.z;
    occupiedCols.add(`${b.x},${b.z}`);
  }
  return occupiedCols;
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
    collectTerraceWallsAndQuays(s, input.roadBindings, terraceWalls, civilBlocks);
    collectStaircases(s, input, stairs, civilBlocks);
    collectDoorSteps(s, input, stairs, civilBlocks);
    collectFortWalls(s, input.roadBindings.masonry, civilBlocks);
  }
  const roadWallCols = collectRoadRetainingWalls(
    input,
    collectOccupiedCols(civilBlocks),
    terraceWalls,
    civilBlocks,
  );
  collectRoadShoulders(input, roadWallCols, roadShoulders, civilBlocks);
  collectRoadSlopeBlocks(
    input,
    () => collectOccupiedCols(civilBlocks),
    stairs,
    roadShoulders,
    civilBlocks,
  );
  return {
    civilBlocks,
    z3Civil: { foundations, terraceWalls, stairs, roadShoulders },
  };
};
