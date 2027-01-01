/**
 * Ownership: the terrain and water beyond the terrain domain, for the ring of a regional world
 * (#3721).
 * Guarantees: the same signed-coordinate ground as inside; beyond the node grid the grid goes on,
 * so the sea contour of a border line is the same from both sides, and ground below sea level is
 * ocean. A stream that ends on the grid edge runs on downhill node by node, its level never
 * rising, until the sea or the reach; the seed chooses among equally low nodes, so that flat ground
 * gives no straight channel. Samples every `stride` blocks.
 */
import { projectSegment } from '../../../math/terrainAxis';
import { evalSquareRim } from './contour';
import { binSpan, CHANNEL_SIZE, channelAt, curveChannels, type Reach } from './channel';
import { CREST_WIDTH, openGap, rimReach } from './fields';
import { sampleBaseTicks } from './catchment';
import { hashCoords } from './coords';
import {
  bankRadius,
  type BankSection,
  evalPadded,
  type StreamBuffer,
  stampChannel,
} from './sampling';
import { groundCells } from './region';
import { waterDistances } from './shore';
import {
  WATER_NONE,
  WATER_OCEAN,
  type TerrainWork,
  type CatchmentSummary,
  type Station,
  type NormalizedTerrain,
} from './types';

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
  for (const bin of s.channels.values())
    for (const channel of bin) {
      const p = channel.mouth;
      if (channel.axis || p < 0 || s.isSea[p] || s.parent[p]! >= 0) continue;
      const end = channel.stations.at(-1)!;
      if (
        end[0] === s.originX + (p % s.nx) * s.stepBlocks &&
        end[1] === s.originZ + Math.floor(p / s.nx) * s.stepBlocks
      )
        found.add(p);
    }
  return [...found];
};

/** How many steps the node `(gx, gz)` lies outside the grid. */
const outside = ({ nx, nz }: CatchmentSummary, gx: number, gz: number): number =>
  Math.max(-gx, gx - nx + 1, -gz, gz - nz + 1, 0);

function* river(
  terrain: NormalizedTerrain,
  s: CatchmentSummary,
  reach: number,
  mouth: number,
  work?: TerrainWork,
): Generator<Reach> {
  const S = s.stepBlocks;

  const raw = (gx: number, gz: number) =>
    sampleBaseTicks(s.originX + gx * S, s.originZ + gz * S, s.seed, terrain, [], 1, work);
  const point = (gx: number, gz: number, level: number, sea = false) => ({
    x: s.originX + gx * S,
    z: s.originZ + gz * S,
    level,
    sea,
  });
  let [gx, gz] = [mouth % s.nx, Math.floor(mouth / s.nx)];
  let level = s.levelTicks[mouth]!;
  let a = point(gx, gz, level);
  // Every step leads one node further out, so a river ends.
  while (outside(s, gx, gz) * S <= reach) {
    const out = outside(s, gx, gz) + 1;
    let best: readonly [number, number, number, number] | undefined;
    for (const [dx, dz] of AROUND) {
      if (outside(s, gx + dx, gz + dz) !== out) continue;
      work?.charge(1);
      const height = raw(gx + dx, gz + dz);
      const draw = hashCoords(s.seed, gx + dx, gz + dz, 3);
      if (!best || height < best[2] || (height === best[2] && draw < best[3])) {
        best = [gx + dx, gz + dz, height, draw];
      }
    }
    [gx, gz] = [best![0], best![1]];
    level = Math.max(terrain.seaLevelTicks, Math.min(level, best![2]));
    const b = point(gx, gz, level, best![2] < terrain.seaLevelTicks);
    yield { a, b, mouth, flow: s.flowM2[mouth]! };
    a = b;
    if (best![2] < terrain.seaLevelTicks) break;
  }
}

export const riversBeyond = (
  terrain: NormalizedTerrain,
  s: CatchmentSummary,
  reach: number,
  work?: TerrainWork,
) => {
  // Every river advances one ring per step. A knot needs the incident
  // reaches (one ring) and their neighbouring clearance bins (two spans).
  // Keep that much on either side and emit the middle band in ring order.
  const rivers = mouths(s).map((mouth) => river(terrain, s, reach, mouth, work));
  const depth = 1 + Math.ceil((2 * binSpan(s)) / s.stepBlocks);
  const rings: Float64Array[] = [];
  function band() {
    const rows: Reach[] = [];
    const ends: number[] = [];
    for (let i = 0; i < depth; i++) {
      const start = rows.length;
      for (const stream of rivers) {
        const step = stream.next();
        if (!step.done) rows.push(step.value);
      }
      if (start === rows.length) break;
      ends.push(rows.length * CHANNEL_SIZE);
    }
    return { rows, ends };
  }
  let before: Reach[] = [],
    current = band(),
    channelReach = 0;
  while (current.rows.length) {
    const after = band();
    work?.charge(0, 0, current.ends.length * 128);
    const bandCurves = curveChannels(
      s,
      before.concat(current.rows, after.rows),
      terrain,
      work,
      before.length,
      before.length + current.rows.length,
    );
    channelReach = Math.max(bandCurves.channelReach, channelReach);
    let start = 0;
    for (const end of current.ends) {
      rings.push(bandCurves.curves.subarray(start, end));
      start = end;
    }
    before = current.rows;
    current = after;
  }
  return { rings, channelReach };
};

// The rock follows the nearest part of the wetted route. Projecting along
// an outward grid ring overestimates bank distance on oblique bends.
function projectBank(
  sections: Map<number, BankSection>,
  buffer: StreamBuffer,
  a: Station,
  b: Station,
  reach: number,

  ring: (x: number, z: number) => number,
) {
  const { originX, originZ, stride, size } = buffer;
  const first = (u: number, v: number, origin: number) =>
    Math.max(0, Math.ceil((Math.min(u, v) - reach - origin) / stride));
  const last = (u: number, v: number, origin: number) =>
    Math.min(size - 1, Math.floor((Math.max(u, v) + reach - origin) / stride));
  const left = first(a[0], b[0], originX),
    right = last(a[0], b[0], originX);
  const bottom = last(a[1], b[1], originZ);
  const from = { x: a[0], z: a[1] },
    to = { x: b[0], z: b[1] };
  for (let z = first(a[1], b[1], originZ); z <= bottom; z++) {
    const wz = originZ + z * stride;
    for (let x = left; x <= right; x++) {
      const wx = originX + x * stride;
      if (ring(wx, wz) <= 0) continue;
      const { t, distance } = projectSegment(from, to, wx, wz);
      const u = a[0] + (b[0] - a[0]) * t;
      const v = a[1] + (b[1] - a[1]) * t;
      const i = z * size + x;
      if (distance > reach || distance >= (sections.get(i)?.distance ?? Infinity)) continue;
      sections.set(i, {
        radius: bankRadius(buffer.summary, (a[3] + (b[3] - a[3]) * t) / 2),
        distance,
        x: u,
        z: v,
        level: a[2] + (b[2] - a[2]) * t,
      });
    }
  }
}

/** Each segment advances one grid step outward. The envelope includes the curve and both banks. */
const stampRivers = (
  rivers: ReturnType<typeof riversBeyond>,
  s: CatchmentSummary,
  buffer: StreamBuffer,
  meters: number,
) => {
  const sections = new Map<number, BankSection>();
  const radius = bankRadius(s, rivers.channelReach);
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
  const first = Math.max(0, Math.ceil((far - span - reach) / step) - 1);
  const last = Math.min(rivers.rings.length - 1, Math.floor((far + reach) / step));
  for (let i = first; i <= last; i++) {
    const ringData = rivers.rings[i]!;
    for (let offset = 0; offset < ringData.length; offset += CHANNEL_SIZE) {
      const ax = ringData[offset]!,
        az = ringData[offset + 1]!;
      if (Math.max(x - ax, z - az, ax - x - span, az - z - span) > reach + 2 * step) continue;
      stampChannel(buffer, channelAt(s, ringData, offset), (a, b) =>
        projectBank(sections, buffer, a, b, reach, ring),
      );
    }
  }
  return sections;
};

// The grid decides ocean connectivity. Beyond it all submerged ground meets the sea.
const contourOf =
  (terrain: NormalizedTerrain): typeof evalSquareRim =>
  (s, wx, wz, out, ground) => {
    const [dx, dz] = [wx - s.originX, wz - s.originZ];
    if (dx >= 0 && dz >= 0 && dx < (s.nx - 1) * s.stepBlocks && dz < (s.nz - 1) * s.stepBlocks)
      return evalSquareRim(s, wx, wz, out, ground);
    const sea = terrain.seaLevelTicks;
    out.kind = ground(wx, wz) < sea ? WATER_OCEAN : WATER_NONE;
    out.level = sea;
    out.root = -1;
    out.rim = sea;
  };

/**
 * A sampler of the ground out to `reach` blocks from the grid. A sample is a square of
 * `tileBlocks` columns, `stride` blocks apart, whose corner is `(minX, minZ)`, a multiple of its
 * width; each column is read at the middle of the blocks it stands for. The columns drawn from a
 * sample stand `column` blocks apart, and its ground holds no noise finer than two of them.
 */
export const exteriorSampler = (
  terrain: NormalizedTerrain,
  s: CatchmentSummary,
  rivers: ReturnType<typeof riversBeyond>,
) => {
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
    const square = {
      tile,
      stride,
      minX: x0,
      minZ: z0,
      side,
      margin,
      column,
      footprint,
    };
    // Include the padded samples and the grid nodes on both sides of each contour.
    const edge = margin * stride + s.stepBlocks;
    const landforms = terrain.landforms.filter(({ x, z, radiusBlocks }) => {
      const reach = radiusBlocks + edge;
      return x >= x0 - reach && x < x0 + span + reach && z >= z0 - reach && z < z0 + span + reach;
    });
    const local = { ...terrain, landforms };
    const padded = evalPadded(s, local, [], square, contourOf(local), (buffer) =>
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
