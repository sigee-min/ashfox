import { capsuleRow, ringRow } from '../../../math/terrainMask';
import { blockSalt } from '../../../math/blockHash';
import type { WorldBlockIntent } from '../../../project/world/intent';
import { rimReach } from '../regions/fields';
import {
  floorDiv,
  normalizeTerrain,
  type CatchmentSummary,
  type RegionTerrainSpec,
} from '../regions';
import type { TerrainSource } from '../regions/types';
import { tileSampler } from '../regions/sampling';
import { floodCuts, type CutColumn } from '../regions/region';
import {
  rowId,
  rowTable,
  setWetRow,
  wetColumns,
  type RowTable,
  type WetColumns,
} from '../regions/wetColumns';
import {
  column,
  projectTerrain,
  type FieldWork,
  type Stamp,
  type Run,
  type TerrainRow,
} from './volume';

type Terrain = WorldBlockIntent<'terrain'>;
type Volume = NonNullable<Terrain['volumes']>[number];
type Edge = NonNullable<Volume['sweep']>['edges'][number];

// A volume needs its stamps. A band or an undercut needs a vertical sample.
type Bounds = Pick<Edge, 'minX' | 'maxX' | 'minZ' | 'maxZ'>;
type Bin = {
  stamps: Stamp[];
  fills: Volume[];
  bounds: (Bounds & { volume: boolean })[];
  under?: Uint32Array;
};
type FieldBins = { map: Map<string, Bin>; work: FieldWork };

function binOf(bins: FieldBins, key: string): Bin {
  let bin = bins.map.get(key);
  if (!bin) bins.map.set(key, (bin = { stamps: [], fills: [], bounds: [] }));
  return bin;
}

function binFootprint(bins: FieldBins, side: number, b: Bounds, add?: (bin: Bin) => void) {
  const width = floorDiv(b.maxX - 1, side) - floorDiv(b.minX, side) + 1;
  const depth = floorDiv(b.maxZ - 1, side) - floorDiv(b.minZ, side) + 1;
  bins.work.charge(width * depth, 0, width * depth * 128);
  for (let z = floorDiv(b.minZ, side); z <= floorDiv(b.maxZ - 1, side); z++)
    for (let x = floorDiv(b.minX, side); x <= floorDiv(b.maxX - 1, side); x++) {
      const bin = binOf(bins, `${x},${z}`);
      bin.bounds.push({ ...b, volume: !!add });
      add?.(bin);
    }
}

// Paint the closed interval [left,right] in words, one bit per column.
function mark(mask: Uint32Array, left: number, right: number, work: FieldWork) {
  const start = left >>> 5,
    end = right >>> 5;
  work.charge(end - start + 1);
  for (let word = start; word <= end; word++) {
    const from = Math.max(0, left - word * 32),
      to = Math.min(31, right - word * 32);
    mask[word]! |= (-1 << from) & (0xffffffff >>> (31 - to));
  }
}

// Clip each rectangle to this tile. Outside volume footprints there are
// no stamps to test, even when a band marks the rest of the tile.
function* footprint({ bounds, under }: Bin, x: number, z: number, side: number, work: FieldWork) {
  const size = Math.ceil((side * side) / 32);
  work.charge(bounds.length + 3 * size);
  const volumes = new Uint32Array(size),
    bands = new Uint32Array(size);
  for (const b of bounds) {
    const mask = b.volume ? volumes : bands;
    const left = Math.max(0, b.minX - x),
      right = Math.min(side, b.maxX - x);
    const back = Math.max(0, b.minZ - z),
      front = Math.min(side, b.maxZ - z);
    work.charge(front - back);
    for (let row = back; row < front; row++)
      mark(mask, row * side + left, row * side + right - 1, work);
  }
  for (let word = 0; word < size; word++) {
    const v = volumes[word]!,
      b = bands[word]!,
      u = under?.[word] ?? 0;
    for (let bits = v | b | u; bits; bits &= bits - 1) {
      const bit = bits & -bits;
      yield {
        i: 32 * word + 31 - Math.clz32(bit),
        volume: v & bit,
        band: b & bit,
        layered: (b | u) & bit,
      };
    }
  }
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
      binFootprint(bins, side, { minX, maxX, minZ, maxZ }, (bin) => bin.fills.push(v));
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
      binFootprint(bins, side, edge ?? bounds, ({ stamps }) => {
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
  bins.work.charge(floorDiv(last, side) - floorDiv(first, side) + 1);
  const size = Math.ceil((side * side) / 32);
  const tz = floorDiv(z, side);
  for (let tx = floorDiv(first, side); tx <= floorDiv(last, side); tx++) {
    const key = `${tx},${tz}`;
    if (!bins.map.get(key)?.under) bins.work.charge(0, 0, 128 + 4 * size);
    const bin = binOf(bins, key);
    bin.under ??= new Uint32Array(size);
    const row = (z - tz * side) * side - tx * side;
    const end = Math.min(last, tx * side + side - 1);
    mark(bin.under, row + Math.max(first, tx * side), row + end, bins.work);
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

// The index combines band footprints per cell. A canyon needs only its rim.
function binLayers(spec: RegionTerrainSpec, bins: FieldBins, side: number) {
  const sources = spec.sources ?? [];
  const canyons = sources.filter(
    (s) => s.weight && s.profile.section === 'canyon' && !s.altitude && !s.depth,
  );
  const index = spec.sourceIndex!;
  bins.work.charge(index.size);
  for (const line of index.values()) {
    bins.work.charge(line.size);
    for (const { band } of line.values()) if (band) binFootprint(bins, side, band);
  }
  for (const canyon of canyons) binUndercut(canyon, bins, side);
}

// Preserve the catchment in its original gap beneath a detached shelf.
// A lower opening must be reached later through a wet face, never seeded vertically.
function seedGap(
  column: ReturnType<ReturnType<typeof tileSampler>>,
  runs: TerrainRow,
  water: WetColumns,
  x: number,
  z: number,
) {
  const { kind, level, height, flow, root } = column;
  if (!kind) return;
  if (typeof runs === 'number') {
    if (runs >= height && runs < level)
      setWetRow(water, x, z, [{ low: runs, high: level, kind, level, flow, root }]);
    return;
  }
  const bed = runs.findIndex((r) => r.high >= height && r.high < level);
  if (bed < 0) return;
  const low = runs[bed]!.high,
    high = Math.min(level, runs[bed + 1]?.low ?? level);
  if (high > low) setWetRow(water, x, z, [{ low, high, kind, level, flow, root }]);
}

// Protection guards its tile whether or not a column there has a row.
function protection(bins: ReadonlyMap<string, Bin>) {
  const guards = [...bins].map(
    ([key, { stamps }]) => [key, stamps.filter((s) => s.volume.op === 'protect')] as const,
  );
  return new Map(guards.filter(([, stamps]) => stamps.length));
}

function needsFill(
  fills: Volume[],
  x: number,
  z: number,
  lift: number,
  ground: number | undefined,
  height: number,
) {
  return fills.some(
    ({ low, high, body }) =>
      x >= low[0] &&
      x < high[0] &&
      z >= low[2] &&
      z < high[2] &&
      (body === 'waterfall' ||
        ground !== height ||
        (ground >= low[1] + lift && ground < high[1] + lift)),
  );
}

interface FieldOutput {
  top: number;
  tiles: Map<string, Map<number, TerrainRow>>;
  work: FieldWork;
  floor: number;
  lift: number;
  water: WetColumns;
  /** Columns with the same runs hold one row. */
  spans: RowTable<readonly Run[]>;
  cuts: CutColumn[];
}

function store(
  { work, floor, lift, water, spans, cuts }: FieldOutput,
  rows: Map<number, TerrainRow>,
  fills: Volume[],
  i: number,
  x: number,
  z: number,
  cell: ReturnType<ReturnType<typeof tileSampler>>,
  result: TerrainRow,
) {
  const ground =
    typeof result === 'number' ? result : result[0]?.low === floor ? result[0].high : undefined;
  const single = typeof result === 'number' || result.length === 1;
  const fill = needsFill(fills, x, z, lift, ground, cell.height);
  if (single && ground === cell.height && !fill) return;
  const row = fill && typeof result === 'number' ? [{ low: floor, high: result }] : result;
  work.retain(row);
  rows.set(i, typeof row === 'number' ? row : spans.rows[rowId(spans, row) - 1]!);
  seedGap(cell, row, water, x, z);
  const { height, kind, level, flow, root } = cell;
  if (ground !== undefined && ground < height) cuts.push({ x, z, height, kind, level, flow, root });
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
  const tiles = new Map<string, Map<number, TerrainRow>>();
  const cuts: CutColumn[] = [];
  const water = wetColumns(side);
  const spans = rowTable<readonly Run[]>();
  const output = { work, floor, lift, water, spans, cuts, top, tiles };
  const protectedRock = protection(bins.map);
  binLayers(spec, bins, side);
  const domain = normalizeTerrain(spec);
  for (const [key, bin] of bins.map)
    evaluateTile(output, key, bin, side, intersections, summary, domain);
  const field = {
    floor,
    top: output.top,
    tiles,
    protectedRock,
    clipped: intersections > 0,
    water,
  };
  if (cuts.length) floodCuts(summary, spec, projectTerrain(field, side)!, cuts, water, work);
  return field;
}

function evaluateTile(
  output: FieldOutput,
  key: string,
  bin: Bin,
  side: number,
  intersections: number,
  summary: CatchmentSummary,
  domain: ReturnType<typeof normalizeTerrain>,
) {
  const { work, floor, tiles } = output;
  const { stamps, fills } = bin;
  const [tx, tz] = key.split(',').map(Number) as [number, number];
  const [minX, minZ] = [tx * side, tz * side];

  const cost = stamps.reduce((n, s) => n + 1 + s.edges.length, fills.length);
  const sample = tileSampler(summary, domain, { tx, tz }, work);
  const rows = new Map<number, TerrainRow>();
  for (const { i, volume, band, layered } of footprint(bin, minX, minZ, side, work)) {
    const x = minX + (i % side),
      z = minZ + Math.floor(i / side);
    const cell = sample(i, layered ? floor : undefined);
    if (!volume && !band && cell.layers === undefined && !intersections) continue;
    if (volume) work.charge(cost);
    const result = column(
      volume ? stamps : [],
      x,
      z,
      floor,
      cell.height,
      intersections,
      cell.layers,
      work,
    );
    output.top = Math.max(
      output.top,
      typeof result === 'number' ? result : (result.at(-1)?.high ?? -Infinity),
    );
    store(output, rows, volume ? fills : [], i, x, z, cell, result);
  }
  if (rows.size || intersections) tiles.set(key, rows);
}
