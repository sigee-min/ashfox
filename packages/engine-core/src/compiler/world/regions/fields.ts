import { clamp, clamp01 } from '@ashfox/internal-contracts';
import { nearestSection } from '../../../math/terrainMask';
import { fbm2d, valueNoise2d } from '../../../math/noise';
import type {
  NormalizedTerrain,
  SourceSpanMask,
  TerrainSelection,
  TerrainWork,
  TerrainSource,
} from './types';

const CLIMATE_PERIOD = 96;
const NOISE_SCALE = 1 / 128;
/**
 * Pure point-evaluated base ground elevation in integer half-block ticks. Where the columns drawn
 * stand `step` blocks apart, noise with a lattice finer than two steps is left out.
 */
const substrate = (x: number, z: number, seed: number, terrain: NormalizedTerrain, step = 1) => {
  let h = terrain.baseElevationTicks;
  let resistance = 0;
  if (terrain.reliefTicks > 0) {
    const scale = terrain.blockMeters * NOISE_SCALE;
    const shown = { maxFrequency: 1 / (2 * step * scale) };
    const relief = fbm2d(x * scale, z * scale, seed, 3, undefined, undefined, shown);
    h += Math.round(relief * terrain.reliefTicks);
  }
  for (const lf of terrain.landforms) {
    const dx = x - lf.x,
      dz = z - lf.z;
    if (Math.abs(dx) >= lf.radiusBlocks || Math.abs(dz) >= lf.radiusBlocks) continue;
    const dist = Math.hypot(dx, dz);
    if (dist >= lf.radiusBlocks) continue;
    const t = 1 - dist / lf.radiusBlocks;
    const weight = t * t * (3 - 2 * t);
    resistance = Math.max(resistance, weight);
    h += Math.sign(lf.deltaTicks) * Math.round(Math.abs(lf.deltaTicks) * weight);
  }
  return { bedrock: h, resistance };
};

export const presetTicks = (
  x: number,
  z: number,
  seed: number,
  terrain: NormalizedTerrain,
  step = 1,
) => substrate(x, z, seed, terrain, step).bedrock;

interface Geology {
  readonly bedrock: number;
  readonly incision?: number;
  readonly sediment: number;
  readonly hardness: number;
  readonly exposed: boolean;
  readonly gap?: { readonly low: number; readonly high: number };
}

export const surface = (cell: Geology) => cell.bedrock + cell.sediment;

// The axis is sampled once at resolution. Keep the earlier segment on ties.
function sectionAt({ profile, x, z }: TerrainSource, wx: number, wz: number) {
  const { distance, index, t } = nearestSection(profile, wx - x, wz - z);
  const { axis } = profile;
  const a = axis[index]!,
    b = axis[index + 1]!;
  const mix = (key: keyof typeof a) => a[key] + (b[key] - a[key]) * t;
  return {
    distance,
    inland:
      ((b.x - a.x) * (wz - z - a.z) - (b.z - a.z) * (wx - x - a.x)) /
      Math.hypot(b.x - a.x, b.z - a.z),
    along: mix('along'),
    radius: mix('radius'),
    relief: mix('relief'),
    falloff: mix('falloff'),
    x: x + mix('x'),
    z: z + mix('z'),
  };
}

// Maximum lateral displacement in metres, shared with sparse span binning.
export const MAX_RIM_SHIFT = 8;
export const rimReach = (radiusMeters: number) => Math.min(MAX_RIM_SHIFT, radiusMeters * 0.45);
export const CREST_WIDTH = 12;

// Sample on the unbroken rim. A ray across a buttress then keeps the same
// fracture and cap, even where the valley bends or crosses a tile edge.
export function canyon(
  m: number,
  cut: Omit<ReturnType<typeof sectionAt>, 'falloff' | 'inland' | 'along'>,
  x: number,
  z: number,
  seed: number,
  base: number,
  { resistance, coverTicks }: Pick<TerrainSource['profile'], 'resistance' | 'coverTicks'>,
): Geology {
  const depth = -cut.relief;
  const offset = (cut.radius - cut.distance) * m;
  const reach = rimReach(cut.radius * m);
  const floor = base - depth;
  if (offset < -reach - CREST_WIDTH || offset > reach + CREST_WIDTH) {
    const top = offset > 0 ? floor : base;
    return { bedrock: top, sediment: 0, hardness: resistance, exposed: false };
  }
  const ratio = cut.radius / (cut.distance || 1);
  const u = (cut.x + (x - cut.x) * ratio) * m;
  const v = (cut.z + (z - cut.z) * ratio) * m;
  const a = u + 6 * fbm2d(u / 31, v / 31, seed ^ 0x49f, 2, 31 / 13);
  const b = v + 6 * fbm2d(u / 31, v / 31, seed ^ 0x4d3, 2, 31 / 13);
  const field = (p: number, salt: number) =>
    valueNoise2d(a / p, b / p, seed ^ salt, { signed: true });
  const spur = field(17, 0x791);
  const fracture = Math.abs(field(6, 0xf31));
  const notch = Math.max(0, 1 - 5 * Math.abs(field(3, 0x13d)));
  const inset = offset + reach * clamp(spur + 0.9 * fracture - 0.55 + notch * 0.48, -1, 1);
  // Leave the centre of even a narrow channel free of shelves and debris.
  const width = Math.min(1, (cut.distance * m + inset) / 18);
  const ticksPerMeter = 2 / m;
  // Sample crest relief in place. Extending a projected rim fracture inland
  // would repeat the same notch all the way across the plateau.
  const rock = (p: number, salt: number) =>
    valueNoise2d((x * m) / p, (z * m) / p, seed ^ salt, { signed: true });
  const loss = 0.36 + 0.85 * rock(37, 0x511) + 0.39 * rock(11, 0xaff) + 0.18 * rock(4, 0x17a);
  const relief =
    depth -
    Math.round(
      Math.min(depth * 0.66, 23 * ticksPerMeter) *
        clamp01(loss) *
        clamp01(1 + (offset + reach) / CREST_WIDTH),
    );
  // Recess the crest within the authored cut. Each patch can lose either
  // shelf entirely. Neither shelf changes the elevation of a rock bed.
  const cap = Math.round((9 + 3 * field(9, 0xac1)) * ticksPerMeter);
  const upper = Math.max(0, relief - cap);
  const shelf = width * clamp(1 + 4 * field(13, 0xe31), 0, 3);
  const apron = width * clamp(0.5 + 3 * field(8, 0x38b), 0, 2);
  const talus = Math.max(
    0,
    width * (2 + 3.5 * field(9, 0x78a)) - Math.max(0, inset - shelf - apron) * 0.85,
  );
  const exposed = inset >= -2 && inset <= shelf + apron + Math.max(1, talus);
  if (inset > 0) {
    const ledge =
      inset <= shelf
        ? upper
        : inset <= shelf + apron
          ? Math.round(upper * (0.46 + 0.22 * field(7, 0xd1c)))
          : 0;
    const sediment = ledge ? 0 : Math.min(Math.floor(depth / 4), Math.round(talus * ticksPerMeter));
    return {
      bedrock: floor + ledge,
      sediment,
      hardness: ledge ? resistance : 0,
      exposed,
    };
  }
  const hardness = fracture < 0.2 && upper >= coverTicks ? 0 : resistance;
  const sediment = coverTicks * (1 - hardness);
  const crest = floor + relief;
  const gap =
    inset > -m && fracture > 0.45 && upper >= 5 * ticksPerMeter
      ? {
          low: crest - cap - Math.round((2 + 2 * fracture) * ticksPerMeter),
          high: crest - cap,
        }
      : undefined;
  return { bedrock: crest - sediment, sediment, hardness, exposed, gap };
}

function strengthAt(
  section: TerrainSource['profile']['section'],
  cut: ReturnType<typeof sectionAt>,
) {
  const t = clamp01(1 - cut.distance / cut.radius);
  if (section === 'scarp') return clamp01(0.5 + cut.inland / cut.radius);
  if (section === 'spine') return t * t;
  return t ** cut.falloff;
}

// Two tributaries converge on a trunk as the distance below the crest grows.
// Warp the divide in world space so neighbouring ribs vary in span and length.
function incisionAt(
  s: TerrainSource,
  cut: ReturnType<typeof sectionAt>,
  strength: number,
  x: number,
  z: number,
  seed: number,
) {
  const { spacing, incision, section } = s.profile;
  const down = section === 'scarp' ? 1 - strength : clamp01(cut.distance / cut.radius);
  const u = x / spacing,
    v = z / spacing;
  const warp = fbm2d(u, v, seed ^ 0x349, 3);
  const along = cut.along / spacing + 0.58 * warp;
  const divide = Math.abs(along - Math.round(along));
  const join = clamp01(1 - 1.65 * down + 0.4 * warp);
  const trunk = clamp01(1 - divide / (0.21 + 0.22 * down));
  const fork = clamp01(1 - Math.abs(divide - 0.36 * join) / 0.16);
  const seam = valueNoise2d(u * 3, v * 3, seed ^ 0x199, { signed: true });
  // Smaller clefts divide the shoulders. Their floor runs into the same trunk.
  const rib = Math.abs(3 * along + seam * 0.5);
  const cleft = 0.32 * clamp01(1 - 3 * Math.abs(rib - Math.round(rib)));
  const groove = Math.max(trunk, 0.72 * fork, cleft) * (0.8 + 0.2 * seam);
  const cutTicks = Math.min(incision * clamp01(5 * down), Math.abs(cut.relief) * strength * 0.87);
  return Math.sign(cut.relief) * cutTicks * groove;
}

function geology(s: TerrainSource, x: number, z: number, seed: number): Geology {
  const { bedrock: base, resistance: radial } = substrate(x, z, seed, s.preset);
  const { coverTicks, resistance, section } = s.profile;
  const cut = s.profile.axis.length ? sectionAt(s, x, z) : undefined;
  if (section === 'canyon' && cut)
    return canyon(s.preset.blockMeters, cut, x, z, seed, base, s.profile);
  const strength = cut ? strengthAt(section, cut) : 0;
  const loss =
    cut && (section === 'spine' || section === 'scarp')
      ? incisionAt(s, cut, strength, x, z, seed)
      : 0;
  const hardness = resistance * Math.max(radial, strength);
  const sediment = coverTicks * (1 - hardness);
  return {
    bedrock: base + (cut?.relief ?? 0) * strength - loss - sediment,
    incision: loss,
    sediment,
    hardness,
    exposed: false,
  };
}

const neighbours = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

// An undercut must open to air and have solid backing behind the cap.
export function openGap(
  gap: NonNullable<Geology['gap']>,
  adjacent: readonly { top: number; backing: number }[],
) {
  return (
    adjacent.some((other) => other.top <= gap.low) &&
    adjacent.some((other) => other.backing > gap.high)
  );
}

// One simultaneous step. Each edge reserves at most one quarter of its
// donor's cover and one eighth of the excess drop. Even four incoming
// transfers cannot overshoot the highest donor. The halo is one cell.
function weather(s: TerrainSource, x: number, z: number, seed: number, work?: TerrainWork) {
  const cell = geology(s, x, z, seed);
  if (!s.profile.erosion && !cell.gap) return cell;
  const adjacent = [];
  let net = 0;
  for (const [dx, dz] of neighbours) {
    const u = x + dx,
      v = z + dz;
    work?.charge(1);
    if (!influence(s, u, v, seed)) continue;
    const other = geology(s, u, v, seed);
    if (cell.gap)
      adjacent.push({
        top: surface(other),
        backing: other.gap ? -Infinity : other.bedrock,
      });
    const drop = surface(cell) - surface(other);
    const excess = Math.abs(drop) - s.profile.reposeTicks;
    if (excess <= 0) continue;
    const donor = drop > 0 ? cell : other;
    const amount =
      s.profile.erosion * Math.min(donor.sediment / 4, (excess * (1 - donor.hardness)) / 8);
    // A fractured wall sheds whole ticks, debited and credited on the same edge.
    net -= Math.sign(drop) * (s.profile.section === 'canyon' ? Math.floor(amount) : amount);
  }
  return {
    ...cell,
    gap: cell.gap && openGap(cell.gap, adjacent) ? cell.gap : undefined,
    sediment: cell.sediment + net,
  };
}

function influence(s: TerrainSource, x: number, z: number, seed: number) {
  if (!s.weight || x < s.minX || x >= s.maxX || z < s.minZ || z >= s.maxZ) return 0;
  const distance = nearestSection(s.ring, x + 0.5 - s.x, z + 0.5 - s.z).distance;
  if (distance <= 0) return 0;
  let margin = Infinity;
  if (s.climate) {
    const value = 50 + 50 * fbm2d(x / CLIMATE_PERIOD, z / CLIMATE_PERIOD, seed ^ 0x34d2, 3);
    const [low, high] = s.climate;
    if (value < low || value >= high) return 0;
    // Convert climate units to blocks at the field's base wavelength.
    margin =
      (Math.min(low ? value - low : Infinity, high < 100 ? high - value : Infinity) *
        CLIMATE_PERIOD) /
      100;
  }
  const width = s.transition;
  if (!width || Math.min(distance, margin) >= width) return 1;
  // Warp the interior only. Both endpoints stay fixed, including at tile corners.
  const warp = fbm2d(x / width, z / width, seed ^ 0x7ab1, 3);
  const fade = (distance: number) => {
    const u = Math.min(1, distance / width);
    const t = u + warp * u * (1 - u);
    return t * t * (3 - 2 * t);
  };
  return fade(distance) * fade(margin);
}

// Two words cover the 63 patches in canonical order. Only source edges split
// an axis, so even a continent-sized rectangle needs just two events per axis.
function spans(
  rows: readonly TerrainSource[],
  low: 'minX' | 'minZ',
  high: 'maxX' | 'maxZ',
  work: TerrainWork,
) {
  const edges = rows.flatMap((s, i) =>
    s.weight
      ? [
          { at: s[low], i },
          { at: s[high], i },
        ]
      : [],
  );
  work.charge(rows.length + edges.length, 0, edges.length * 48);
  edges.sort((a, b) => {
    work.charge(1);
    return a.at - b.at;
  });
  const spans: SourceSpanMask[] = [];
  let a = 0,
    b = 0;
  for (const { at, i } of edges) {
    if (i < 32) a ^= 1 << i;
    else b ^= 1 << (i - 32);
    if (spans.at(-1)?.at === at) spans.pop();
    spans.push({ at, a, b });
  }
  return spans;
}

function along(axis: readonly SourceSpanMask[], start: number, end: number, work?: TerrainWork) {
  let lo = 0,
    hi = axis.length,
    steps = 0;
  while (lo < hi) {
    steps++;
    const mid = (lo + hi) >>> 1;
    if (axis[mid]!.at <= start) lo = mid + 1;
    else hi = mid;
  }
  let a = 0,
    b = 0;
  for (let i = Math.max(0, lo - 1); i < axis.length && axis[i]!.at <= end; i++) {
    steps++;
    a |= axis[i]!.a;
    b |= axis[i]!.b;
  }
  work?.charge(steps);
  return { a, b };
}

function intersect(
  rows: readonly TerrainSource[],
  x: Pick<SourceSpanMask, 'a' | 'b'>,
  z: Pick<SourceSpanMask, 'a' | 'b'>,
) {
  const found: TerrainSource[] = [];
  for (let offset = 0; offset < 64; offset += 32) {
    let bits = offset ? x.b & z.b : x.a & z.a;
    while (bits) {
      found.push(rows[offset + 31 - Math.clz32(bits & -bits)]!);
      bits &= bits - 1;
    }
  }
  return found;
}

export function candidates(
  { sources, sourceIndex }: TerrainSelection,
  x: number,
  z: number,
  work?: TerrainWork,
  maxX = x,
  maxZ = z,
) {
  if (!sources?.length) return [];
  const index = sourceIndex!;
  return intersect(sources, along(index.x, x, maxX, work), along(index.z, z, maxZ, work));
}

export const MAX_CONTRIBUTORS = 16;

// Preflight in coordinate order, independent of drainage and worker schedules.
// The domain always contributes, even where a patch is vertically clipped.
export function indexSources(
  rows: readonly TerrainSource[],
  seed: number,
  work: TerrainWork,
  conflict: (x: number, z: number, hits: TerrainSource[]) => never,
) {
  const x = spans(rows, 'minX', 'maxX', work),
    z = spans(rows, 'minZ', 'maxZ', work);
  const index = { x, z };
  if (rows.length < MAX_CONTRIBUTORS) return index;
  for (let j = 0; j + 1 < z.length; j++)
    for (let i = 0; i + 1 < x.length; i++) {
      const possible = intersect(rows, x[i]!, z[j]!);
      work.charge(1 + possible.length);
      if (possible.length < MAX_CONTRIBUTORS) continue;
      for (let v = z[j]!.at; v < z[j + 1]!.at; v++)
        for (let u = x[i]!.at; u < x[i + 1]!.at; u++) {
          work.charge(possible.length);
          const hits = possible.filter((s) => influence(s, u, v, seed) > 0);
          if (hits.length >= MAX_CONTRIBUTORS) conflict(u, v, hits);
        }
    }
  return index;
}

export function dryAt(
  terrain: NormalizedTerrain,
  x: number,
  z: number,
  seed: number,
  work?: TerrainWork,
) {
  for (const s of candidates(terrain, x, z, work)) {
    work?.charge(1);
    if (s.dry && influence(s, x, z, seed) > 0) return true;
  }
  return false;
}

export function contributors(
  sources: readonly TerrainSource[],
  x: number,
  z: number,
  seed: number,
  work?: TerrainWork,
) {
  work?.charge(sources.length);
  const samples = [];
  for (const source of sources) {
    const fade = influence(source, x, z, seed);
    if (!fade) continue;
    const cell = weather(source, x, z, seed, work);
    const { terrace, phase } = source;
    const raw = surface(cell);
    const level = (h: number) =>
      terrace ? phase + Math.floor((h - phase) / terrace) * terrace : h;
    const height = level(raw);
    const incision = cell.incision ? level(raw + cell.incision) - height : 0;
    // Depth grows down. At cell centres [near, far) in depth becomes
    // (height - far, height - near] in altitude. Keep density continuous.
    const low = Math.max(
      source.altitude?.[0] ?? -Infinity,
      source.depth ? Math.floor(height - source.depth[1] + 0.5) : -Infinity,
    );
    const high = Math.min(
      source.altitude?.[1] ?? Infinity,
      source.depth ? Math.floor(height - source.depth[0] + 0.5) : Infinity,
    );
    if (low < high)
      samples.push({
        source,
        fade,
        height,
        incision,
        low,
        high,
        exposed: cell.exposed,
        gap: cell.gap,
      });
  }
  return samples;
}

type Sample = ReturnType<typeof contributors>[number];

// The domain contributes one unit everywhere. Unbounded surface contributors
// determine drainage. Vertical bands enter only at a specified cell centre.
export function weightsAt(samples: readonly Sample[], y?: number) {
  const active = samples.filter((s) =>
    y === undefined ? !s.source.altitude && !s.source.depth : y >= s.low && y < s.high,
  );
  // Each fade covers [0, fade] of the sample. Normalize full priority weights
  // within each overlap before applying its coverage. A source entering at zero
  // must not take weight from an existing neighbour along its entire boundary.
  const shares = active.map((s) => ({ ...s, weight: 0 }));
  let start = 0;
  for (const end of active.map((s) => s.fade).sort((a, b) => a - b)) {
    if (end === start) continue;
    let total = 1;
    for (const s of active) if (s.fade >= end) total += s.source.weight;
    for (const s of shares)
      if (s.fade >= end) s.weight += (s.source.weight / total) * (end - start);
    start = end;
  }
  return {
    domain: shares.reduce((rest, s) => rest - s.weight, 1),
    active: shares,
  };
}

// Density is height minus sample elevation. Subtract the domain before mixing
// so identical sources preserve the exact base even on a rounding boundary.
export function blendHeight(base: number, samples: readonly Sample[], sea: number, y?: number) {
  const { active } = weightsAt(samples, y);
  let loss = 0;
  const height = active.reduce((h, s) => {
    loss += s.incision * s.weight;
    const gap = s.gap;
    const height = gap && y !== undefined && y >= gap.low && y < gap.high ? gap.low : s.height;
    return h + (height - base) * s.weight;
  }, base);
  // The uncut mixed surface owns the shoreline, including fractional fades.
  const above = height + loss - sea;
  return height + loss * (1 - clamp01(above / Math.max(1, Math.abs(loss) * 2)));
}
