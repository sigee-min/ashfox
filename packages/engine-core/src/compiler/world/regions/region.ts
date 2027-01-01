/**
 * Ownership: signed regional tile synthesis from the bounded node summary (#3716).
 * Guarantees: closed bilinear lake and field-sampled sea contours across tiles, monotone stepped
 * streams with 1 tick/block bank erosion over a metric bank, and water distances within the
 * requested shore band.
 */

import { walkSpan } from '../../../math/channels';
import { evalSquareRim, type SquareState } from './contour';
import { buildCatchmentSummary, sampleBaseTicks } from './catchment';
import { assertTileInDomain, floorDiv, formatId, normalizeTerrain, sortEdits } from './coords';
import { dryAt, canyon, MAX_RIM_SHIFT, surface } from './fields';
import { NO_WATER_IN_BAND, waterDistances } from './shore';
import {
  WATER_NONE,
  WATER_STREAM,
  type TerrainWork,
  type CatchmentSummary,
  type Station,
  type Channel,
  type NormalizedTerrain,
  type RegionEdit,
  type RegionRevision,
  type RegionTerrainSpec,
  type RegionTile,
  type SignedTile,
  type SignedCell,
  type WaterKind,
} from './types';

const bankWidth = (s: CatchmentSummary) => Math.ceil(6 / s.blockMeters);
export const bankRadius = (s: CatchmentSummary, half: number) =>
  half + bankWidth(s) + MAX_RIM_SHIFT / s.blockMeters;

export interface BankSection {
  x: number;
  z: number;
  radius: number;
  distance: number;
  level: number;
}
type Gap = NonNullable<ReturnType<typeof canyon>['gap']>;
const BEDROCK = { resistance: 1, coverTicks: 0 };
const INF = 0x3fffffff;
const CARDINAL_DIRS: readonly (readonly [dx: number, dz: number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

type NodeWindow = {
  minGx: number;
  minGz: number;
  maxGx: number;
  maxGz: number;
};
export type StreamBuffer = {
  summary: CatchmentSummary;
  originX: number;
  originZ: number;
  /** Blocks from one sample to the next. */
  stride: number;
  size: number;
  level: Int32Array;
  mouth: Int32Array;
  axis: Int8Array;
  flow: Float64Array;
  /** Signed bed clearance. Negative sections carry an authored surface through contours. */
  depth: Int32Array;
};
type PaddedTile = {
  gaps?: Map<number, Gap>;
  samples: SampleSquare;
  size: number;
  heights: Int32Array;
  waterKinds: Uint8Array;
  waterLevels: Int32Array;
  flows: Float64Array;
  waterRoots: Int32Array;
  streamAxis: Int8Array;
};

/** The nodes that can reach the tile, or water within `band` cells of it. */
const nodeWindow = (t: SignedTile, T: number, s: CatchmentSummary, band: number): NodeWindow => {
  const reach = bankWidth(s) + Math.max(1, band) + s.channelReach;
  const [mx, mz] = [t.tx * T, t.tz * T];
  return {
    minGx: Math.max(0, floorDiv(mx - reach - s.originX, s.stepBlocks) - 1),
    minGz: Math.max(0, floorDiv(mz - reach - s.originZ, s.stepBlocks) - 1),
    maxGx: Math.min(s.nx - 1, floorDiv(mx + T - 1 + reach - s.originX, s.stepBlocks) + 1),
    maxGz: Math.min(s.nz - 1, floorDiv(mz + T - 1 + reach - s.originZ, s.stepBlocks) + 1),
  };
};

/**
 * Whether cells `a` to `b` of one axis, `half` wide to each side, all lie off a buffer `size`
 * across: such a segment stamps nothing and is not walked.
 */
const misses = (a: number, b: number, half: number, size: number): boolean =>
  Math.max(a, b) < -half || Math.min(a, b) >= size + half;

// Walk upstream. Each new disk overlaps the preceding, lower one except
// for one new cell per scanline. Transpose the scan for steps along Z.
function stampStrip(
  buffer: StreamBuffer,
  x: number,
  z: number,
  width: number,
  move: number,
  level: number,
  { flow: flowM2, mouth, depth, axis: fixed }: Channel,
  axis: number,
) {
  const vertical = Math.abs(move) === 2;
  const offset = width % 2 ? 0 : 0.5;
  const radius = width / 2;
  const u = (vertical ? z : x) - offset,
    v = (vertical ? x : z) - offset;
  const top = Math.max(0, Math.ceil(v - radius));
  const bottom = Math.min(buffer.size - 1, Math.floor(v + radius));
  for (let j = top; j <= bottom; j++) {
    const span = Math.sqrt(radius ** 2 - (j - v) ** 2);
    const left = Math.ceil(u - span),
      right = Math.floor(u + span);
    const first = Math.max(0, move > 0 ? right : left);
    const last = Math.min(buffer.size - 1, move < 0 ? left : right);
    for (let k = first; k <= last; k++) {
      const i = vertical ? k * buffer.size + j : j * buffer.size + k;
      if (
        fixed ||
        (buffer.depth[i]! >= 0 &&
          (level < buffer.level[i]! || (level === buffer.level[i]! && flowM2 > buffer.flow[i]!)))
      ) {
        buffer.depth[i] = fixed ? -depth : depth;
        buffer.level[i] = level;
        buffer.flow[i] = flowM2;
        buffer.mouth[i] = mouth;
        buffer.axis[i] = fixed ?? axis;
      }
    }
  }
}

const stampSpan = (buffer: StreamBuffer, from: Station, to: Station, channel: Channel): void => {
  const { originX, originZ, stride } = buffer;
  const [x0, z0, x1, z1] = [
    floorDiv(from[0] - originX, stride),
    floorDiv(from[1] - originZ, stride),
    floorDiv(to[0] - originX, stride),
    floorDiv(to[1] - originZ, stride),
  ];
  const [l0, l1] = [from[2], to[2]];
  const dx = Math.abs(x1 - x0),
    dz = Math.abs(z1 - z0);
  const sx = x0 < x1 ? 1 : -1,
    sz = z0 < z1 ? 1 : -1;
  const total = dx + dz;
  const hw = Math.ceil(Math.max(from[3], to[3]) / (2 * stride));
  if (misses(x0, x1, hw, buffer.size) || misses(z0, z1, hw, buffer.size)) return;
  let prior = 0;
  walkSpan(x0, z0, x1, z1, (x, z, step, move) => {
    const lv = total ? l0 - Math.floor(((l0 - l1) * step) / total) : l1;
    const width = Math.max(
      1,
      Math.round((total ? from[3] + ((to[3] - from[3]) * step) / total : to[3]) / stride),
    );
    stampStrip(
      buffer,
      x,
      z,
      width,
      prior === width ? move : 0,
      lv,
      channel,
      dx >= dz ? sx : 2 * sz,
    );
    prior = width;
  });
};

export function stampChannel(
  buffer: StreamBuffer,
  channel: Channel,
  bank?: (a: Station, b: Station) => void,
) {
  const { stations } = channel;
  for (let j = 1; j < stations.length; j++) {
    const a = stations[j - 1]!,
      b = stations[j]!;
    stampSpan(buffer, a, b, channel);
    bank?.(a, b);
  }
}

/** Rasterizes threshold-exceeding stream edges and one dominant outlet per lake into a padded grid, keeping the lowest level (and highest flow on ties) per cell. */
const rasterizeStreams = (
  s: CatchmentSummary,
  { tile, side, minX, minZ, stride, margin }: SampleSquare,
  bankWidth = 0,
) => {
  const pad = margin + bankWidth;
  const span = side * stride;
  const window = nodeWindow(tile, span, s, pad * stride);
  const size = side + pad * 2;
  const buffer: StreamBuffer = {
    summary: s,
    originX: minX - pad * stride,
    originZ: minZ - pad * stride,
    stride,
    size,
    level: new Int32Array(size * size).fill(INF),
    mouth: new Int32Array(size * size),
    axis: new Int8Array(size * size),
    flow: new Float64Array(size * size),
    depth: new Int32Array(size * size),
  };
  for (let gz = window.minGz; gz <= window.maxGz; gz++)
    for (let gx = window.minGx; gx <= window.maxGx; gx++) {
      for (const c of s.channels.get(gz * s.nx + gx) ?? []) stampChannel(buffer, c);
    }
  return buffer;
};

const stepBankNeighbor = (
  src: Int32Array,
  dst: Int32Array,
  i: number,
  x: number,
  z: number,
  size: number,
  sign: 1 | -1,
) => {
  let v = dst[i]!;
  if (x > 0 && (src[i - 1]! + sign - v) * sign < 0) v = src[i - 1]! + sign;
  if (x < size - 1 && (src[i + 1]! + sign - v) * sign < 0) v = src[i + 1]! + sign;
  if (z > 0 && (src[i - size]! + sign - v) * sign < 0) v = src[i - size]! + sign;
  if (z < size - 1 && (src[i + size]! + sign - v) * sign < 0) v = src[i + size]! + sign;
  dst[i] = v;
};

const computeBanks = (streamLevel: Int32Array, size: number, reach: number) => {
  let fl = Int32Array.from(streamLevel, (lv) => (lv < INF ? lv + 1 : -INF));
  let ce = new Int32Array(streamLevel);
  let [nf, nc] = [new Int32Array(fl.length), new Int32Array(ce.length)];
  for (let pass = 0; pass < reach; pass += 1) {
    nf.set(fl);
    nc.set(ce);
    for (let z = 0; z < size; z += 1) {
      for (let x = 0; x < size; x += 1) {
        const i = z * size + x;
        stepBankNeighbor(fl, nf, i, x, z, size, -1);
        stepBankNeighbor(ce, nc, i, x, z, size, 1);
      }
    }
    [fl, nf, ce, nc] = [nf, fl, nc, ce];
  }
  return { floor: fl, ceil: ce };
};

/** A square of samples: `margin` of them on every side of the `side` that are wanted. */
interface SampleSquare {
  readonly tile: SignedTile;
  readonly stride: number;
  readonly minX: number;
  readonly minZ: number;
  readonly side: number;
  readonly margin: number;
  /** Blocks between the columns drawn from the samples; the stride when left out. */
  readonly column?: number;
  readonly footprint?: 'full' | 'rim';
}

// The water stamp fixes the allowable bank elevations. The exterior route
// supplies a continuous section beyond the one-tick hydraulic envelope.
function bankSampler(
  buffer: StreamBuffer,
  terrain: NormalizedTerrain,
  seed: number,
  extend?: (buffer: StreamBuffer) => ReadonlyMap<number, BankSection>,
) {
  const route = extend?.(buffer);
  const limits =
    buffer.stride === 1 && buffer.level.some((level) => level < INF)
      ? computeBanks(buffer.level, buffer.size, bankWidth(buffer.summary))
      : undefined;
  const m = terrain.blockMeters;

  return (
    out: PaddedTile,
    pi: number,
    bi: number,
    x: number,
    z: number,
    base: number,
    rim: number,
  ) => {
    const lower = Math.max(rim, limits?.floor[bi] ?? -INF);
    const upper = limits?.ceil[bi] ?? INF;
    const section = route?.get(bi);
    // A dry foot starts one tick above the routed water, independent of width.
    const grade = section ? Math.round(section.level) + 1 : base;
    const rock =
      section && base > grade
        ? canyon(m, { ...section, relief: grade - base }, x, z, seed, base, BEDROCK)
        : undefined;
    const height = Math.max(lower, Math.min(upper, rock ? surface(rock) : base));
    if (rock?.gap && height === rock.bedrock) (out.gaps ??= new Map()).set(pi, rock.gap);
    return height;
  };
}

// A receiving sea or lake keeps its identity. Along the approach an authored
// section fixes the local surface, even inside a coarse lake contour.
function waterAt(
  buffer: StreamBuffer,
  i: number,
  square: SquareState,
  terrain: NormalizedTerrain,
  x: number,
  z: number,
): WaterSpan | undefined {
  const { kind, level, root } = square;
  const s = buffer.summary;
  if (kind !== WATER_NONE && (buffer.depth[i]! >= 0 || buffer.level[i] === level))
    return { kind, level, root, flow: root < 0 ? 0 : s.flowM2[root]! };
  if (buffer.level[i]! < INF && !dryAt(terrain, x, z, s.seed))
    return {
      kind: WATER_STREAM,
      root: buffer.mouth[i]!,
      level: buffer.level[i]!,
      flow: buffer.flow[i]!,
    };
}

const paddedColumns = (
  s: CatchmentSummary,
  terrain: NormalizedTerrain,
  edits: readonly RegionEdit[],
  samples: SampleSquare,
  contour: typeof evalSquareRim = evalSquareRim,
  extend?: (buffer: StreamBuffer) => ReadonlyMap<number, BankSection>,
  work?: TerrainWork,
) => {
  const { minX, minZ, side, margin, column, stride } = samples;
  const size = side + margin * 2;
  const pad = stride === 1 ? bankWidth(s) : 0;
  const buffer = rasterizeStreams(s, samples, pad);
  const bank = bankSampler(buffer, terrain, s.seed, extend);
  const out: PaddedTile = {
    samples,
    size,
    heights: new Int32Array(size * size),
    waterKinds: new Uint8Array(size * size),
    waterLevels: new Int32Array(size * size),
    flows: new Float64Array(size * size),
    waterRoots: new Int32Array(size * size).fill(-1),
    streamAxis: new Int8Array(size * size),
  };
  const square: SquareState = {
    kind: WATER_NONE,
    level: 0,
    root: -1,
    rim: -INF,
  };
  const evaluate = (px: number, pz: number) => {
    const wx = minX + (px - margin) * stride,
      wz = minZ + (pz - margin) * stride;
    const bi = (pz + pad) * buffer.size + pad + px;
    const pi = pz * size + px;
    work?.charge(1);
    const base = sampleBaseTicks(wx, wz, s.seed, terrain, edits, column ?? stride, work);
    contour(s, wx, wz, square, () => base);
    const water = waterAt(buffer, bi, square, terrain, wx, wz);
    if (water) {
      const depth = buffer.depth[bi]!;
      if (water.kind === WATER_STREAM) {
        out.heights[pi] = water.level - Math.abs(depth);
        out.streamAxis[pi] = buffer.axis[bi]!;
      } else out.heights[pi] = Math.min(base, water.level + Math.min(-1, depth));
      out.waterKinds[pi] = water.kind;
      out.waterLevels[pi] = water.level;
      out.flows[pi] = water.flow;
      out.waterRoots[pi] = water.root;
    } else {
      const h = bank(out, pi, bi, wx, wz, base, square.rim);
      out.heights[pi] = h;
      out.waterLevels[pi] = h;
    }
    return pi;
  };
  return { out, evaluate };
};

/** Every sample of a padded square, or its rim alone. */
export const evalPadded = (...args: Parameters<typeof paddedColumns>): PaddedTile => {
  const { out, evaluate } = paddedColumns(...args);
  const { footprint } = out.samples;
  for (let pz = 0; pz < out.size; pz += 1) {
    // Each boundary vertex reads the columns immediately inside and outside the tile.
    const skipMiddle = footprint === 'rim' && pz >= 2 && pz < out.size - 2;
    for (let px = 0; px < out.size; px += 1) {
      if (skipMiddle && px === 2) px = out.size - 2;
      evaluate(px, pz);
    }
  }
  return out;
};

/**
 * The ground and water of single columns of a tile, as `region` gives them without a projection.
 * A column is evaluated and charged when it is first read.
 */
export const tileSampler = (
  s: CatchmentSummary,
  terrain: NormalizedTerrain,
  tile: SignedTile,
  work: TerrainWork,
) => {
  assertTileInDomain(tile, terrain);
  const side = terrain.tileBlocks;
  const [minX, minZ] = [tile.tx * side, tile.tz * side];
  const square: SampleSquare = { tile, minX, minZ, side, margin: 1, stride: 1 };
  const { out, evaluate } = paddedColumns(s, terrain, [], square, undefined, undefined, work);
  const known = new Map<number, ReturnType<typeof read>>();
  const read = (i: number) => {
    const pi = evaluate((i % side) + 1, Math.floor(i / side) + 1);
    return {
      height: out.heights[pi]!,
      kind: out.waterKinds[pi]! as WaterKind,
      level: out.waterLevels[pi]!,
      flow: out.flows[pi]!,
      root: out.waterRoots[pi]!,
    };
  };
  return (i: number) => {
    let column = known.get(i);
    if (!column) known.set(i, (column = read(i)));
    return column;
  };
};

interface WaterSpan {
  readonly level: number;
  readonly kind: WaterKind;
  readonly flow: number;
  readonly root: number;
}
export interface WetRun extends WaterSpan {
  readonly owner?: string;
  readonly low: number;
  readonly high: number;
}
interface Projection {
  readonly floor: number;
  readonly height: (x: number, z: number, eyeTick?: number) => number | undefined;
  readonly water: ReadonlyMap<string, readonly WetRun[]>;
  readonly runs: (x: number, z: number) => readonly { low: number; high: number }[] | undefined;
}

// Read the same contour and stream stamps as the padded ground, including across a tile edge.
function waterSampler(
  s: CatchmentSummary,
  tile: SignedTile,
  band: number,
  terrain: NormalizedTerrain,
  edits: readonly RegionEdit[],
) {
  const side = s.tileBlocks;
  const streams = rasterizeStreams(s, {
    tile,
    side,
    minX: tile.tx * side,
    minZ: tile.tz * side,
    margin: band,
    stride: 1,
  });
  const { originX: ox, originZ: oz, size } = streams;
  const square: SquareState = {
    kind: WATER_NONE,
    level: 0,
    root: -1,
    rim: -INF,
  };
  const ground = (x: number, z: number) => sampleBaseTicks(x, z, s.seed, terrain, edits);
  return (x: number, z: number): WaterSpan | undefined => {
    evalSquareRim(s, x, z, square, ground);
    return waterAt(streams, (z - oz) * size + x - ox, square, terrain, x, z);
  };
}

function held(
  projection: Projection,
  x: number,
  z: number,
  h: number | undefined,
  original: WaterSpan | undefined,
) {
  if (h !== undefined && h <= projection.floor) return;
  const resolved = projection.water.get(`${x},${z}`);
  const match = resolved?.find((r) => h === undefined || r.low === h);
  if (resolved && !match) return;
  const water = match ? { ...match, level: match.high } : original;
  return water && (h === undefined || h < water.level) ? water : undefined;
}

// A breach can expose an existing low pocket beyond the footprint of the cut.
// Visit only tiles the water reaches and stop at the signed domain boundary.
function groundAt(s: CatchmentSummary, spec: RegionTerrainSpec, projection: Projection) {
  const terrain = normalizeTerrain(spec);
  const tiles = new Map<string, RegionTile>();
  const side = s.tileBlocks;
  return (x: number, z: number) => {
    const tx = floorDiv(x, side),
      tz = floorDiv(z, side);
    if (tx < terrain.minTx || tx >= terrain.maxTx || tz < terrain.minTz || tz >= terrain.maxTz)
      return;
    const key = `${tx},${tz}`;
    let tile = tiles.get(key);
    if (!tile) {
      tile = region(s.seed, spec, { tx, tz }, { number: 0, edits: [] }, s);
      tiles.set(key, tile);
    }
    const i = (z - tile.minZ) * side + x - tile.minX;
    const bed = tile.heights[i]!;
    const h = projection.height(x, z) ?? bed;
    if (h <= projection.floor) return;
    const kind = tile.waterKind[i]! as WaterKind;
    const level = tile.waterLevelTicks[i]!;
    if (!kind || h >= level) return { h };
    const flow = tile.flow[i]!;
    // Lowered beds can receive water but cannot seed a flood from their old surface.
    if (h < bed) {
      if (kind !== WATER_STREAM || (projection.runs(x, z)?.[1]?.low ?? Infinity) < bed)
        return { h };
      const surface = Math.min(h + (level - bed), projection.runs(x, z)?.[1]?.low ?? Infinity);
      return {
        h,
        stream: { kind, level: surface, flow, root: tile.waterRoots[i]! },
      };
    }
    const root = tile.waterRoots[i]!;
    return { h, water: { kind, level, flow, root } };
  };
}

// A flood crosses a face only through the common open depth. The floor of
// each gap identifies it even when the same column is visited on another storey.
export function connectedRuns(
  sample: (x: number, z: number) => readonly { low: number; high: number }[],
  filled: Map<string, WetRun[]>,
  start: SignedCell,
  source: WetRun,
) {
  const queue: (SignedCell & { low: number; high: number })[] = [];
  const visit = (x: number, z: number, from: { low: number; high: number }) => {
    const key = `${x},${z}`;
    for (const { low, high: ceiling } of sample(x, z)) {
      const high = Math.min(source.level, ceiling);
      if (Math.max(low, from.low) >= Math.min(high, from.high)) continue;
      const row = filled.get(key) ?? [];
      if (row.some((r) => r.low < high && low < r.high)) continue;
      row.push({ ...source, low, high });
      filled.set(key, row);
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
  cuts: readonly SignedCell[],
  filled: Map<string, WetRun[]>,
) {
  const sample = groundAt(s, spec, projection);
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
  const cutsByCell = new Map<string, WetRun[]>();
  for (const cut of cuts) {
    const { x, z } = cut;
    const cell = sample(x, z);
    // An unreached cut stays dry unless it carries its own stream.
    cutsByCell.set(
      `${x},${z}`,
      cell?.stream ? [{ ...cell.stream, low: cell.h, high: cell.stream.level }] : [],
    );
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
  for (const [key, row] of cutsByCell) if (!filled.has(key)) filled.set(key, row);
}

function projectGround(square: PaddedTile, projection: Projection) {
  const { minX, minZ } = square.samples;
  const { size, heights, waterKinds, waterLevels, flows, waterRoots } = square;
  let original: Int32Array | undefined;
  for (let i = 0; i < heights.length; i++) {
    const x = minX + (i % size) - 1,
      z = minZ + Math.floor(i / size) - 1;
    const h = projection.height(x, z, Infinity);
    if (h === undefined && !projection.water.size) continue;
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
