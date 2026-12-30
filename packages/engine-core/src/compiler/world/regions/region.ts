/**
 * Ownership: signed regional tile synthesis from the bounded node summary (#3716).
 * Guarantees: closed bilinear lake and field-sampled sea contours across tiles, monotone stepped
 * streams with 1 tick/block bank erosion over a metric bank, one stable owner per
 * border crossing, water distances within the requested shore band, and exact footprint
 * digest with no revision number or global digest.
 */

import { channelWidth } from '../../../math/channels';
import { buildCatchmentSummary, lakeAt, sampleBaseTicks } from './catchment';
import {
  assertTileInDomain,
  compareTiles,
  createHasher,
  editOverlaps,
  floorDiv,
  formatId,
  hashCoords,
  normalizeTerrain,
  sortEdits,
} from './coords';
import { dryAt, canyon, MAX_RIM_SHIFT, surface } from './fields';
import { NO_WATER_IN_BAND, waterDistances } from './shore';
import {
  STREAM_FLOW_THRESHOLD_M2,
  WATER_LAKE,
  WATER_NONE,
  WATER_OCEAN,
  WATER_STREAM,
  type CatchmentSummary,
  type NormalizedTerrain,
  type RegionEdgeExit,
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
const CARDINAL_DIRS: readonly (readonly [number, -1 | 0 | 1, -1 | 0 | 1])[] = [
  [0, 1, 0],
  [1, -1, 0],
  [2, 0, 1],
  [3, 0, -1],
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

const jitterRadius = (stepBlocks: number): number => Math.floor(stepBlocks / 4);

/** The nodes that can reach the tile, or water within `band` cells of it. */
const nodeWindow = (t: SignedTile, T: number, s: CatchmentSummary, band: number): NodeWindow => {
  const reach = Math.max(bankWidth(s) + 1, band) + jitterRadius(s.stepBlocks) * 2 + s.channelReach;
  const [mx, mz] = [t.tx * T, t.tz * T];
  return {
    minGx: Math.max(0, floorDiv(mx - reach - s.originX, s.stepBlocks) - 1),
    minGz: Math.max(0, floorDiv(mz - reach - s.originZ, s.stepBlocks) - 1),
    maxGx: Math.min(s.nx - 1, floorDiv(mx + T - 1 + reach - s.originX, s.stepBlocks) + 1),
    maxGz: Math.min(s.nz - 1, floorDiv(mz + T - 1 + reach - s.originZ, s.stepBlocks) + 1),
  };
};

const footprintFor = (
  seed: number,
  t: NormalizedTerrain,
  tile: SignedTile,
  s: CatchmentSummary,
  edits: readonly RegionEdit[],
  band: number,
) => {
  const w = nodeWindow(tile, t.tileBlocks, s, band);
  const h = createHasher();
  h.addInt(seed);
  h.addInt(tile.tx);
  h.addInt(tile.tz);
  h.addInt(t.tileBlocks);
  h.addInt(t.seaLevelTicks);
  h.addInt(t.baseElevationTicks);
  h.addInt(t.reliefTicks);
  h.addInt(t.maxBuildSlopeTicks);
  h.addInt(band);
  h.addString(JSON.stringify(t.riverWidths));
  h.addInt(s.originX);
  h.addInt(s.originZ);
  h.addInt(s.stepBlocks);
  h.addString(t.id);
  for (const lf of t.landforms) {
    h.addInt(lf.kind === 'basin' ? 0 : 1);
    h.addInt(lf.x);
    h.addInt(lf.z);
    h.addInt(lf.radiusBlocks);
    h.addInt(lf.deltaTicks);
    h.addInt(lf.retainWater ? 1 : 0);
  }
  for (const source of t.sources ?? []) {
    if (
      source.weight &&
      source.minX <= (tile.tx + 1) * t.tileBlocks + band &&
      source.maxX >= tile.tx * t.tileBlocks - band &&
      source.minZ <= (tile.tz + 1) * t.tileBlocks + band &&
      source.maxZ >= tile.tz * t.tileBlocks - band
    )
      h.addString(JSON.stringify(source));
  }
  const waterRoots = new Set<number>();
  for (let gz = w.minGz; gz <= w.maxGz; gz += 1) {
    for (let gx = w.minGx; gx <= w.maxGx; gx += 1) {
      const i = gz * s.nx + gx;
      const lr = s.lakeRoot[i]!;
      if (lr >= 0) waterRoots.add(lr);
      h.addInt(s.rawTicks[i]!);
      h.addInt(s.levelTicks[i]!);
      h.addInt(s.parent[i]!);
      h.addInt(s.mouths[i]!);
      h.addInt(lr);
      h.addInt(s.isSea[i]!);
      h.addInt(Math.round(s.flowM2[i]!));
    }
  }
  for (const r of [...waterRoots].sort((a, b) => a - b)) {
    h.addInt(r);
    h.addInt(s.levelTicks[r]!);
    h.addInt(Math.round(s.flowM2[r]!));
  }
  // A shore query can read edited ground in the next tile.
  const halo = Math.max(1, band);
  const ex0 = tile.tx * t.tileBlocks - halo,
    ez0 = tile.tz * t.tileBlocks - halo;
  const extent = t.tileBlocks + 2 * halo;
  const editIds: string[] = [];
  for (const e of edits) {
    if (e.deltaTicks === 0 || !editOverlaps(e, ex0, ez0, ex0 + extent, ez0 + extent)) {
      continue;
    }
    editIds.push(e.id);
    h.addString(e.id);
    h.addInt(e.x);
    h.addInt(e.z);
    h.addInt(e.radiusBlocks);
    h.addInt(e.deltaTicks);
  }
  return Object.freeze({
    tile: Object.freeze({ ...tile }),
    ...w,
    editIds: Object.freeze(editIds),
    digest: h.hex(),
  });
};

const nearWater = (s: CatchmentSummary, gx: number, gz: number): boolean => {
  for (let oz = -1; oz <= 1; oz += 1) {
    for (let ox = -1; ox <= 1; ox += 1) {
      const [x, z] = [gx + ox, gz + oz];
      if (
        x >= 0 &&
        z >= 0 &&
        x < s.nx &&
        z < s.nz &&
        (s.lakeRoot[z * s.nx + x]! >= 0 || s.isSea[z * s.nx + x])
      ) {
        return true;
      }
    }
  }
  return false;
};

const anchor = (s: CatchmentSummary, gx: number, gz: number): [number, number] => {
  const [bx, bz, jr] = [
    s.originX + gx * s.stepBlocks,
    s.originZ + gz * s.stepBlocks,
    jitterRadius(s.stepBlocks),
  ];
  if (jr <= 0 || gx <= 0 || gz <= 0 || gx >= s.nx - 1 || gz >= s.nz - 1 || nearWater(s, gx, gz)) {
    return [bx, bz];
  }
  return [
    bx + (hashCoords(s.seed, gx, gz, 1) % (jr * 2 + 1)) - jr,
    bz + (hashCoords(s.seed, gx, gz, 2) % (jr * 2 + 1)) - jr,
  ];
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
  flowM2: number,
  mouth: number,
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
      if (level < buffer.level[i]! || (level === buffer.level[i]! && flowM2 > buffer.flow[i]!)) {
        buffer.level[i] = level;
        buffer.flow[i] = flowM2;
        buffer.mouth[i] = mouth;
        buffer.axis[i] = axis;
      }
    }
  }
}

export const stampLine = (
  buffer: StreamBuffer,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  flowM2: number,
  mouth: number,
): void => {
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
  const width = channelWidth(buffer.summary, flowM2, stride);
  const hw = width >> 1;
  if (misses(x0, x1, hw, buffer.size) || misses(z0, z1, hw, buffer.size)) return;
  let x = x1,
    z = z1,
    err = dx - dz,
    move = 0;
  for (let step = total; step >= 0; step--) {
    const lv = total ? l0 - Math.floor(((l0 - l1) * step) / total) : l1;
    stampStrip(buffer, x, z, width, move, lv, flowM2, mouth, dx >= dz ? sx : 2 * sz);
    const e2 = err * 2;
    if (e2 > -dz && (e2 >= dx || dx >= dz)) {
      err -= dz;
      x -= sx;
      move = -sx;
    } else {
      err += dx;
      z -= sz;
      move = -2 * sz;
    }
  }
};

const bestOutlets = (s: CatchmentSummary, nodes: readonly number[]): Map<number, number> => {
  const out = new Map<number, number>();
  for (const i of nodes) {
    const p = s.parent[i]!;
    if (s.lakeRoot[i]! < 0 || s.lakeRoot[p]! >= 0 || s.flowM2[p]! < STREAM_FLOW_THRESHOLD_M2)
      continue;
    const prev = out.get(p);
    if (
      prev === undefined ||
      s.flowM2[i]! > s.flowM2[prev]! ||
      (s.flowM2[i] === s.flowM2[prev] && i < prev)
    ) {
      out.set(p, i);
    }
  }
  return out;
};

const emitEdge = (
  buffer: StreamBuffer,
  s: CatchmentSummary,
  i: number,
  p: number,
  flowM2: number,
): void => {
  const [gx, gz, px, pz] = [i % s.nx, (i / s.nx) | 0, p % s.nx, (p / s.nx) | 0];
  const [[ax, az], [bx, bz]] = [anchor(s, gx, gz), anchor(s, px, pz)];
  const [l0, l1, jr] = [s.levelTicks[i]!, s.levelTicks[p]!, jitterRadius(s.stepBlocks)];
  if (jr <= 0 || nearWater(s, gx, gz) || nearWater(s, px, pz)) {
    stampLine(buffer, [ax, az, l0], [bx, bz, l1], flowM2, s.mouths[p]!);
    return;
  }
  const len = Math.hypot(bx - ax, bz - az);
  const off = (hashCoords(s.seed, i, p, 3) % (jr * 2 + 1)) - jr;
  const mx = Math.round((ax + bx) / 2 + (len > 0 ? (-(bz - az) / len) * off : 0));
  const mz = Math.round((az + bz) / 2 + (len > 0 ? ((bx - ax) / len) * off : 0));
  const lm = Math.floor((l0 + l1) / 2);
  stampLine(buffer, [ax, az, l0], [mx, mz, lm], flowM2, s.mouths[p]!);
  stampLine(buffer, [mx, mz, lm], [bx, bz, l1], flowM2, s.mouths[p]!);
};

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
  };
  const nodes: number[] = [];
  for (let gz = window.minGz; gz <= window.maxGz; gz += 1) {
    for (let gx = window.minGx; gx <= window.maxGx; gx += 1) {
      const i = gz * s.nx + gx;
      if (s.parent[i]! >= 0 && !s.isSea[i]) nodes.push(i);
    }
  }
  const outlets = bestOutlets(s, nodes);
  for (const i of nodes) {
    const p = s.parent[i]!;
    const isOut = s.lakeRoot[i]! >= 0 && outlets.get(p) === i;
    if (isOut) emitEdge(buffer, s, i, p, s.flowM2[p]!);
    else if (s.lakeRoot[i]! < 0 && s.flowM2[i]! >= STREAM_FLOW_THRESHOLD_M2)
      emitEdge(buffer, s, i, p, s.flowM2[i]!);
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

interface SquareState {
  kind: WaterKind;
  level: number;
  root: number;
  rim: number;
}

const checkSquare = (
  s: CatchmentSummary,
  squareX: number,
  squareZ: number,
  wx: number,
  wz: number,
  out: SquareState,
  ground: (x: number, z: number) => number,
): void => {
  if (squareX < 0 || squareZ < 0 || squareX >= s.nx - 1 || squareZ >= s.nz - 1) return;
  const c00 = squareZ * s.nx + squareX;
  const c10 = c00 + 1;
  const c01 = c00 + s.nx;
  const c11 = c01 + 1;
  let root = -1;
  let sea = false;
  let level = 0;
  const visit = (c: number): void => {
    if (s.isSea[c]) {
      sea = true;
      level = s.levelTicks[c]!;
    } else if (!sea && s.lakeRoot[c]! >= 0) {
      root = s.lakeRoot[c]!;
      level = s.levelTicks[c]!;
    }
  };
  visit(c00);
  visit(c10);
  visit(c01);
  visit(c11);
  if (!sea && root < 0) return;
  // A field-sampled inlet can reach a grid line between two dry nodes.
  // The adjacent square still owns the first dry bank outside that line.
  if (
    wx < s.originX + squareX * s.stepBlocks ||
    wx > s.originX + (squareX + 1) * s.stepBlocks ||
    wz < s.originZ + squareZ * s.stepBlocks ||
    wz > s.originZ + (squareZ + 1) * s.stepBlocks
  ) {
    if (sea) out.rim = Math.max(level, out.rim);
    return;
  }
  const S = s.stepBlocks;
  const u = wx - (s.originX + squareX * S);
  const v = wz - (s.originZ + squareZ * S);
  const num =
    s.rawTicks[c00]! * (S - u) * (S - v) +
    s.rawTicks[c10]! * u * (S - v) +
    s.rawTicks[c01]! * (S - u) * v +
    s.rawTicks[c11]! * u * v;
  // Half-tick contour avoids pinning shores onto flat grid lines at raw === level.
  if (sea ? ground(wx, wz) < level : num * 2 < (level * 2 - 1) * S * S) {
    out.kind = sea ? WATER_OCEAN : WATER_LAKE;
    out.level = level;
    out.root = sea ? -1 : root;
  } else if (level > out.rim) {
    out.rim = level;
  }
};

export const evalSquareRim = (
  s: CatchmentSummary,
  wx: number,
  wz: number,
  out: SquareState,
  ground: (x: number, z: number) => number,
): void => {
  out.kind = WATER_NONE;
  out.level = 0;
  out.root = -1;
  out.rim = -INF;
  const gx = floorDiv(wx - s.originX, s.stepBlocks);
  const gz = floorDiv(wz - s.originZ, s.stepBlocks);
  const u = wx - s.originX - gx * s.stepBlocks,
    v = wz - s.originZ - gz * s.stepBlocks;
  for (let iz = gz - (v <= 1 ? 1 : 0); iz <= gz + (v === s.stepBlocks - 1 ? 1 : 0); iz++) {
    for (let ix = gx - (u <= 1 ? 1 : 0); ix <= gx + (u === s.stepBlocks - 1 ? 1 : 0); ix++) {
      checkSquare(s, ix, iz, wx, wz, out, ground);
      if (out.kind !== WATER_NONE) return;
    }
  }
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

/** Assigns each sample of a padded square from lake/sea contours first, then rasterized streams, else base ground clamped between the lake rim and 1-tick/block bank bounds. */
export const evalPadded = (
  s: CatchmentSummary,
  terrain: NormalizedTerrain,
  edits: readonly RegionEdit[],
  samples: SampleSquare,
  contour: typeof evalSquareRim = evalSquareRim,
  extend?: (buffer: StreamBuffer) => ReadonlyMap<number, BankSection>,
): PaddedTile => {
  const { minX, minZ, side, margin, column, footprint, stride } = samples;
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
  for (let pz = 0; pz < size; pz += 1) {
    const wz = minZ + (pz - margin) * stride;
    const bRow = (pz + pad) * buffer.size + pad;
    const pRow = pz * size;
    // Each boundary vertex reads the columns immediately inside and outside the tile.
    const skipMiddle = footprint === 'rim' && pz >= 2 && pz < size - 2;
    for (let px = 0; px < size; px += 1) {
      if (skipMiddle && px === 2) px = size - 2;
      const wx = minX + (px - margin) * stride;
      const bi = bRow + px;
      const pi = pRow + px;
      const base = sampleBaseTicks(wx, wz, s.seed, terrain, edits, column ?? stride);
      contour(s, wx, wz, square, () => base);
      if (square.kind === WATER_OCEAN || square.kind === WATER_LAKE) {
        out.heights[pi] = Math.min(base, square.level - 1);
        out.waterKinds[pi] = square.kind;
        out.waterLevels[pi] = square.level;
        out.flows[pi] = square.root >= 0 ? s.flowM2[square.root]! : 0;
        out.waterRoots[pi] = square.root;
      } else if (buffer.level[bi]! < INF && !dryAt(terrain, wx, wz, s.seed)) {
        const fl = buffer.flow[bi]!;
        const lv = buffer.level[bi]!;
        out.heights[pi] = Math.min(base, lv - Math.ceil(Math.sqrt(channelWidth(s, fl))));
        out.waterKinds[pi] = WATER_STREAM;
        out.waterLevels[pi] = lv;
        out.flows[pi] = fl;
        out.waterRoots[pi] = buffer.mouth[bi]!;
        out.streamAxis[pi] = buffer.axis[bi]!;
      } else {
        const h = bank(out, pi, bi, wx, wz, base, square.rim);
        out.heights[pi] = h;
        out.waterLevels[pi] = h;
      }
    }
  }
  return out;
};

const borderPair = (dir: number, t: number, T: number, size: number): [number, number] =>
  dir === 0
    ? [(t + 1) * size + T, (t + 1) * size + T + 1]
    : dir === 1
      ? [(t + 1) * size + 1, (t + 1) * size]
      : dir === 2
        ? [T * size + t + 1, (T + 1) * size + t + 1]
        : [size + t + 1, t + 1];

const sameCrossing = (padded: PaddedTile, a0: number, aj: number, bj: number): boolean =>
  padded.waterKinds[a0] === WATER_STREAM
    ? padded.waterKinds[aj] === WATER_STREAM && padded.waterKinds[bj]! !== WATER_NONE
    : padded.waterKinds[aj] === WATER_LAKE &&
      padded.waterKinds[bj] === WATER_LAKE &&
      padded.waterRoots[aj] === padded.waterRoots[a0] &&
      padded.waterRoots[bj] === padded.waterRoots[a0];

const ownsExit = (
  padded: PaddedTile,
  a: number,
  b: number,
  tile: SignedTile,
  nb: SignedTile,
): boolean => {
  if (padded.waterKinds[a] === WATER_LAKE) return compareTiles(tile, nb) < 0;
  if (padded.waterKinds[b] !== WATER_STREAM) return true;
  return padded.waterLevels[a]! !== padded.waterLevels[b]!
    ? padded.waterLevels[a]! > padded.waterLevels[b]!
    : padded.flows[a]! !== padded.flows[b]!
      ? padded.flows[a]! < padded.flows[b]!
      : compareTiles(tile, nb) < 0;
};

/** Merges contiguous stream or same-lake border crossings into one exit record at the maximum-flow cell, owned by the upstream or lexicographically smaller tile. */
const scanBorder = (
  exits: RegionEdgeExit[],
  padded: PaddedTile,
  dir: readonly [number, -1 | 0 | 1, -1 | 0 | 1],
  T: number,
  tile: SignedTile,
  s: CatchmentSummary,
): void => {
  const [dIdx, dx, dz] = dir;
  const nb: SignedTile = { tx: tile.tx + dx, tz: tile.tz + dz };
  const [minX, minZ] = [tile.tx * T, tile.tz * T];
  for (let t = 0; t < T;) {
    const [a0, b0] = borderPair(dIdx, t, T, padded.size);
    const k = padded.waterKinds[a0]!;
    const valid =
      (k === WATER_STREAM && padded.waterKinds[b0]! !== WATER_NONE) ||
      (k === WATER_LAKE &&
        padded.waterKinds[b0] === WATER_LAKE &&
        padded.waterRoots[a0] === padded.waterRoots[b0]);
    if (!valid) {
      t += 1;
      continue;
    }
    let [best, bestFl, j] = [t, Math.max(padded.flows[a0]!, padded.flows[b0]!), t + 1];
    while (j < T) {
      const [aj, bj] = borderPair(dIdx, j, T, padded.size);
      if (!sameCrossing(padded, a0, aj, bj)) break;
      const fl = Math.max(padded.flows[aj]!, padded.flows[bj]!);
      if (k === WATER_STREAM && fl > bestFl) [best, bestFl] = [j, fl];
      j += 1;
    }
    const [a, b] = borderPair(dIdx, best, T, padded.size);
    if (ownsExit(padded, a, b, tile, nb)) {
      const [ax, az] = [minX + (a % padded.size) - 1, minZ + ((a / padded.size) | 0) - 1];
      exits.push(
        Object.freeze({
          id: `${formatId(s.terrainId, s.seed, 'e', ax, az)}:${dIdx}`,
          fromCell: Object.freeze({ x: ax, z: az }),
          toCell: Object.freeze({ x: ax + dx, z: az + dz }),
          dx,
          dz,
          dirIndex: dIdx,
          ownerTile: Object.freeze({ ...tile }),
          targetTile: Object.freeze(nb),
          heightTicks: padded.heights[a]!,
          waterLevelTicks: padded.waterLevels[a]!,
          waterKind: k as WaterKind,
          flow: padded.flows[a]!,
          lakeId:
            k === WATER_LAKE && padded.waterRoots[a]! >= 0
              ? lakeAt(s, padded.waterRoots[a]!).id
              : null,
        }),
      );
    }
    t = j;
  }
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
    const { kind, level, root } = square;
    if (kind !== WATER_NONE) return { kind, level, root, flow: root < 0 ? 0 : s.flowM2[root]! };
    const i = (z - oz) * size + x - ox;
    if (streams.level[i]! < INF && !dryAt(terrain, x, z, s.seed))
      return {
        kind: WATER_STREAM,
        root: streams.mouth[i]!,
        level: streams.level[i]!,
        flow: streams.flow[i]!,
      };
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
    for (const [, dx, dz] of CARDINAL_DIRS) visit(cell.x + dx, cell.z + dz, cell);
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
    for (const [, dx, dz] of CARDINAL_DIRS) {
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
  const roots = new Set<number>();
  const { heights, waterKind, waterLevelTicks, slope, waterRoots, streamAxis } = groundCells(
    padded,
    waterDistance,
    (i, pi, step) => {
      const h = padded.heights[pi]!;
      const kind = padded.waterKinds[pi]!;
      const root = padded.waterRoots[pi]!;
      flow[i] = padded.flows[pi]!;
      if (kind === WATER_LAKE && root >= 0) roots.add(root);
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
    lakeOwners: Object.freeze([...roots].sort((a, b) => a - b).map((r) => lakeAt(s, r))),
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
  const padded = evalPadded(s, terrain, edits, {
    tile,
    minX,
    minZ,
    side: T,
    margin: 1,
    stride: 1,
  });
  const surface = projectSurface(s, terrain, padded, band, edits, projection);
  const edgeExits: RegionEdgeExit[] = [];
  for (const d of CARDINAL_DIRS) scanBorder(edgeExits, padded, d, T, tile, s);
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
    edgeExits: Object.freeze(edgeExits),
    footprint: footprintFor(seed, terrain, tile, s, edits, band),
  });
};
