import {
  brickField,
  cellIndices,
  readCell,
  writeCell,
  type BrickField,
} from '../../compiler/structure/bricks';

import { round4 } from '@ashfox/internal-contracts';
import type {
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../compiler/structure/contract';
import { CARDINALS } from '../../compiler/structure/spatial';
import {
  classifyFootprintCell,
  classifyRoomCell,
  isEnclosedRoom,
} from '../../compiler/structure/spatial';
import { buildBreachSet, scanRoomEnvelopeBreaches } from './envelope';
import type { PaletteStateMeta } from './paletteMeta';

export interface ConnectivityResult {
  readonly blockCount: number;
  readonly grounded: boolean;
  readonly singleComponent: boolean;
  readonly floatingTargets: readonly string[];
}

export interface EnclosureResult {
  readonly topCoverY: Int16Array;
  readonly interiorMask: BrickField;
  readonly outdoorMask: BrickField;
  readonly openingDirections: BrickField;
  readonly interiorCells: number;
  readonly skyLeakCells: number;
  readonly skyLeakRate: number;
  readonly leakTargets: readonly string[];
  readonly roofedInteriorChecked: boolean;
  readonly envelopeBreachCells: number;
  readonly envelopeBreachTargets: readonly string[];
}

const DIRS6: readonly [number, number, number][] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

const visitSolidNeighbors = (
  grid: StructureGrid,
  cur: number,
  visited: BrickField,
  queue: number[],
): void => {
  const [w, h, d] = grid.size;
  const cx = cur % w;
  const cz = Math.floor(cur / w) % d;
  const cy = Math.floor(cur / (w * d));
  for (const [dx, dy, dz] of DIRS6) {
    const nx = cx + dx;
    const ny = cy + dy;
    const nz = cz + dz;
    if (nx < 0 || nx >= w || ny < 0 || ny >= h || nz < 0 || nz >= d) continue;
    const next = (ny * d + nz) * w + nx;
    if (readCell(visited, next) === 0 && readCell(grid.voxels, next) > 0) {
      writeCell(visited, next, 1);
      queue.push(next);
    }
  }
};

const collectFloatingTargets = (grid: StructureGrid, visited: BrickField): readonly string[] => {
  const [w, _h, d] = grid.size;
  const targets: string[] = [];
  for (const i of cellIndices(grid.voxels, 1)) {
    if (targets.length === 3) break;
    if (readCell(grid.voxels, i) <= 0 || readCell(visited, i) !== 0) continue;
    const x = i % w;
    const z = Math.floor(i / w) % d;
    const y = Math.floor(i / (w * d));
    targets.push(`voxel(${x},${y},${z})`);
  }
  return targets;
};

/** Verifies foundation contact at Y=0 and full structural continuity to ground. */
export const analyzeConnectivity = (grid: StructureGrid): ConnectivityResult => {
  const [w, _h, d] = grid.size;
  const visited = brickField(grid.size);
  const queue: number[] = [];
  let blockCount = 0;
  let grounded = false;
  for (const i of cellIndices(grid.voxels, 1)) {
    if (readCell(grid.voxels, i) <= 0) continue;
    blockCount += 1;
    if (Math.floor(i / (w * d)) === 0) {
      grounded = true;
      if (grid.enclosure !== 'open' || queue.length === 0) {
        writeCell(visited, i, 1);
        queue.push(i);
      }
    }
  }
  let reached = 0;
  while (queue.length) {
    visitSolidNeighbors(grid, queue.pop()!, visited, queue);
    reached++;
  }
  const singleComponent = blockCount > 0 && reached === blockCount;
  const floatingTargets = singleComponent ? [] : collectFloatingTargets(grid, visited);
  return { blockCount, grounded, singleComponent, floatingTargets };
};

const computeTopCoverY = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
): Int16Array => {
  const [w, , d] = grid.size;
  const topCoverY = new Int16Array(w * d).fill(-1);
  for (const i of cellIndices(grid.voxels, 1))
    if (paletteMeta[readCell(grid.voxels, i)]!.isRoofCover)
      topCoverY[i % (w * d)] = Math.floor(i / (w * d));
  return topCoverY;
};

const tryPushOutdoor2d = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  outdoor: Uint8Array,
  queue: number[],
  x: number,
  y: number,
  z: number,
): void => {
  const [w, _h, d] = grid.size;
  const col = z * w + x;
  if (outdoor[col] !== 0) return;
  const st = readCell(grid.voxels, (y * d + z) * w + x);
  if (st > 0 && paletteMeta[st]!.isWallBarrier) return;
  outdoor[col] = 1;
  queue.push(col);
};

const floodOutdoorAtY = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  y: number,
  outdoor: Uint8Array,
): void => {
  const [w, _h, d] = grid.size;
  const queue: number[] = [];
  for (let x = 0; x < w; x += 1) {
    tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, x, y, 0);
    tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, x, y, d - 1);
  }
  for (let z = 1; z < d - 1; z += 1) {
    tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, 0, y, z);
    tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, w - 1, y, z);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const col = queue[head]!;
    const cx = col % w;
    const cz = Math.floor(col / w);
    if (cx > 0) tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, cx - 1, y, cz);
    if (cx + 1 < w) tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, cx + 1, y, cz);
    if (cz > 0) tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, cx, y, cz - 1);
    if (cz + 1 < d) tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, cx, y, cz + 1);
  }
};

const recordInteriorCell = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  topCoverY: Int16Array,
  interiorMask: BrickField,
  leakedCols: Map<number, string>,
  x: number,
  y: number,
  z: number,
  label: string,
): number => {
  const [w, _h, d] = grid.size;
  const idx = (y * d + z) * w + x;
  const st = readCell(grid.voxels, idx);
  if (st > 0 && !paletteMeta[st]!.isPassable) return 0;
  writeCell(interiorMask, idx, 1);
  const col = z * w + x;
  if (topCoverY[col]! <= y && !leakedCols.has(col)) leakedCols.set(col, label);
  return 1;
};

const markRoomBounds = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  room: StructureRoomMeta,
  topCoverY: Int16Array,
  interiorMask: BrickField,
  leakedCols: Map<number, string>,
): number => {
  const [w, h, d] = grid.size;
  let checked = 0;
  const x0 = Math.max(0, room.from[0] + 1);
  const x1 = Math.min(w - 1, room.to[0] - 1);
  const y0 = Math.max(1, room.from[1] + 1);
  const y1 = Math.min(h - 2, room.to[1] - 1);
  const z0 = Math.max(0, room.from[2] + 1);
  const z1 = Math.min(d - 1, room.to[2] - 1);
  for (let y = y0; y <= y1; y += 1) {
    for (let z = z0; z <= z1; z += 1) {
      for (let x = x0; x <= x1; x += 1) {
        if (classifyRoomCell(room, x, y, z) !== 'interior') continue;
        checked += recordInteriorCell(
          grid,
          paletteMeta,
          topCoverY,
          interiorMask,
          leakedCols,
          x,
          y,
          z,
          `${room.name}(${x},${y},${z})`,
        );
      }
    }
  }
  return checked;
};

const markVoxelEnclosedLayer = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  topCoverY: Int16Array,
  interiorMask: BrickField,
  leakedCols: Map<number, string>,
  y: number,
  outdoorCurr: Uint8Array,
  outdoorAbove: Uint8Array,
): number => {
  const w = grid.size[0];
  const d = grid.size[2];
  let checked = 0;
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      const col = z * w + x;
      // Preserve the roomless sky-exposure decision in the shared exterior mask.
      if (outdoorAbove[col] !== 0 && topCoverY[col]! <= y) outdoorCurr[col] = 1;
      if (outdoorCurr[col] !== 0) continue;
      checked += recordInteriorCell(
        grid,
        paletteMeta,
        topCoverY,
        interiorMask,
        leakedCols,
        x,
        y,
        z,
        `leak(${x},${y},${z})`,
      );
    }
  }
  return checked;
};

const scanVoxelLayers = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  topCoverY: Int16Array,
  interiorMask: BrickField,
  outdoorMask: BrickField,
  leakedCols: Map<number, string>,
): number => {
  const [w, h, d] = grid.size;
  const layerSize = w * d;
  const layers = new Set<number>();
  for (const i of cellIndices(grid.voxels, 1)) layers.add(Math.floor(i / layerSize));
  let checked = 0;
  const curr = new Uint8Array(layerSize),
    above = new Uint8Array(layerSize);
  for (const y of layers) {
    curr.fill(0);
    floodOutdoorAtY(grid, paletteMeta, y, curr);
    if (y > 0 && y < h - 1) {
      above.fill(layers.has(y + 1) ? 0 : 1);
      if (layers.has(y + 1)) floodOutdoorAtY(grid, paletteMeta, y + 1, above);
      checked += markVoxelEnclosedLayer(
        grid,
        paletteMeta,
        topCoverY,
        interiorMask,
        leakedCols,
        y,
        curr,
        above,
      );
    }
    for (let i = 0; i < layerSize; i++)
      if (!curr[i] && readCell(grid.voxels, y * layerSize + i) <= 0)
        writeCell(outdoorMask, y * layerSize + i, 0);
  }
  return checked;
};

/** Authored enclosure footprints include wall planes, even where they are carved through. */
const markRoomEnvelope = (
  grid: StructureGrid,
  room: StructureRoomMeta,
  outdoorMask: BrickField,
): void => {
  const [w, h, d] = grid.size;
  const { from, to } = room;
  for (let z = Math.max(0, from[2]); z <= Math.min(d - 1, to[2]); z += 1) {
    for (let x = Math.max(0, from[0]); x <= Math.min(w - 1, to[0]); x += 1) {
      if (
        room.shape === 'octagon' &&
        classifyFootprintCell(x, z, from, to, 'octagon') === 'outside'
      )
        continue;
      for (let y = Math.max(0, from[1]); y <= Math.min(h - 1, to[1]); y += 1) {
        writeCell(outdoorMask, (y * d + z) * w + x, 0);
      }
    }
  }
};

const markOpeningAir = (
  grid: StructureGrid,
  opening: StructureOpeningMeta,
  directions: BrickField,
): void => {
  const [w, h, d] = grid.size;
  const { from, to } = opening;
  const face = 1 << CARDINALS.indexOf(opening.wall);
  for (let y = Math.max(1, from[1]); y <= Math.min(h - 1, to[1]); y += 1) {
    for (let z = Math.max(0, from[2]); z <= Math.min(d - 1, to[2]); z += 1) {
      for (let x = Math.max(0, from[0]); x <= Math.min(w - 1, to[0]); x += 1) {
        const idx = (y * d + z) * w + x;
        if (readCell(grid.voxels, idx) === 0)
          writeCell(directions, idx, readCell(directions, idx) | face);
      }
    }
  }
};

/** Carved arch/arcade cells are apertures in a wall plane, not neighboring outdoor air. */
const indexOpeningAir = (grid: StructureGrid): BrickField => {
  const directions = brickField(grid.size);
  for (const opening of grid.openings) {
    if (opening.kind === 'arch' || opening.kind === 'arcade') {
      markOpeningAir(grid, opening, directions);
    }
  }
  return directions;
};

/** Queries lateral exterior exposure, including air beyond the grid boundary. */
export const isExteriorAir = (
  grid: StructureGrid,
  outdoorMask: BrickField,
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, , d] = grid.size;
  return (
    x < 0 ||
    x >= w ||
    z < 0 ||
    z >= d ||
    (readCell(outdoorMask, (y * d + z) * w + x) === 1 &&
      readCell(grid.voxels, (y * d + z) * w + x) <= 0)
  );
};

const scanEnclosureInterior = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  topCoverY: Int16Array,
  interiorMask: BrickField,
  outdoorMask: BrickField,
  leakedCols: Map<number, string>,
) => {
  const enclosedRooms = grid.rooms.filter(isEnclosedRoom);
  const envelopeBreachTargets: string[] = [];
  const breachSet = buildBreachSet(grid);
  let checkedCells = 0;
  let envelopeBreachCells = 0;
  if (enclosedRooms.length > 0) {
    // Declared room envelopes are authoritative, even across unlabelled wall passages.
    for (const room of enclosedRooms) {
      markRoomEnvelope(grid, room, outdoorMask);
      checkedCells += markRoomBounds(grid, paletteMeta, room, topCoverY, interiorMask, leakedCols);
      envelopeBreachCells += scanRoomEnvelopeBreaches(
        grid,
        paletteMeta,
        breachSet,
        room,
        envelopeBreachTargets,
      );
    }
  } else if (grid.rooms.length === 0 && grid.enclosure !== 'open') {
    checkedCells = scanVoxelLayers(
      grid,
      paletteMeta,
      topCoverY,
      interiorMask,
      outdoorMask,
      leakedCols,
    );
  }
  return { checkedCells, envelopeBreachCells, envelopeBreachTargets };
};

/** Computes roof coverage, interior room masks, vertical sky leaks, and lateral envelope integrity. */
export const analyzeEnclosure = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
): EnclosureResult => {
  const topCoverY = computeTopCoverY(grid, paletteMeta);
  const interiorMask = brickField(grid.size);
  const outdoorMask = brickField(grid.size, 1);
  const openingDirections = indexOpeningAir(grid);
  const leakedCols = new Map<number, string>();
  const { checkedCells, envelopeBreachCells, envelopeBreachTargets } = scanEnclosureInterior(
    grid,
    paletteMeta,
    topCoverY,
    interiorMask,
    outdoorMask,
    leakedCols,
  );
  let interiorCells = 0;
  const interiorCols = new Set<number>();
  for (const i of cellIndices(interiorMask, 1)) {
    interiorCells++;
    interiorCols.add(i % topCoverY.length);
  }
  for (const i of cellIndices(openingDirections, 1)) writeCell(outdoorMask, i, 0);
  return {
    topCoverY,
    interiorMask,
    outdoorMask,
    openingDirections,
    interiorCells,
    skyLeakCells: leakedCols.size,
    skyLeakRate: interiorCols.size > 0 ? round4(leakedCols.size / interiorCols.size) : 0,
    leakTargets: [...leakedCols.values()].slice(0, 4),
    roofedInteriorChecked: checkedCells > 0,
    envelopeBreachCells,
    envelopeBreachTargets,
  };
};
