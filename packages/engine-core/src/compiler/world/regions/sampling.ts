import { columnSampler } from './column';
import { walkSpan } from '../../../math/channels';
import { evalSquareRim, type SquareState } from './contour';

import { assertTileInDomain, floorDiv } from './coords';
import { outcropper } from './outcrop';
import { dryAt, canyon, MAX_RIM_SHIFT, surface } from './fields';

import {
  WATER_NONE,
  WATER_STREAM,
  type TerrainWork,
  type CatchmentSummary,
  type Station,
  type Channel,
  type NormalizedTerrain,
  type RegionEdit,
  type SignedTile,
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
export type PaddedTile = {
  gaps?: Map<number, Gap>;
  samples: SampleSquare;
  size: number;
  heights: Int32Array;
  waterKinds: Uint8Array;
  waterLevels: Int32Array;
  flows: Float64Array;
  waterRoots: Int32Array;
  streamAxis: Int8Array;
  outcrop?: Uint8Array;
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
  ledged?: ReturnType<typeof outcropper>,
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
    // Only free ground is cut into ledges: a bank, a shore or a graded section stays.
    if (ledged && !section && lower === -INF && upper === INF) {
      const cut = ledged.cut(x, z, base);
      if (cut !== undefined) {
        out.outcrop![pi] = 1;
        return cut;
      }
    }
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
  work?: TerrainWork,
): WaterSpan | undefined {
  const { kind, level, root } = square;
  const s = buffer.summary;
  if (kind !== WATER_NONE && (buffer.depth[i]! >= 0 || buffer.level[i] === level))
    return { kind, level, root, flow: root < 0 ? 0 : s.flowM2[root]! };
  if (buffer.level[i]! < INF && !dryAt(terrain, x, z, s.seed, work))
    return {
      kind: WATER_STREAM,
      root: buffer.mouth[i]!,
      level: buffer.level[i]!,
      flow: buffer.flow[i]!,
    };
}

/** The outcrop pass of a terrain that has one, with its own sampler of the original surface:
 * the slope reads neighbours while a column's layers are still unread. */
export const outcropOf = (
  terrain: NormalizedTerrain,
  seed: number,
  edits: readonly RegionEdit[],
  step: number,
  work?: TerrainWork,
) =>
  terrain.outcrop &&
  outcropper(
    terrain.outcrop,
    seed,
    terrain.seaLevelTicks,
    columnSampler(terrain, seed, edits, step, work).height,
    work,
  );

const paddedColumns = (
  s: CatchmentSummary,
  terrain: NormalizedTerrain,
  edits: readonly RegionEdit[],
  samples: SampleSquare,
  contour: typeof evalSquareRim = evalSquareRim,
  extend?: (buffer: StreamBuffer) => ReadonlyMap<number, BankSection>,
  work?: TerrainWork,
  shared?: ReturnType<typeof outcropOf>,
) => {
  const { minX, minZ, side, margin, column, stride } = samples;
  const size = side + margin * 2;
  const pad = stride === 1 ? bankWidth(s) : 0;
  const buffer = rasterizeStreams(s, samples, pad);
  const ledged = shared ?? outcropOf(terrain, s.seed, edits, column ?? stride, work);
  const bank = bankSampler(buffer, terrain, s.seed, extend, ledged);
  const out: PaddedTile = {
    samples,
    size,
    heights: new Int32Array(size * size),
    waterKinds: new Uint8Array(size * size),
    waterLevels: new Int32Array(size * size),
    flows: new Float64Array(size * size),
    waterRoots: new Int32Array(size * size).fill(-1),
    streamAxis: new Int8Array(size * size),
    ...(ledged && { outcrop: new Uint8Array(size * size) }),
  };
  const square: SquareState = {
    kind: WATER_NONE,
    level: 0,
    root: -1,
    rim: -INF,
  };
  const sample = columnSampler(terrain, s.seed, edits, column ?? stride, work);
  let base: number;
  const ground = () => base;
  const evaluate = (px: number, pz: number, floor?: number) => {
    const wx = minX + (px - margin) * stride,
      wz = minZ + (pz - margin) * stride;
    const bi = (pz + pad) * buffer.size + pad + px;
    const pi = pz * size + px;
    const own = () => sample.height(wx, wz, floor);
    work?.charge(1);
    // Layers are read from the sampler, so a layered column is always sampled by it. The pass
    // keeps that height too, and reads a column of its own only where no tile has been.
    if (!ledged) base = own();
    else if (floor === undefined) base = ledged.ground(wx, wz, own);
    else {
      base = own();
      ledged.ground(wx, wz, () => base);
    }
    contour(s, wx, wz, square, ground);
    const water = waterAt(buffer, bi, square, terrain, wx, wz, work);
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
  return { out, evaluate, layers: sample.layers };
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
 * The field visits each marked column once, including any vertical bands.
 */
export const tileSampler = (
  s: CatchmentSummary,
  terrain: NormalizedTerrain,
  tile: SignedTile,
  work: TerrainWork,
  ledged?: ReturnType<typeof outcropOf>,
) => {
  assertTileInDomain(tile, terrain);
  const side = terrain.tileBlocks;
  const [minX, minZ] = [tile.tx * side, tile.tz * side];
  const square: SampleSquare = { tile, minX, minZ, side, margin: 1, stride: 1 };
  const { out, evaluate, layers } = paddedColumns(
    s,
    terrain,
    [],
    square,
    undefined,
    undefined,
    work,
    ledged,
  );
  return (i: number, floor?: number) => {
    const pi = evaluate((i % side) + 1, Math.floor(i / side) + 1, floor);
    return {
      layers: floor === undefined ? undefined : layers?.(out.heights[pi]!),
      height: out.heights[pi]!,
      kind: out.waterKinds[pi]! as WaterKind,
      level: out.waterLevels[pi]!,
      flow: out.flows[pi]!,
      root: out.waterRoots[pi]!,
    };
  };
};

export interface WaterSpan {
  readonly level: number;
  readonly kind: WaterKind;
  readonly flow: number;
  readonly root: number;
}
// Read the same contour and stream stamps as the padded ground, including across a tile edge.
export function waterSampler(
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
  const { height: ground } = columnSampler(terrain, s.seed, edits, 1);
  return (x: number, z: number): WaterSpan | undefined => {
    evalSquareRim(s, x, z, square, ground);
    return waterAt(streams, (z - oz) * size + x - ox, square, terrain, x, z);
  };
}
