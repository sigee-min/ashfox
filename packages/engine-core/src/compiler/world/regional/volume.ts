/** Signed world coordinates. X and Z count blocks, vertical endpoints count half blocks.
 * A run is half open. No row or iterator represents a gap between runs. */
import { blockSalt, worldBlockHash } from '../../../math/blockHash';
import type { WorldBlockIntent } from '../../../project/world/intent';
import { blendHeight, contributors, fieldHeight } from '../regions/fields';
import {
  floorDiv,
  normalizeTerrain,
  region,
  type CatchmentSummary,
  type RegionTerrainSpec,
  type SignedCell,
} from '../regions';
import { floodCuts, type WaterSpan } from '../regions/region';

export interface Run {
  readonly low: number;
  readonly high: number;
}

type Terrain = WorldBlockIntent<'terrain'>;
type Volume = NonNullable<Terrain['volumes']>[number];
interface Operand extends Run {
  readonly op: Volume['op'];
  readonly salt: number;
  readonly amplitude: number;
  readonly period: number;
  readonly edge: number;
  readonly primitive: keyof typeof primitives;
}

const primitives = {
  box: {
    bounds(v: Volume, lift: number) {
      return {
        minX: v.low[0],
        minZ: v.low[2],
        maxX: v.high[0],
        maxZ: v.high[2],
        low: v.low[1] + lift,
        high: v.high[1] + lift,
      };
    },
    // Distance to the nearest plane in quarter blocks, positive inside.
    distance(b: Operand, t: number) {
      return Math.min(b.edge, 2 * (t - b.low) + 1, 2 * (b.high - t) - 1);
    },
    certified(b: Operand, low: number, high: number) {
      return Math.min(this.distance(b, low), this.distance(b, high - 1)) > b.amplitude;
    },
  },
};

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

// Cuts partition the column into intervals with constant box membership.
// Min and max commute with the final threshold. A certified positive operand
// therefore fixes the prefix (union/subtract) or leaves it alone (intersection).
function interval(ops: readonly Operand[], low: number, high: number) {
  const boundary: Operand[] = [];
  let solid = false;
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!;
    if (low < op.low || high > op.high) {
      if (op.op === 'intersection') break;
    } else if (!primitives[op.primitive].certified(op, low, high)) {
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
    const value =
      primitives[op.primitive].distance(op, t) + volumeNoise(x, t, z, op) * op.amplitude;
    d = op.op === 'union' ? Math.max(d, value) : Math.min(d, op.op === 'subtract' ? -value : value);
  }
  // The positive half of round-to-nearest (ties away from zero) at 1/256 block.
  return d * 64 >= 0.5;
}

function surfaceOperand(floor: number, top: number): Operand {
  return {
    op: 'union',
    primitive: 'box',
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

function evaluate(x: number, z: number, ops: readonly Operand[]): Run[] {
  const cuts = [...new Set(ops.flatMap((o) => [o.low, o.high]))].sort((a, b) => a - b);
  const runs: Run[] = [];
  const add = (low: number, high: number) => {
    const last = runs.at(-1);
    if (last?.high === low) runs[runs.length - 1] = { low: last.low, high };
    else runs.push({ low, high });
  };
  for (let i = 1; i < cuts.length; i++) {
    const low = cuts[i - 1]!,
      high = cuts[i]!;
    const { solid, boundary } = interval(ops, low, high);
    if (!boundary.length) {
      if (solid) add(low, high);
    } else {
      for (let t = low; t < high; t++) if (occupied(x, t, z, boundary, solid)) add(t, t + 1);
    }
  }
  return runs;
}

export interface TerrainField {
  readonly floor: number;
  readonly top: number;
  readonly clipped: boolean;
  readonly water: ReadonlyMap<string, WaterSpan>;
  readonly tiles: ReadonlyMap<string, ReadonlyMap<number, readonly Run[]>>;
}

type Box = ReturnType<typeof primitives.box.bounds> &
  Pick<Operand, 'op' | 'salt' | 'amplitude' | 'period'> & { readonly epoch: number };

function column(
  boxes: readonly Box[],
  x: number,
  z: number,
  floor: number,
  top: number,
  epoch: number,
  layers: readonly Operand[],
) {
  const ops: Operand[] = [];
  // A missing intersection in the bin or outside this footprint resets all
  // preceding density to -Infinity. Only the already collected suffix survives.
  for (let i = boxes.length - 1; i >= 0; i--) {
    const b = boxes[i]!;
    if (b.epoch !== epoch) break;
    const edge =
      4 * Math.min(x - b.minX + 0.5, b.maxX - x - 0.5, z - b.minZ + 0.5, b.maxZ - z - 0.5);
    if (b.op === 'intersection') {
      if (edge <= 0) break;
      epoch--;
    }
    if (edge > 0) ops.push({ ...b, primitive: 'box', edge });
  }
  if (!epoch) {
    if (!ops.length && !layers.length) return;
    if (layers.length) ops.push(...layers);
    else ops.push(surfaceOperand(floor, top));
  } else {
    while (ops.length && ops.at(-1)!.op !== 'union') ops.pop();
    if (!ops.length) return [];
  }
  return evaluate(x, z, ops.reverse());
}

function binVolumes(block: Terrain, seed: number, side: number) {
  const lift = block.datum + (block.at?.[1] ?? 0);
  const bins = new Map<string, Box[]>();
  let intersections = 0;
  for (const v of block.volumes ?? []) {
    if (v.op === 'intersection') intersections++;
    const b = {
      epoch: intersections,
      ...primitives.box.bounds(v, lift),
      op: v.op,
      salt: blockSalt(block.symbol + '/' + v.name, seed),
      amplitude: 2 * (v.noise ?? 0),
      period: v.period ?? 1,
    };
    for (let tz = floorDiv(b.minZ, side); tz <= floorDiv(b.maxZ - 1, side); tz++)
      for (let tx = floorDiv(b.minX, side); tx <= floorDiv(b.maxX - 1, side); tx++) {
        const key = `${tx},${tz}`;
        if (!bins.has(key)) bins.set(key, []);
        bins.get(key)!.push(b);
      }
  }

  return { bins, intersections };
}

function addBandTiles(
  bands: NonNullable<RegionTerrainSpec['sources']>,
  bins: Map<string, Box[]>,
  side: number,
) {
  for (const { minX, minZ, maxX, maxZ } of bands)
    for (let z = floorDiv(minZ, side); z <= floorDiv(maxZ - 1, side); z++)
      for (let x = floorDiv(minX, side); x <= floorDiv(maxX - 1, side); x++) {
        const key = `${x},${z}`;
        if (!bins.has(key)) bins.set(key, []);
      }
}

// Band endpoints and all signed density tests address half-cell centres.
// Box operations are min/max, so their final sign test commutes with clipping
// these linear density intervals at their exact zero.
function layersOf(
  spec: RegionTerrainSpec,
  seed: number,
  floor: number,
  bins: Map<string, Box[]>,
  side: number,
) {
  const sources = spec.sources ?? [];
  const bands = sources.filter((s) => s.weight && (s.altitude || s.depth));
  if (!bands.length) return;
  addBandTiles(bands, bins, side);
  const domain = normalizeTerrain({ ...spec, sources: undefined });
  return (x: number, z: number, top: number) => {
    const samples = contributors(sources, x, z, seed);
    const cuts = new Set([floor, 32767]);
    for (const s of samples) {
      for (const y of [s.low, s.high]) if (y > floor && y < 32767) cuts.add(y);
    }
    if (cuts.size === 2 && !samples.some((s) => s.source.altitude || s.source.depth)) return [];
    const sorted = [...cuts].sort((a, b) => a - b);
    const base = fieldHeight(x, z, seed, domain, 1);
    const shift = top - Math.round(blendHeight(base, samples));
    const layers: Operand[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const low = sorted[i - 1]!;
      const height = blendHeight(base, samples, low + 0.5) + shift;
      const high = Math.min(sorted[i]!, Math.round(height));
      if (high > low) layers.push(surfaceOperand(low, high));
    }
    return layers.length ? layers : [surfaceOperand(floor, floor)];
  };
}

export function terrainField(
  block: Terrain,
  spec: RegionTerrainSpec,
  summary: CatchmentSummary,
  seed: number,
  floor: number,
  side: number,
  top: number,
): TerrainField {
  const { bins, intersections } = binVolumes(block, seed, side);
  const tiles = new Map<string, Map<number, readonly Run[]>>();
  const cuts: SignedCell[] = [];
  const layers = layersOf(spec, seed, floor, bins, side);
  for (const [key, boxes] of bins) {
    const [tx, tz] = key.split(',').map(Number) as [number, number];
    const tile = region(seed, spec, { tx, tz }, { number: 0, edits: [] }, summary);
    const rows = new Map<number, readonly Run[]>();
    for (let i = 0; i < tile.heights.length; i++) {
      const x = tile.minX + (i % side),
        z = tile.minZ + Math.floor(i / side);
      const runs = column(
        boxes,
        x,
        z,
        floor,
        tile.heights[i]!,
        intersections,
        layers?.(x, z, tile.heights[i]!) ?? [],
      );
      if (!runs) continue;
      rows.set(i, runs);
      const base = runs[0];
      if (base?.low === floor && base.high < tile.heights[i]!)
        cuts.push({
          x: tile.minX + (i % side),
          z: tile.minZ + Math.floor(i / side),
        });
      top = Math.max(top, runs.at(-1)?.high ?? -Infinity);
    }
    tiles.set(key, rows);
  }
  const field = {
    floor,
    top,
    tiles,
    clipped: intersections > 0,
    water: new Map<string, WaterSpan>(),
  };
  if (cuts.length) field.water = floodCuts(summary, spec, projectTerrain(field, side)!, cuts);
  return field;
}

/** A missing row keeps the preset unless an intersection clipped the whole field.
 * A ground face belongs only to the span connected to the original base. */
export function projectTerrain(field: TerrainField, side: number) {
  if (!field.tiles.size) return;
  const runsAt = (x: number, z: number) => {
    const tx = floorDiv(x, side),
      tz = floorDiv(z, side);
    return field.tiles.get(`${tx},${tz}`)?.get((z - tz * side) * side + x - tx * side);
  };
  return {
    ceiling: (x: number, z: number) => runsAt(x, z)?.[1]?.low ?? Infinity,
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
