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
import {
  CARDINALS,
  DIR_OFFSETS6,
  DIRS4,
  classifyFootprintCell,
  isEnclosedRoom,
} from '../../compiler/structure/spatial';
import { buildBreachSet, scanRoomEnvelopeBreaches } from './envelope';
import {
  floodSolidVoxels,
  visitPerimeterCols,
  visitRoomInterior,
  voxelCoords,
  voxelIdx,
  type PaletteStateMeta,
} from './paletteMeta';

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

const collectFloatingTargets = (grid: StructureGrid, visited: BrickField): readonly string[] => {
  const targets: string[] = [];
  for (const i of cellIndices(grid.voxels, 1)) {
    if (targets.length === 3) break;
    if (readCell(grid.voxels, i) <= 0 || readCell(visited, i) !== 0) continue;
    const [x, y, z] = voxelCoords(grid, i);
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
  const reached = floodSolidVoxels(grid, visited, queue, DIR_OFFSETS6);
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
  const [w, , d] = grid.size;
  if (x < 0 || x >= w || z < 0 || z >= d) return;
  const col = z * w + x;
  if (outdoor[col] !== 0) return;
  const st = readCell(grid.voxels, voxelIdx(grid, x, y, z));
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
  const [w, , d] = grid.size;
  const queue: number[] = [];
  visitPerimeterCols(w, d, (x, z) => tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, x, y, z));
  for (let head = 0; head < queue.length; head += 1) {
    const col = queue[head]!;
    const [cx, cz] = [col % w, Math.floor(col / w)];
    for (const [dx, dz] of DIRS4)
      tryPushOutdoor2d(grid, paletteMeta, outdoor, queue, cx + dx, y, cz + dz);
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
  const idx = voxelIdx(grid, x, y, z);
  const st = readCell(grid.voxels, idx);
  if (st > 0 && !paletteMeta[st]!.isPassable) return 0;
  writeCell(interiorMask, idx, 1);
  const col = z * grid.size[0] + x;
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
  let checked = 0;
  visitRoomInterior(grid, room, (x, y, z) => {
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
  });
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
        writeCell(outdoorMask, voxelIdx(grid, x, y, z), 0);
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
  const face = 1 << CARDINALS.indexOf(opening.side);
  for (let y = Math.max(1, from[1]); y <= Math.min(h - 1, to[1]); y += 1) {
    for (let z = Math.max(0, from[2]); z <= Math.min(d - 1, to[2]); z += 1) {
      for (let x = Math.max(0, from[0]); x <= Math.min(w - 1, to[0]); x += 1) {
        const idx = voxelIdx(grid, x, y, z);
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
  if (x < 0 || x >= w || z < 0 || z >= d) return true;
  const idx = voxelIdx(grid, x, y, z);
  return readCell(outdoorMask, idx) === 1 && readCell(grid.voxels, idx) <= 0;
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
