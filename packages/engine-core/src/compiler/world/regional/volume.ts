/** Signed world coordinates. X and Z count blocks, vertical endpoints count half blocks.
 * A run is half open. No row or iterator represents a gap between runs. */
import { projectSegment } from '../../../math/terrainAxis';
import { capsuleRow, ringRow } from '../../../math/terrainMask';
import { blockSalt, worldBlockHash } from '../../../math/blockHash';
import type { WorldBlockIntent } from '../../../project/world/intent';
import { blendHeight, candidates, contributors, presetTicks, rimReach } from '../regions/fields';
import {
  floorDiv,
  normalizeTerrain,
  type CatchmentSummary,
  type RegionTerrainSpec,
  type SignedCell,
} from '../regions';
import type { TerrainSource } from '../regions/types';
import { floodCuts, tileSampler, type WetRun } from '../regions/region';

export interface Run {
  readonly low: number;
  readonly high: number;
}

type Terrain = WorldBlockIntent<'terrain'>;
type Volume = NonNullable<Terrain['volumes']>[number];
// The step budget of one world: a fixed part that carries its sources, their outlines and a
// world of any size, and a part for the columns a larger domain can carve, up to a ceiling.
const BASE_STEPS = 2 ** 26,
  STEPS_PER_CELL = 8,
  MAX_STEPS = 2 ** 28;

type FieldBudget = 'sample step' | 'occupied span' | 'storage';
interface FieldShortage {
  readonly budget: FieldBudget;
  readonly asked: number;
  readonly left: number;
}

/** Charge union occupancy once, and the independent cost of evaluating repeated operands.
 * All counters are debited before expanding the corresponding loop or retaining its rows. */
export class FieldWork {
  private remaining: number;
  private ticks = 2 ** 26;
  private bytes = 256 * 1024 * 1024;
  constructor(
    spec: RegionTerrainSpec,
    cells: number,
    private readonly refuse: (shortage: FieldShortage) => never,
  ) {
    if (!Number.isSafeInteger(cells) || cells < 0)
      refuse({ budget: 'sample step', asked: cells, left: MAX_STEPS });
    this.remaining = Math.min(MAX_STEPS, BASE_STEPS + STEPS_PER_CELL * cells);
    // Each source brings its own normalized preset. Repeated references
    // still cost a traversal, even where the resulting heights coincide.
    const sources = spec.sources ?? [];
    this.charge(1 + sources.length + (spec.landforms?.length ?? 0));
    for (const { preset, profile } of sources)
      this.charge(1 + preset.landforms.length + profile.axis.length);
  }
  private need(budget: FieldBudget, asked: number, left: number) {
    if (!Number.isSafeInteger(asked) || asked < 0 || asked > left)
      this.refuse({ budget, asked, left });
  }
  charge(steps: number, ticks = 0, bytes = 0, scratch = 0) {
    this.need('sample step', steps, this.remaining);
    this.need('occupied span', ticks, this.ticks);
    this.need('storage', bytes + scratch, this.bytes);
    this.remaining -= steps;
    this.ticks -= ticks;
    this.bytes -= bytes;
  }
  retain(spans: readonly Run[]) {
    let end = -Infinity;
    let occupied = 0;
    for (const { low, high } of spans) {
      if (low < end || high <= low || low < -32767 || high > 32767)
        this.refuse({ budget: 'occupied span', asked: high - low, left: this.ticks });
      occupied += high - low;
      end = high;
    }
    this.charge(0, occupied, 64 + 48 * spans.length);
  }
}

interface Operand extends Run {
  readonly op: Volume['op'];
  readonly salt: number;
  readonly amplitude: number;
  readonly period: number;
  readonly edge: number;
}

// Signed distance to the nearest boundary in quarter blocks.
function distance(b: Operand, t: number) {
  return Math.min(b.edge, 2 * (t - b.low) + 1, 2 * (b.high - t) - 1);
}

export function volumeNoise(
  x: number,
  t: number,
  z: number,
  { period: p, salt }: Pick<Operand, 'period' | 'salt'>,
) {
  const side = 2 * p;
  const u = floorDiv(2 * x + 1, side),
    v = floorDiv(2 * t + 1, 2 * side),
    w = floorDiv(2 * z + 1, side);
  const dx = 2 * x + 1 - u * side,
    dy = 2 * t + 1 - v * 2 * side,
    dz = 2 * z + 1 - w * side;
  const row = (j: number, k: number) =>
    (worldBlockHash(u, j, k, salt) >> 16) * (side - dx) +
    (worldBlockHash(u + 1, j, k, salt) >> 16) * dx;
  const plane = (k: number) => row(v, k) * (2 * side - dy) + row(v + 1, k) * dy;
  // 16-bit corners and p <= 1024 keep all intermediate numerators below 2^50.
  return (plane(w) * (side - dz) + plane(w + 1) * dz) / (2 * side ** 3 * 32768);
}

// Cuts partition the column into intervals with constant operand membership.
// Min and max commute with the final threshold. A certified positive operand
// therefore fixes the prefix (union/subtract) or leaves it alone (intersection).
function interval(ops: readonly Operand[], low: number, high: number) {
  const boundary: Operand[] = [];
  let solid = false;
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!;
    if (low < Math.floor(op.low) || high > Math.ceil(op.high)) {
      if (op.op === 'intersection') break;
    } else if (Math.min(distance(op, low), distance(op, high - 1)) <= op.amplitude + 1 / 128) {
      boundary.push(op);
    } else if (op.op !== 'intersection') {
      solid = op.op === 'union';
      break;
    }
  }
  // No subtraction or intersection can create support before the first union.
  while (!solid && boundary.length && boundary.at(-1)!.op !== 'union') boundary.pop();
  return { solid, boundary: boundary.reverse() };
}

function occupied(x: number, t: number, z: number, ops: readonly Operand[], solid: boolean) {
  let d = solid ? Infinity : -Infinity;
  for (const op of ops) {
    const value = distance(op, t) + (op.amplitude ? volumeNoise(x, t, z, op) * op.amplitude : 0);
    d = op.op === 'union' ? Math.max(d, value) : Math.min(d, op.op === 'subtract' ? -value : value);
  }
  // The positive half of round-to-nearest (ties away from zero) at 1/256 block.
  return d * 64 >= 0.5;
}

function surfaceOperand(floor: number, top: number): Operand {
  return {
    op: 'union',
    low: floor,
    high: top,
    edge: Infinity,
    salt: 0,
    amplitude: 0,
    period: 1,
  };
}

/** Repeated surface elevations share one immutable profile through worker transfers. */
export function surfaceRuns(low: number) {
  const profiles = new Map<number, readonly Run[]>();
  return (high: number) => {
    let profile = profiles.get(high);
    if (!profile) {
      // This certified operand has no horizontal edges or noise. Its run is independent of x and z.
      profile = evaluate(0, 0, [surfaceOperand(low, high)]);
      profiles.set(high, profile);
    }
    return profile;
  };
}

function evaluate(x: number, z: number, ops: readonly Operand[], work?: FieldWork): Run[] {
  // A lone union with whole faces and no edge or noise is its own run.
  const { op, edge, amplitude, low, high } = ops[0] ?? surfaceOperand(0, 0);
  const plain = op === 'union' && edge === Infinity && !amplitude;
  if (ops.length === 1 && plain && Number.isInteger(low) && Number.isInteger(high))
    return high > low ? [{ low, high }] : [];
  work?.charge(ops.length);
  const cuts = [
    ...new Set(
      ops.flatMap((o) => [
        Math.floor(o.low),
        Math.ceil(o.low),
        Math.floor(o.high),
        Math.ceil(o.high),
      ]),
    ),
  ].sort((a, b) => a - b);
  const runs: Run[] = [];
  const add = (low: number, high: number) => {
    const last = runs.at(-1);
    if (last?.high === low) runs[runs.length - 1] = { low: last.low, high };
    else runs.push({ low, high });
  };
  for (let i = 1; i < cuts.length; i++) {
    const low = cuts[i - 1]!,
      high = cuts[i]!;
    work?.charge(ops.length);
    const { solid, boundary } = interval(ops, low, high);
    work?.charge(boundary.length * (high - low));
    if (!boundary.length) {
      if (solid) add(low, high);
    } else {
      for (let t = low; t < high; t++) if (occupied(x, t, z, boundary, solid)) add(t, t + 1);
    }
  }
  return runs;
}

/** The sign of each quantized run is exact at every tick centre. Reuse it as the
 * prefix of the final composition after the zone has graded its contacts. */
export function placedRuns(
  x: number,
  z: number,
  runs: readonly Run[],
  cuts: readonly Run[],
  guards: readonly Stamp[],
) {
  return evaluate(x, z, [
    ...runs.map((r) => surfaceOperand(r.low, r.high)),
    ...cuts.map((r) => ({ ...surfaceOperand(r.low, r.high), op: 'subtract' as const })),
    ...guards.flatMap((guard) => {
      const span = section(guard, x + 0.5, z + 0.5);
      return span ? [{ ...guard, ...span }] : [];
    }),
  ]);
}

export interface TerrainField {
  readonly fills: readonly Volume[];
  readonly protectedRock: ReadonlyMap<string, readonly Stamp[]>;
  readonly floor: number;
  readonly top: number;
  readonly clipped: boolean;
  readonly water: ReadonlyMap<string, WetRun[]>;
  readonly tiles: ReadonlyMap<string, ReadonlyMap<number, readonly Run[]>>;
}

type Edge = NonNullable<Volume['sweep']>['edges'][number];
interface Stamp extends Pick<Operand, 'op' | 'salt' | 'amplitude' | 'period'> {
  readonly volume: Volume;
  readonly lift: number;
  readonly epoch: number;
  readonly edges: Edge[];
}

function section({ volume: v, lift }: Stamp, x: number, z: number) {
  const [x0, y0, z0] = v.low,
    [x1, y1, z1] = v.high;
  const low = y0 + lift,
    high = y1 + lift;
  if (!v.shape || v.shape === 'box') {
    const edge = 4 * Math.min(x - x0, x1 - x, z - z0, z1 - z);
    if (edge > 0) return { low, high, edge };
    return;
  }
  const radius = Math.hypot((2 * x - x0 - x1) / (x1 - x0), (2 * z - z0 - z1) / (z1 - z0));
  if (radius >= 1) return;
  const edge = 2 * Math.min(x1 - x0, z1 - z0) * (1 - radius);
  const h = high - low;
  if (v.shape === 'chamber') {
    const inset = (h * (1 - Math.sqrt(1 - radius * radius))) / 2;
    return { low: low + inset, high: high - inset, edge };
  }
  if (v.shape === 'dome') return { low, high: low + h * Math.sqrt(1 - radius * radius), edge };
  if (v.shape === 'landing') return { low: low + h * radius * radius, high, edge };
  return { low, high, edge };
}

export function incident(v: Volume, end: boolean, lift: number) {
  const edges = v.sweep!.edges;
  const { a, b } = end ? edges.at(-1)! : edges[0]!;
  const p = end ? b : a,
    q = end ? a : b;
  const x = p.x - q.x,
    z = p.z - q.z;
  const dx = Math.abs(x) > Math.abs(z) ? Math.sign(x) : 0,
    dz = dx ? 0 : Math.sign(z);
  return { x: p.x, z: p.z, y: lift + p.floor, dx, dz, width: 2 * p.radius, height: p.clearance };
}

// Trim the rounded end cap at a claimed aperture. The cell across the
// threshold belongs to the mouth or doorway, including its lining.
function beyondEnd(v: Volume, end: boolean, x: number, z: number) {
  const p = incident(v, end, 0);
  return (Math.floor(x) - p.x) * p.dx + (Math.floor(z) - p.z) * p.dz > 0;
}

// A join chooses the nearest covered axis sample. Stable edge ids settle equal
// distances independently of the tile that supplied the candidates.
export function nearest(v: Volume, edges: readonly Edge[], x: number, z: number, lining: number) {
  let best: { edge: Edge; t: number; distance: number; radius: number } | undefined;
  for (const edge of edges) {
    if (x < edge.minX || x >= edge.maxX || z < edge.minZ || z >= edge.maxZ) continue;
    const { a, b } = edge;
    const { t, distance } = projectSegment(a, b, x, z);
    const radius = a.radius + (b.radius - a.radius) * t;
    if (distance >= radius + lining / 2) continue;
    if (!best || distance < best.distance || (distance === best.distance && edge.id < best.edge.id))
      best = { edge, t, distance, radius };
  }
  if (best && v.start) {
    const { a, b } = best.edge;
    if (a.length < best.radius + lining && beyondEnd(v, false, x, z)) return;
    if (v.sweep!.length - b.length < best.radius + lining && beyondEnd(v, true, x, z)) return;
  }
  return best;
}

function sweep(ops: Operand[], stamp: Stamp, x: number, z: number) {
  const { volume: v, lift, edges } = stamp;
  const lining = v.lining ?? 0;
  const hit = nearest(v, edges, x, z, lining);
  if (!hit) return;
  const {
    edge: { a, b },
    t,
    distance,
    radius,
  } = hit;
  const mix = (key: 'floor' | 'clearance' | 'depth' | 'bank' | 'exponent' | 'length') =>
    a[key] + (b[key] - a[key]) * t;
  const bank = mix('bank');
  const rise = bank
    ? Math.max(0, 1 - (1 - Math.min(1, distance / radius)) / bank) ** mix('exponent')
    : 0;
  const along = mix('length');
  const fade = v.fade ? Math.min(1, along / v.fade, (v.sweep!.length - along) / v.fade) : 1;
  const floor = lift + mix('floor');
  const low = floor + mix('depth') * (1 - fade * (1 - rise)),
    high = floor + mix('clearance');
  const edge = 4 * (radius - distance);
  // Collected in reverse order. Cut the full bore after laying its shell.
  if (edge > 0 && high > low) ops.push({ ...stamp, low, high, edge });
  if (lining)
    ops.push({
      ...stamp,
      op: 'union',
      low: low - lining,
      high: high + lining,
      edge: edge + 2 * lining,
      amplitude: 0,
    });
}

function column(
  stamps: readonly Stamp[],
  x: number,
  z: number,
  floor: number,
  top: () => number,
  epoch: number,
  layers: readonly Operand[],
  work: FieldWork,
) {
  const ops: Operand[] = [];
  // A missing intersection resets the preceding density to -Infinity.
  for (let i = stamps.length - 1; i >= 0; i--) {
    const stamp = stamps[i]!;
    if (stamp.epoch !== epoch) break;
    if (stamp.volume.sweep) {
      sweep(ops, stamp, x + 0.5, z + 0.5);
      continue;
    }
    const span = section(stamp, x + 0.5, z + 0.5);
    if (stamp.op === 'intersection') {
      if (!span) break;
      epoch--;
    }
    if (span) ops.push({ ...stamp, ...span });
  }
  if (!epoch) {
    if (!ops.length && !layers.length) return;
    if (layers.length) ops.push(...layers);
    else ops.push(surfaceOperand(floor, top()));
  } else {
    while (ops.length && ops.at(-1)!.op !== 'union') ops.pop();
    if (!ops.length) return [];
  }
  return evaluate(x, z, ops.reverse(), work);
}

// Why a column is visited: a volume or a band lies over it, and its layers are evaluated
// where a band or an undercut can reach.
const VISIT = 1,
  LAYERED = 2;
type Bounds = Pick<Edge, 'minX' | 'maxX' | 'minZ' | 'maxZ'>;
type Bin = {
  stamps: Stamp[];
  fills: Volume[];
  bounds: (Bounds & { flags: number })[];
  under?: Uint8Array;
};
type FieldBins = { map: Map<string, Bin>; work: FieldWork };

function binOf(bins: FieldBins, key: string): Bin {
  let bin = bins.map.get(key);
  if (!bin) bins.map.set(key, (bin = { stamps: [], fills: [], bounds: [] }));
  return bin;
}

function binFootprint(
  bins: FieldBins,
  side: number,
  b: Bounds,
  flags: number,
  add?: (bin: Bin) => void,
) {
  const width = floorDiv(b.maxX - 1, side) - floorDiv(b.minX, side) + 1;
  const depth = floorDiv(b.maxZ - 1, side) - floorDiv(b.minZ, side) + 1;
  bins.work.charge((b.maxX - b.minX) * (b.maxZ - b.minZ) + width * depth, 0, width * depth * 128);
  for (let z = floorDiv(b.minZ, side); z <= floorDiv(b.maxZ - 1, side); z++)
    for (let x = floorDiv(b.minX, side); x <= floorDiv(b.maxX - 1, side); x++) {
      const bin = binOf(bins, `${x},${z}`);
      bin.bounds.push({ ...b, flags });
      add?.(bin);
    }
}

// Clip each segment and band separately. The terrain sampler supplies its own halo.
function footprint({ bounds, under }: Bin, x: number, z: number, side: number) {
  const mask = under?.slice() ?? new Uint8Array(side * side);
  for (const b of bounds) {
    const left = Math.max(0, b.minX - x),
      right = Math.min(side, b.maxX - x);
    for (let row = Math.max(0, b.minZ - z); row < Math.min(side, b.maxZ - z); row++)
      for (let at = row * side + left; at < row * side + right; at++) mask[at]! |= b.flags;
  }
  return mask;
}

function binVolumes(block: Terrain, seed: number, side: number, work: FieldWork) {
  const lift = block.datum + (block.at?.[1] ?? 0);
  const bins = { map: new Map<string, Bin>(), work };
  let intersections = 0;
  const ordered = [...(block.volumes ?? [])].sort(
    (a, b) => Number(a.op === 'protect') - Number(b.op === 'protect'),
  );
  for (const v of ordered) {
    if (v.op === 'fill') {
      const [minX, , minZ] = v.low,
        [maxX, , maxZ] = v.high;
      binFootprint(bins, side, { minX, maxX, minZ, maxZ }, VISIT, (bin) => bin.fills.push(v));
      continue;
    }
    if (v.op === 'intersection') intersections++;
    const stamp = {
      epoch: intersections,
      lift,
      volume: v,
      op: v.op === 'protect' ? ('union' as const) : v.op,
      salt: blockSalt(block.symbol + '/' + v.name, seed),
      amplitude: 2 * (v.noise ?? 0),
      period: v.period ?? 1,
    };
    const bounds = {
      minX: v.low[0],
      maxX: v.high[0],
      minZ: v.low[2],
      maxZ: v.high[2],
    };
    for (const edge of v.sweep?.edges ?? [undefined]) {
      binFootprint(bins, side, edge ?? bounds, VISIT, ({ stamps }) => {
        if (stamps.at(-1)?.volume !== v) stamps.push({ ...stamp, edges: [] });
        if (edge) stamps.at(-1)!.edges.push(edge);
      });
    }
  }
  return { bins, intersections };
}

// Columns [first, last] of one world row, marked in the tiles that hold them.
function markRow(bins: FieldBins, side: number, z: number, first: number, last: number) {
  if (last < first) return;
  bins.work.charge(last - first + 1);
  const tz = floorDiv(z, side);
  for (let tx = floorDiv(first, side); tx <= floorDiv(last, side); tx++) {
    const key = `${tx},${tz}`;
    if (!bins.map.get(key)?.under) bins.work.charge(0, 0, 128, side * side);
    const bin = binOf(bins, key);
    bin.under ??= new Uint8Array(side * side);
    const row = (z - tz * side) * side - tx * side;
    const end = Math.min(last, tx * side + side - 1);
    bin.under.fill(LAYERED, row + Math.max(first, tx * side), row + end + 1);
  }
}

// An undercut is a fracture of the rim: the column lies no further inside a segment than the
// rim can be displaced, no further outside than that and one block, and inside the polygon.
// Neighbouring segments of a spline cover much the same columns, so a row is joined first.
function binUndercut(source: TerrainSource, bins: FieldBins, side: number) {
  const { axis } = source.profile;
  const m = source.preset.blockMeters;
  const shift = (radius: number) => rimReach(radius * m) / m;
  const segments = axis.slice(1).map((b, i) => {
    const a = axis[i]!;
    const least = Math.min(a.radius, b.radius),
      most = Math.max(a.radius, b.radius);
    return { a, b, inner: least - shift(least) - 0.001, outer: most + shift(most) + 1.001 };
  });
  for (let z = source.minZ; z < source.maxZ; z++) {
    const w = z - source.z;
    bins.work.charge(1 + segments.length);
    const spans: [number, number][] = [];
    for (const { a, b, inner, outer } of segments) {
      const reach = capsuleRow(a, b, outer, w);
      if (!reach) continue;
      const hole = inner > 0 ? capsuleRow(a, b, inner, w) : undefined;
      if (!hole) spans.push([reach[0], reach[1]]);
      else spans.push([reach[0], hole[0]], [hole[1], reach[1]]);
    }
    if (!spans.length) continue;
    const inside = ringRow(source.ring, w + 0.5);
    spans.sort((a, b) => a[0] - b[0]);
    let next = -Infinity;
    for (const [from, to] of spans) {
      // The crossings are rounded outwards, never past the source that was checked.
      for (const [enter, leave] of inside) {
        const first = Math.max(next, Math.ceil(Math.max(from, enter - 1)));
        const last = Math.floor(Math.min(to, leave));
        const [left, right] = [source.x + first, source.x + last];
        markRow(bins, side, z, Math.max(source.minX, left), Math.min(source.maxX - 1, right));
      }
      next = Math.max(next, Math.floor(to) + 1);
    }
  }
}

// Vertical bands can reach their whole source; a canyon only its undercut.
function binLayers(spec: RegionTerrainSpec, bins: FieldBins, side: number) {
  const sources = spec.sources ?? [];
  const bands = sources.filter((s) => s.weight && (s.altitude || s.depth));
  const canyons = sources.filter(
    (s) => s.weight && s.profile.section === 'canyon' && !s.altitude && !s.depth,
  );
  for (const band of bands) binFootprint(bins, side, band, VISIT | LAYERED);
  for (const canyon of canyons) binUndercut(canyon, bins, side);
  return bands.length + canyons.length;
}

// Band endpoints and all signed density tests address half-cell centres.
// Volume operations are min/max, so their final sign test commutes with clipping
// these linear density intervals at their exact zero.
function layersOf(
  spec: RegionTerrainSpec,
  seed: number,
  floor: number,
  bins: FieldBins,
  side: number,
) {
  if (!binLayers(spec, bins, side)) return;
  const domain = normalizeTerrain(spec);
  // One lookup of the sources that reach a tile serves all its columns.
  let key = '',
    near: ReturnType<typeof candidates> = [];
  return (x: number, z: number, top: () => number) => {
    const [minX, minZ] = [floorDiv(x, side) * side, floorDiv(z, side) * side];
    if (key !== `${minX},${minZ}`) {
      key = `${minX},${minZ}`;
      near = candidates(spec, minX, minZ, bins.work, minX + side - 1, minZ + side - 1);
    }
    const samples = contributors(near, x, z, seed, bins.work);
    if (!samples.some((s) => s.gap || s.source.altitude || s.source.depth)) return [];
    bins.work.charge(samples.length ** 2);
    const cuts = new Set([floor, 32767]);
    for (const s of samples) {
      cuts.add(s.low).add(s.high);
      if (s.gap) cuts.add(s.gap.low).add(s.gap.high);
    }
    const sorted = [...cuts].filter((y) => y >= floor && y <= 32767).sort((a, b) => a - b);
    bins.work.charge(sorted.length * samples.length ** 2);
    const base = presetTicks(x, z, seed, domain, 1);
    const shift = top() - Math.round(blendHeight(base, samples, domain.seaLevelTicks));
    const layers: Operand[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const low = sorted[i - 1]!;
      const height = blendHeight(base, samples, domain.seaLevelTicks, low + 0.5) + shift;
      const high = Math.min(sorted[i]!, Math.round(height));
      if (high <= low) continue;
      // Pieces that touch on a whole face are one support and one operand.
      const last = layers.at(-1);
      if (last?.high === low && Number.isInteger(low))
        layers[layers.length - 1] = surfaceOperand(last.low, high);
      else layers.push(surfaceOperand(low, high));
    }
    return layers.length ? layers : [surfaceOperand(floor, floor)];
  };
}

// Preserve the catchment in its original gap beneath a detached shelf.
// A lower opening must be reached later through a wet face, never seeded vertically.
function seedGap(
  column: ReturnType<ReturnType<typeof tileSampler>>,
  runs: readonly Run[],
  water: Map<string, WetRun[]>,
  x: number,
  z: number,
) {
  const { kind, level, height, flow, root } = column;
  if (!kind) return;
  const bed = runs.findIndex((r) => r.high >= height && r.high < level);
  if (bed < 0) return;
  const low = runs[bed]!.high,
    high = Math.min(level, runs[bed + 1]?.low ?? level);
  if (high > low) water.set(`${x},${z}`, [{ low, high, kind, level, flow, root }]);
}

// Where nothing is evaluated, a volume or band still leaves the surface to be read.
function untouched(flags: number, floor: number, top: () => number) {
  if (flags & VISIT) return [{ low: floor, high: top() }];
}

// A missing row means the preset surface, or nothing once the field is clipped; no clipped
// column equals that surface, because the floor lies below every volume. Fill placement
// reads the ground from the row: a fall everywhere, a basin only where it pours onto it.
function implied(
  spans: readonly Run[],
  ground: Run,
  fills: readonly Volume[],
  x: number,
  z: number,
  lift: number,
) {
  const [only] = spans;
  if (spans.length !== 1 || only!.low !== ground.low || only!.high !== ground.high) return false;
  return !fills.some(
    ({ body, low, high }) =>
      x >= low[0] &&
      x < high[0] &&
      z >= low[2] &&
      z < high[2] &&
      (body === 'waterfall' || (ground.high >= low[1] + lift && ground.high < high[1] + lift)),
  );
}

// Protection guards its tile whether or not a column there has a row.
function protection(bins: ReadonlyMap<string, Bin>) {
  const guards = [...bins].map(
    ([key, { stamps }]) => [key, stamps.filter((s) => s.volume.op === 'protect')] as const,
  );
  return new Map(guards.filter(([, stamps]) => stamps.length));
}

export function terrainField(
  block: Terrain,
  spec: RegionTerrainSpec,
  summary: CatchmentSummary,
  seed: number,
  floor: number,
  side: number,
  top: number,
  work: FieldWork,
) {
  const { bins, intersections } = binVolumes(block, seed, side, work);
  const lift = block.datum + (block.at?.[1] ?? 0);
  const tiles = new Map<string, Map<number, readonly Run[]>>();
  const cuts: SignedCell[] = [];
  const water = new Map<string, WetRun[]>();
  const protectedRock = protection(bins.map);
  const layers = layersOf(spec, seed, floor, bins, side);
  const domain = normalizeTerrain(spec);
  for (const [key, bin] of bins.map) {
    const { stamps, fills } = bin;
    const [tx, tz] = key.split(',').map(Number) as [number, number];
    const [minX, minZ] = [tx * side, tz * side];
    const mask = footprint(bin, minX, minZ, side);
    const visited = mask.filter(Boolean).length;
    work.charge(visited * stamps.reduce((n, s) => n + 1 + s.edges.length, fills.length));
    const sample = tileSampler(summary, domain, { tx, tz }, work);
    const rows = new Map<number, readonly Run[]>();
    for (let i = 0; i < mask.length; i++) {
      const flags = mask[i]!;
      if (!flags) continue;
      const x = minX + (i % side),
        z = minZ + Math.floor(i / side);
      const height = () => sample(i).height;
      const under = flags & LAYERED ? layers?.(x, z, height) : undefined;
      const spans =
        column(stamps, x, z, floor, height, intersections, under ?? [], work) ??
        untouched(flags, floor, height);
      top = Math.max(top, spans?.at(-1)?.high ?? -Infinity);
      if (!spans || implied(spans, { low: floor, high: height() }, fills, x, z, lift)) continue;
      work.retain(spans);
      rows.set(i, spans);
      seedGap(sample(i), spans, water, x, z);
      const base = spans[0];
      if (base?.low === floor && base.high < height()) cuts.push({ x, z });
    }
    if (rows.size || intersections) tiles.set(key, rows);
  }
  const field = {
    floor,
    top,
    tiles,
    protectedRock,
    clipped: intersections > 0,
    water,
  };
  if (cuts.length) floodCuts(summary, spec, projectTerrain(field, side)!, cuts, water);
  return field;
}

/** A missing row keeps the preset unless an intersection clipped the whole field.
 * A ground face belongs only to the span connected to the original base. */
export function projectTerrain(field: Omit<TerrainField, 'fills'>, side: number) {
  if (!field.tiles.size) return;
  const runsAt = (x: number, z: number) => {
    const tx = floorDiv(x, side),
      tz = floorDiv(z, side);
    return field.tiles.get(`${tx},${tz}`)?.get((z - tz * side) * side + x - tx * side);
  };
  return {
    runs: runsAt,
    floor: field.floor,
    water: field.water,
    height(x: number, z: number, eyeTick?: number) {
      const runs = runsAt(x, z);
      if (!runs && !field.clipped) return;
      if (eyeTick !== undefined)
        return runs?.reduce((y, s) => (s.high <= eyeTick ? s.high : y), field.floor) ?? field.floor;
      return runs?.find((s) => s.low <= field.floor && s.high > field.floor)?.high ?? field.floor;
    },
  };
}
