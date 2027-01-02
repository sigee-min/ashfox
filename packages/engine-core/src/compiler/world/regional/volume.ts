/** Signed world coordinates. X and Z count blocks, vertical endpoints count half blocks.
 * A run is half open. No row or iterator represents a gap between runs. */
import { projectSegment } from '../../../math/terrainAxis';
import { worldBlockHash } from '../../../math/blockHash';
import type { WorldBlockIntent } from '../../../project/world/intent';
import { floorDiv, type RegionTerrainSpec } from '../regions';
import type { WetRun } from '../regions/region';
import { GeologyCache } from '../regions/fields';

export interface Run {
  readonly low: number;
  readonly high: number;
}

type Terrain = WorldBlockIntent<'terrain'>;
type Volume = NonNullable<Terrain['volumes']>[number];
// The step budget of one world: a fixed part that carries its sources, their outlines and a
// world of any size, and a part for the columns a larger domain can carve, up to a ceiling.
// A large private world of 8.9 million columns takes 136 million steps; 16 per column give it
// 210 million, half again as much for what it does not hold yet.
const BASE_STEPS = 2 ** 26,
  STEPS_PER_CELL = 16,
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
  readonly geology = new GeologyCache((bytes) => {
    if (bytes > 0) this.charge(0, 0, 0, bytes);
    this.scratch += bytes;
  });
  private remaining: number;
  private ticks = 2 ** 26;
  private bytes = 256 * 1024 * 1024;
  private scratch = 0;
  during<T>(bytes: number, run: () => T) {
    this.charge(0, 0, 0, bytes);
    this.scratch += bytes;
    try {
      return run();
    } finally {
      this.scratch -= bytes;
    }
  }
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
    this.need('storage', bytes + scratch + this.scratch, this.bytes);
    this.remaining -= steps;
    this.ticks -= ticks;
    this.bytes -= bytes;
  }
  retain(spans: TerrainRow) {
    if (typeof spans === 'number') {
      if (!Number.isSafeInteger(spans) || spans <= -32767 || spans > 32767)
        this.refuse({ budget: 'occupied span', asked: spans, left: this.ticks });
      // One indexed endpoint. Readers use the same implicit ground as the preset.
      this.charge(1, 1, 64);
      return;
    }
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
export function surfaceRuns(low: number, work?: FieldWork) {
  const profiles = new Map<number, readonly Run[]>();
  return (high: number) => {
    let profile = profiles.get(high);
    if (!profile) {
      work?.charge(1, 0, 112, 96);
      // This certified operand has no horizontal edges or noise. Its run is independent of x and z.
      profile = evaluate(0, 0, [surfaceOperand(low, high)]);
      profiles.set(high, profile);
    }
    return profile;
  };
}

function wholeFaces({ low, high }: Run) {
  return Number.isInteger(low) && Number.isInteger(high);
}

function evaluate(x: number, z: number, ops: readonly Operand[], work?: FieldWork): Run[] {
  // A lone union with whole faces and no edge or noise is its own run.
  if (ops.length === 1) {
    const face = ops[0]!;
    const { op, edge, amplitude, low, high } = face;
    if (op === 'union' && edge === Infinity && !amplitude && wholeFaces(face))
      return high > low ? [{ low, high }] : [];
  }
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

export type TerrainRow = number | readonly Run[];

export function explicitRuns(row: TerrainRow | undefined, clipped: boolean) {
  if (typeof row === 'number') return;
  return row ?? (clipped ? [] : undefined);
}

export interface TerrainField {
  readonly fills: readonly Volume[];
  readonly protectedRock: ReadonlyMap<string, readonly Stamp[]>;
  readonly floor: number;
  readonly top: number;
  readonly clipped: boolean;
  readonly water: ReadonlyMap<string, WetRun[]>;
  readonly tiles: ReadonlyMap<string, ReadonlyMap<number, TerrainRow>>;
}

type Edge = NonNullable<Volume['sweep']>['edges'][number];
export interface Stamp extends Pick<Operand, 'op' | 'salt' | 'amplitude' | 'period'> {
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

function operandsAt(stamps: readonly Stamp[], x: number, z: number, epoch: number) {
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
  return { ops, clipped: epoch > 0 };
}

export function column(
  stamps: readonly Stamp[],
  x: number,
  z: number,
  floor: number,
  top: number,
  epoch: number,
  layers: TerrainRow | undefined,
  work: FieldWork,
) {
  const { ops, clipped } = operandsAt(stamps, x, z, epoch);
  if (!clipped) {
    const base = layers ?? top;
    if (!ops.length && (typeof base === 'number' ? Number.isInteger(base) : base.every(wholeFaces)))
      return base;
    if (typeof base === 'number') ops.push(surfaceOperand(floor, base));
    else for (const r of base) ops.push(surfaceOperand(r.low, r.high));
  } else {
    while (ops.length && ops.at(-1)!.op !== 'union') ops.pop();
    if (!ops.length) return [];
  }
  return evaluate(x, z, ops.reverse(), work);
}

/** A missing row keeps the preset unless an intersection clipped the whole field.
 * A ground face belongs only to the span connected to the original base. */
export function projectTerrain(field: Omit<TerrainField, 'fills'>, side: number) {
  if (!field.tiles.size) return;
  const rowAt = (x: number, z: number) => {
    const tx = floorDiv(x, side),
      tz = floorDiv(z, side);
    return field.tiles.get(`${tx},${tz}`)?.get((z - tz * side) * side + x - tx * side);
  };
  return {
    runs: (x: number, z: number) => explicitRuns(rowAt(x, z), field.clipped),
    floor: field.floor,
    water: field.water,
    height(x: number, z: number, eyeTick?: number) {
      const runs = rowAt(x, z);
      if (typeof runs === 'number')
        return eyeTick !== undefined && eyeTick < runs ? field.floor : runs;
      if (!runs && !field.clipped) return;
      if (eyeTick !== undefined)
        return runs?.reduce((y, s) => (s.high <= eyeTick ? s.high : y), field.floor) ?? field.floor;
      return runs?.find((s) => s.low <= field.floor && s.high > field.floor)?.high ?? field.floor;
    },
  };
}
