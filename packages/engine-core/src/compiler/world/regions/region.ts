/**
 * Ownership: signed regional tile synthesis from the bounded node summary (#3716).
 * Guarantees: closed bilinear lake and field-sampled sea contours across tiles, monotone stepped
 * streams with 1 tick/block bank erosion over a metric bank, and water distances within the
 * requested shore band.
 */

import { evalPadded, tileSampler, waterSampler, type WaterSpan, type PaddedTile } from './sampling';
import { buildCatchmentSummary } from './catchment';
import { columnRow, setColumnRow, type ColumnRows } from './columnRows';
import { assertTileInDomain, floorDiv, formatId, normalizeTerrain, sortEdits } from './coords';
import { NO_WATER_IN_BAND, waterDistances } from './shore';
import {
  WATER_NONE,
  WATER_STREAM,
  type CatchmentSummary,
  type NormalizedTerrain,
  type RegionEdit,
  type RegionRevision,
  type RegionTerrainSpec,
  type RegionTile,
  type TerrainWork,
  type SignedTile,
  type SignedCell,
  type WaterKind,
} from './types';

const CARDINAL_DIRS: readonly (readonly [dx: number, dz: number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

export interface WetRun extends WaterSpan {
  readonly owner?: string;
  readonly low: number;
  readonly high: number;
}
/** The wet runs of each column. */
export type WetColumns = ColumnRows<readonly WetRun[]>;
interface Projection {
  readonly floor: number;
  readonly height: (x: number, z: number, eyeTick?: number) => number | undefined;
  readonly water: WetColumns;
  readonly runs: (x: number, z: number) => readonly { low: number; high: number }[] | undefined;
}

function held(
  projection: Projection,
  x: number,
  z: number,
  h: number | undefined,
  original: WaterSpan | undefined,
) {
  if (h !== undefined && h <= projection.floor) return;
  const resolved = columnRow(projection.water, x, z);
  const match = resolved?.find((r) => h === undefined || r.low === h);
  if (resolved && !match) return;
  const water = match ? { ...match, level: match.high } : original;
  return water && (h === undefined || h < water.level) ? water : undefined;
}

/** A lowered column as it was evaluated before its cut, so that the flood does not repeat it. */
export type CutColumn = SignedCell &
  Pick<ReturnType<ReturnType<typeof tileSampler>>, 'height' | 'kind' | 'level' | 'flow' | 'root'>;

// A breach can expose an existing low pocket beyond the footprint of the cut.
// Visit only tiles the water reaches and stop at the signed domain boundary.

function groundAt(
  s: CatchmentSummary,
  spec: RegionTerrainSpec,
  projection: Projection,
  cuts: readonly CutColumn[],
  work: TerrainWork,
) {
  const terrain = normalizeTerrain(spec);
  const tiles = new Map<string, ReturnType<typeof tileSampler>>();
  const columns = new Map<string, Omit<CutColumn, 'x' | 'z'>>(
    cuts.map((cut) => [`${cut.x},${cut.z}`, cut]),
  );
  const side = s.tileBlocks;
  // The flood reads a column many times and few columns of a tile: evaluate each at most once.
  const columnAt = (x: number, z: number) => {
    const key = `${x},${z}`;
    let column = columns.get(key);
    if (column) return column;
    const tx = floorDiv(x, side),
      tz = floorDiv(z, side);
    let tile = tiles.get(`${tx},${tz}`);
    if (!tile) tiles.set(`${tx},${tz}`, (tile = tileSampler(s, terrain, { tx, tz }, work)));
    column = tile((z - tz * side) * side + x - tx * side);
    columns.set(key, column);
    return column;
  };
  return (x: number, z: number) => {
    const tx = floorDiv(x, side),
      tz = floorDiv(z, side);
    if (tx < terrain.minTx || tx >= terrain.maxTx || tz < terrain.minTz || tz >= terrain.maxTz)
      return;
    const column = columnAt(x, z);
    const bed = column.height;
    const h = projection.height(x, z) ?? bed;
    if (h <= projection.floor) return;
    const { kind, level, flow, root } = column;
    if (!kind || h >= level) return { h };
    // Lowered beds can receive water but cannot seed a flood from their old surface.
    if (h < bed) {
      if (kind !== WATER_STREAM || (projection.runs(x, z)?.[1]?.low ?? Infinity) < bed)
        return { h };
      const surface = Math.min(h + (level - bed), projection.runs(x, z)?.[1]?.low ?? Infinity);
      return { h, stream: { kind, level: surface, flow, root } };
    }
    return { h, water: { kind, level, flow, root } };
  };
}

// A flood crosses a face only through the common open depth. The floor of
// each gap identifies it even when the same column is visited on another storey.
export function connectedRuns(
  sample: (x: number, z: number) => readonly { low: number; high: number }[],
  filled: WetColumns,
  start: SignedCell,
  source: WetRun,
) {
  const queue: (SignedCell & { low: number; high: number })[] = [];
  const visit = (x: number, z: number, from: { low: number; high: number }) => {
    for (const { low, high: ceiling } of sample(x, z)) {
      const high = Math.min(source.level, ceiling);
      if (Math.max(low, from.low) >= Math.min(high, from.high)) continue;
      const row = columnRow(filled, x, z) ?? [];
      if (row.some((r) => r.low < high && low < r.high)) continue;
      setColumnRow(filled, x, z, [...row, { ...source, low, high }]);
      queue.push({ x, z, low, high });
    }
  };
  visit(start.x, start.z, source);
  for (const cell of queue)
    for (const [dx, dz] of CARDINAL_DIRS) visit(cell.x + dx, cell.z + dz, cell);
  return queue.length;
}

export function floodCuts(
  s: CatchmentSummary,
  spec: RegionTerrainSpec,
  projection: Projection,
  cuts: readonly CutColumn[],
  filled: WetColumns,
  work: TerrainWork,
) {
  const sample = groundAt(s, spec, projection, cuts, work);
  const gaps = (x: number, z: number) => {
    const cell = sample(x, z);
    if (!cell || cell.water) return [];
    const runs = projection.runs(x, z);
    return runs
      ? runs.map((r, i) => ({
          low: r.high,
          high: runs[i + 1]?.low ?? Infinity,
        }))
      : [{ low: cell.h, high: Infinity }];
  };
  const sources: { cut: SignedCell; water: WetRun }[] = [];
  for (const cut of cuts) {
    const { x, z } = cut;
    const cell = sample(x, z);
    if (!cell || cell.water) continue;
    for (const [dx, dz] of CARDINAL_DIRS) {
      const peer = sample(x + dx, z + dz);
      if (peer?.water)
        sources.push({
          cut,
          water: {
            ...peer.water,
            low: peer.h,
            high: Math.min(peer.water.level, projection.runs(x + dx, z + dz)?.[1]?.low ?? Infinity),
          },
        });
    }
  }
  sources.sort(
    (a, b) =>
      a.water.level - b.water.level ||
      a.water.root - b.water.root ||
      a.cut.z - b.cut.z ||
      a.cut.x - b.cut.x,
  );
  for (const { cut, water } of sources) connectedRuns(gaps, filled, cut, water);
  // An unreached cut stays dry unless it carries its own stream.
  for (const { x, z } of cuts) {
    if (columnRow(filled, x, z)) continue;
    const cell = sample(x, z);
    setColumnRow(
      filled,
      x,
      z,
      cell?.stream ? [{ ...cell.stream, low: cell.h, high: cell.stream.level }] : [],
    );
  }
}

function projectGround(square: PaddedTile, projection: Projection) {
  const { minX, minZ } = square.samples;
  const { size, heights, waterKinds, waterLevels, flows, waterRoots } = square;
  let original: Int32Array | undefined;
  for (let i = 0; i < heights.length; i++) {
    const x = minX + (i % size) - 1,
      z = minZ + Math.floor(i / size) - 1;
    const h = projection.height(x, z, Infinity);
    if (h === undefined && !projection.water.pages.size) continue;
    if (h !== undefined && h !== heights[i]) {
      original ??= heights.slice();
      heights[i] = h;
    }
    const kind = waterKinds[i]! as WaterKind;
    const water = held(
      projection,
      x,
      z,
      h,
      kind
        ? {
            kind,
            level: waterLevels[i]!,
            flow: flows[i]!,
            root: waterRoots[i]!,
          }
        : undefined,
    );
    waterLevels[i] = water?.level ?? heights[i]!;
    waterKinds[i] = water?.kind ?? WATER_NONE;
    flows[i] = water?.flow ?? 0;
    waterRoots[i] = water?.root ?? -1;
  }
  return original;
}

function stepAt(heights: Int32Array, i: number, size: number) {
  const h = heights[i]!;
  return Math.max(
    Math.abs(h - heights[i - 1]!),
    Math.abs(h - heights[i + 1]!),
    Math.abs(h - heights[i - size]!),
    Math.abs(h - heights[i + size]!),
  );
}

/** Distances to water; cells around the tile are read as their own tiles would make them. */
const shoreSamples = (
  s: CatchmentSummary,
  terrain: NormalizedTerrain,
  band: number,
  padded: PaddedTile,
  edits: readonly RegionEdit[],
  projection?: Projection,
): Uint16Array => {
  const { tile, minX, minZ, side: T, margin } = padded.samples;
  const sample = band > 0 ? waterSampler(s, tile, band, terrain, edits) : undefined;
  return waterDistances(T, band, (x, z) => {
    if (x >= 0 && z >= 0 && x < T && z < T)
      return padded.waterKinds[(z + margin) * padded.size + x + margin] !== WATER_NONE;
    const [wx, wz] = [minX + x, minZ + z];
    // Beyond the domain there are no tiles, so no water.
    if (wx < terrain.minTx * T || wx >= terrain.maxTx * T) return false;
    if (wz < terrain.minTz * T || wz >= terrain.maxTz * T) return false;
    const original = sample!(wx, wz);
    const h = projection?.height(wx, wz, Infinity);
    return !!(projection ? held(projection, wx, wz, h, original) : original);
  });
};

export function groundCells(
  padded: PaddedTile,
  waterDistance: Uint16Array,
  visit?: (i: number, pi: number, step: number) => void,
) {
  const { side, margin, stride } = padded.samples;
  const cells = side * side;
  const heights = new Int32Array(cells);
  const waterKind = new Uint8Array(cells);
  const waterRoots = new Int32Array(cells);
  const streamAxis = new Int8Array(cells);
  const waterLevelTicks = new Int32Array(cells);
  const slope = new Uint16Array(cells);
  for (let z = 0; z < side; z++) {
    const row = (z + margin) * padded.size + margin;
    for (let x = 0; x < side; x++) {
      const i = z * side + x;
      const pi = row + x;
      heights[i] = padded.heights[pi]!;
      waterKind[i] = padded.waterKinds[pi]!;
      waterRoots[i] = padded.waterRoots[pi]!;
      streamAxis[i] = padded.streamAxis[pi]!;
      waterLevelTicks[i] = padded.waterLevels[pi]!;
      const step = stepAt(padded.heights, pi, padded.size);
      slope[i] = Math.min(65535, Math.round(step / stride));
      visit?.(i, pi, step);
    }
  }
  return {
    heights,
    waterKind,
    waterRoots,
    streamAxis,
    waterLevelTicks,
    waterDistance,
    slope,
  };
}

function projectSurface(
  s: CatchmentSummary,
  terrain: NormalizedTerrain,
  padded: PaddedTile,
  band: number,
  edits: readonly RegionEdit[],
  projection?: Projection,
) {
  const shore = projection && band ? shoreSamples(s, terrain, band, padded, edits) : undefined;
  const original = projection && projectGround(padded, projection);
  const waterDistance = shoreSamples(s, terrain, band, padded, edits, projection);
  const n = terrain.tileBlocks ** 2;
  const skin = projection && {
    slope: new Uint16Array(n),
    waterDistance: shore ?? waterDistance,
    cut: new Uint8Array(n),
  };
  const buildable = new Uint8Array(n);
  const flow = new Float64Array(n);
  const { heights, waterKind, waterLevelTicks, slope, waterRoots, streamAxis } = groundCells(
    padded,
    waterDistance,
    (i, pi, step) => {
      const h = padded.heights[pi]!;
      const kind = padded.waterKinds[pi]!;
      flow[i] = padded.flows[pi]!;
      if (h !== projection?.floor && kind === WATER_NONE && step <= terrain.maxBuildSlopeTicks)
        buildable[i] = 1;
      // Intact ground keeps its material even beside a new cliff or inlet.
      if (!skin) return;
      const prior = original?.[pi] ?? h;
      skin.slope[i] = original && prior === h ? stepAt(original, pi, padded.size) : step;
      if (shore && prior !== h) shore[i] = waterDistance[i]!;
      if (prior > h) skin.cut[i] = 1;
    },
  );
  return {
    heights,
    waterKind,
    waterLevelTicks,
    waterDistance,
    slope,
    ...(skin && { skin }),
    buildable,
    flow,
    waterRoots,
    streamAxis,
  };
}

/**
 * Evaluates one signed 64 m tile deterministically inside the terrain domain. `shoreBandBlocks`
 * is how far `waterDistance` looks for water.
 */
export const region = (
  seed: number,
  terrainSpec: RegionTerrainSpec,
  signedTile: SignedTile,
  revision: RegionRevision,
  catchment?: CatchmentSummary,
  shoreBandBlocks = 0,
  projection?: Projection,
): RegionTile => {
  if (!Number.isInteger(seed) || !Number.isInteger(revision.number) || revision.number < 0) {
    throw new RangeError('seed must be an integer and revision.number >= 0');
  }
  const band = shoreBandBlocks;
  if (!Number.isInteger(band) || band < 0 || band >= NO_WATER_IN_BAND) {
    throw new RangeError(`shoreBandBlocks must be a whole number of blocks, not ${band}`);
  }
  const terrain = normalizeTerrain(terrainSpec);
  const tile = assertTileInDomain(signedTile, terrain);
  const edits = sortEdits(revision.edits);
  const s = catchment ?? buildCatchmentSummary(seed, terrain, edits);
  const T = terrain.tileBlocks;
  const [minX, minZ] = [tile.tx * T, tile.tz * T];
  const padded = evalPadded(s, terrain, edits, { tile, minX, minZ, side: T, margin: 1, stride: 1 });
  const surface = projectSurface(s, terrain, padded, band, edits, projection);
  return Object.freeze({
    id: formatId(terrain.id, seed, 't', tile.tx, tile.tz),
    seed,
    terrainId: terrain.id,
    revision: revision.number,
    tile: Object.freeze({ ...tile }),
    tileBlocks: T,
    minX,
    minZ,
    ...surface,
  });
};
