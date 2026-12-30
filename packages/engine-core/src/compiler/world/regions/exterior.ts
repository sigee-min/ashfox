/**
 * Ownership: the terrain and water beyond the terrain domain, for the ring of a regional world
 * (#3721).
 * Guarantees: the same signed-coordinate ground as inside; beyond the node grid the grid goes on,
 * so the sea contour of a border line is the same from both sides, and ground below sea level is
 * ocean. A stream that ends on the grid edge runs on downhill node by node, its level never
 * rising, until the sea or the reach; the seed chooses among equally low nodes, so that flat ground
 * gives no straight channel. Samples every `stride` blocks.
 */
import { CREST_WIDTH, openGap, rimReach } from './fields';
import { sampleBaseTicks } from './catchment';
import { floorDiv, hashCoords } from './coords';
import {
  bankRadius,
  type BankSection,
  groundCells,
  evalPadded,
  evalSquareRim,
  type StreamBuffer,
  stampLine,
  type SquareState,
} from './region';
import { waterDistances } from './shore';
import {
  STREAM_FLOW_THRESHOLD_M2,
  WATER_NONE,
  WATER_OCEAN,
  type CatchmentSummary,
  type NormalizedTerrain,
} from './types';

interface River {
  readonly mouth: number;
  /** Triples of block X, block Z and level, indexed by steps beyond the grid. */
  readonly points: Float64Array;
  readonly flow: number;
}

const AROUND: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
];

/** The grid edge nodes where a stream ends. */
const mouths = (s: CatchmentSummary): number[] => {
  const found = new Set<number>();
  for (let i = 0; i < s.parent.length; i += 1) {
    const p = s.parent[i]!;
    if (p < 0 || s.isSea[p] || s.parent[p]! >= 0) continue;
    const lake = s.lakeRoot[i]! >= 0;
    if (s.flowM2[lake ? p : i]! >= STREAM_FLOW_THRESHOLD_M2) found.add(p);
  }
  return [...found];
};

/** How many steps the node `(gx, gz)` lies outside the grid. */
const outside = ({ nx, nz }: CatchmentSummary, gx: number, gz: number): number =>
  Math.max(-gx, gx - nx + 1, -gz, gz - nz + 1, 0);

const riversBeyond = (terrain: NormalizedTerrain, s: CatchmentSummary, reach: number): River[] => {
  const S = s.stepBlocks;
  const jitter = Math.floor(S / 4);
  const raw = (gx: number, gz: number) =>
    sampleBaseTicks(s.originX + gx * S, s.originZ + gz * S, s.seed, terrain, []);
  const points: number[] = [];
  const append = (gx: number, gz: number, level: number) => {
    const off = (salt: number) =>
      outside(s, gx, gz) && jitter
        ? (hashCoords(s.seed, gx, gz, salt) % (jitter * 2 + 1)) - jitter
        : 0;
    points.push(s.originX + gx * S + off(1), s.originZ + gz * S + off(2), level);
  };
  const rivers: River[] = [];
  for (const mouth of mouths(s)) {
    let [gx, gz] = [mouth % s.nx, Math.floor(mouth / s.nx)];
    let level = s.levelTicks[mouth]!;
    points.length = 0;
    append(gx, gz, level);
    // Every step leads one node further out, so a river ends.
    while (outside(s, gx, gz) * S <= reach) {
      const out = outside(s, gx, gz) + 1;
      let best: readonly [number, number, number, number] | undefined;
      for (const [dx, dz] of AROUND) {
        if (outside(s, gx + dx, gz + dz) !== out) continue;
        const height = raw(gx + dx, gz + dz);
        const draw = hashCoords(s.seed, gx + dx, gz + dz, 3);
        if (!best || height < best[2] || (height === best[2] && draw < best[3])) {
          best = [gx + dx, gz + dz, height, draw];
        }
      }
      [gx, gz] = [best![0], best![1]];
      level = Math.max(terrain.seaLevelTicks, Math.min(level, best![2]));
      append(gx, gz, level);
      if (best![2] < terrain.seaLevelTicks) break;
    }
    rivers.push({ mouth, points: Float64Array.from(points), flow: s.flowM2[mouth]! });
  }
  return rivers;
};

// Each river crosses every outward ring once. Interpolate on that ring so
// the next bend cannot cut back across the mouth or the preceding reach.
function projectBank(
  sections: Map<number, BankSection>,
  { originX, originZ, stride, size }: StreamBuffer,
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  reach: number,
  ring: (x: number, z: number) => number,
) {
  const first = (u: number, v: number, origin: number) =>
    Math.max(0, Math.ceil((Math.min(u, v) - reach - origin) / stride));
  const last = (u: number, v: number, origin: number) =>
    Math.min(size - 1, Math.floor((Math.max(u, v) + reach - origin) / stride));
  const left = first(a[0], b[0], originX),
    right = last(a[0], b[0], originX);
  const bottom = last(a[1], b[1], originZ);
  const start = ring(a[0], a[1]);
  const span = ring(b[0], b[1]) - start;
  for (let z = first(a[1], b[1], originZ); z <= bottom; z++) {
    const wz = originZ + z * stride;
    for (let x = left; x <= right; x++) {
      const wx = originX + x * stride;
      const t = (ring(wx, wz) - start) / span;
      if (t < 0 || t > 1) continue;
      const u = a[0] + (b[0] - a[0]) * t;
      const v = a[1] + (b[1] - a[1]) * t;
      const distance = Math.hypot(wx - u, wz - v);
      const i = z * size + x;
      if (distance > reach || distance >= (sections.get(i)?.distance ?? Infinity)) continue;
      sections.set(i, { distance, x: u, z: v, level: a[2] + (b[2] - a[2]) * t });
    }
  }
}

/** Each segment advances one grid step outward. Its two ends can jitter across the window. */
const stampRivers = (
  rivers: readonly River[],
  s: CatchmentSummary,
  buffer: StreamBuffer,
  meters: number,
) => {
  const sections = new Map<number, BankSection>();
  const radius = bankRadius(meters);
  const reach = radius + (rimReach(radius * meters) + CREST_WIDTH) / meters;
  const { originX: x, originZ: z, size, stride } = buffer;
  const step = s.stepBlocks;
  const ring = (x: number, z: number) => outside(s, (x - s.originX) / step, (z - s.originZ) / step);
  const span = size * stride - 1;
  // Distances from the farthest edge of the square to each side of the node grid.
  const far = Math.max(
    s.originX - x,
    s.originZ - z,
    x + span - s.originX - (s.nx - 1) * step,
    z + span - s.originZ - (s.nz - 1) * step,
  );
  const jitter = Math.floor(step / 4);
  const margin = jitter + reach;
  const first = Math.max(0, Math.ceil((far - span - margin) / step) - 1);
  const last = Math.floor((far + margin) / step);
  for (const { points, flow, mouth } of rivers) {
    const end = Math.min(last, points.length / 3 - 2);
    let i = first;
    while (i <= end) {
      const at = i * 3;
      const ax = points[at]!;
      const az = points[at + 1]!;
      // Skip steps that cannot get here even moving directly towards the square.
      const gap = Math.max(x - ax, z - az, ax - x - span, az - z - span) - reach;
      const steps = Math.ceil((gap - 2 * jitter) / step);
      if (steps > 1) {
        i += steps - 1;
        continue;
      }
      const a = [ax, az, points[at + 2]!] as const;
      const b = [points[at + 3]!, points[at + 4]!, points[at + 5]!] as const;
      stampLine(buffer, a, b, flow, mouth);
      projectBank(sections, buffer, a, b, reach, ring);
      i += 1;
    }
  }
  return sections;
};

/** Within the grid as the tiles see it; beyond it only the sea, on the bilinear node contour. */
const contourOf = (
  terrain: NormalizedTerrain,
  summary: CatchmentSummary,
  stride: number,
): typeof evalSquareRim => {
  const { stepBlocks: S, originX, originZ, seed } = summary;
  // Neighbouring samples share grid nodes only while the stride fits a grid square.
  const sample = (x: number, z: number) =>
    sampleBaseTicks(originX + x * S, originZ + z * S, seed, terrain, []);
  const rows = new Map<number, Map<number, number>>();
  const node = (x: number, z: number) => {
    if (stride > S) return sample(x, z);
    let row = rows.get(z);
    if (!row) rows.set(z, (row = new Map()));
    let height = row.get(x);
    if (height === undefined) row.set(x, (height = sample(x, z)));
    return height;
  };
  return (s, wx, wz, out: SquareState) => {
    const [dx, dz] = [wx - s.originX, wz - s.originZ];
    if (dx >= 0 && dz >= 0 && dx < (s.nx - 1) * S && dz < (s.nz - 1) * S) {
      evalSquareRim(s, wx, wz, out);
      return;
    }
    const [gx, gz] = [floorDiv(dx, S), floorDiv(dz, S)];
    const [u, v] = [dx - gx * S, dz - gz * S];
    const sea = terrain.seaLevelTicks;
    const a = node(gx, gz);
    const b = node(gx + 1, gz);
    const c = node(gx, gz + 1);
    const d = node(gx + 1, gz + 1);
    Object.assign(out, {
      kind: WATER_NONE,
      level: 0,
      root: -1,
      rim: -0x3fffffff,
    });
    if (Math.min(a, b, c, d) >= sea) return;
    const num = a * (S - u) * (S - v) + b * u * (S - v) + c * (S - u) * v + d * u * v;
    if (num * 2 < (sea * 2 - 1) * S * S) Object.assign(out, { kind: WATER_OCEAN, level: sea });
    else out.rim = sea;
  };
};

/**
 * A sampler of the ground out to `reach` blocks from the grid. A sample is a square of
 * `tileBlocks` columns, `stride` blocks apart, whose corner is `(minX, minZ)`, a multiple of its
 * width; each column is read at the middle of the blocks it stands for. The columns drawn from a
 * sample stand `column` blocks apart, and its ground holds no noise finer than two of them.
 */
export const exteriorSampler = (terrain: NormalizedTerrain, s: CatchmentSummary, reach: number) => {
  const rivers = riversBeyond(terrain, s, reach);
  const side = terrain.tileBlocks;
  const paddedAtScale = (
    minX: number,
    minZ: number,
    stride: number,
    shoreBlocks: number,
    column: number,
    footprint: 'full' | 'rim',
  ) => {
    const span = side * stride;
    const tile = { tx: minX / span, tz: minZ / span };
    const [x0, z0] = [minX + (stride >> 1), minZ + (stride >> 1)];
    const band = Math.floor(shoreBlocks / stride);
    const margin = Math.max(1, band);
    const square = { tile, stride, minX: x0, minZ: z0, side, margin, column, footprint };
    // Include the padded samples and the grid nodes on both sides of each contour.
    const edge = margin * stride + s.stepBlocks;
    const landforms = terrain.landforms.filter(({ x, z, radiusBlocks }) => {
      const reach = radiusBlocks + edge;
      return x >= x0 - reach && x < x0 + span + reach && z >= z0 - reach && z < z0 + span + reach;
    });
    const local = { ...terrain, landforms };
    const padded = evalPadded(s, local, [], square, contourOf(local, s, stride), (buffer) =>
      stampRivers(rivers, s, buffer, terrain.blockMeters),
    );
    return { band, padded };
  };
  const ground = (
    minX: number,
    minZ: number,
    stride: number,
    shoreBlocks: number,
    column: number,
  ) => {
    const { band, padded } = paddedAtScale(minX, minZ, stride, shoreBlocks, column, 'full');
    const { tile, minX: x0, minZ: z0, margin } = padded.samples;
    const waterDistance = waterDistances(
      side,
      band,
      (x, z) => padded.waterKinds[(z + margin) * padded.size + x + margin] !== WATER_NONE,
    );
    const gaps = new Map<number, { low: number; high: number }>();
    if (stride === 1 && padded.gaps) {
      const { size, heights, gaps: candidates } = padded;
      for (const [i, gap] of candidates) {
        const x = (i % size) - margin,
          z = Math.floor(i / size) - margin;
        if (x < 0 || x >= side || z < 0 || z >= side) continue;
        const adjacent = [i - 1, i + 1, i - size, i + size].map((j) => ({
          top: heights[j]!,
          backing: candidates.has(j) ? -Infinity : heights[j]!,
        }));
        if (openGap(gap, adjacent)) gaps.set(z * side + x, gap);
      }
    }
    return {
      gaps,
      tile,
      tileBlocks: side,
      minX: x0,
      minZ: z0,
      stride,
      ...groundCells(padded, waterDistance),
    };
  };
  const rim = (minX: number, minZ: number, step: number) => {
    const { heights, streamAxis } = paddedAtScale(minX, minZ, step, 0, step, 'rim').padded;
    return { heights, streamAxis };
  };
  return { ground, rim };
};
