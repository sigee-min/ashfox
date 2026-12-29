import { readCell } from '../../structure/bricks';
import { OUTWARD } from '../../../project/world/intent/packRead';
import type { TerrainVolume as Volume } from '../../../project/world/intent/schema';
import type { SourceSpan } from '../../../project/source/contract';
import { CARDINAL_DIRS, type WalkCell } from '../access';
import { floorDiv } from '../regions';
import { solidTicks, turnedCell, worldCell } from './shape';
import { regionalTile } from './tiles';
import { incident, nearest, type Run } from './volume';
import {
  RegionalFailure,
  type RegionalPlan,
  type RegionalInput,
  type RegionalTile,
  type StructureShapeGrid,
  type PlacedStructure,
} from './types';

interface Aperture extends WalkCell {
  dx: number;
  dz: number;
  width: number;
  height: number;
  socket?: boolean;
}
type Join = Aperture & { side: string };
type Grids = ReadonlyMap<string, StructureShapeGrid>;
function fail(v: Volume, reason: string): never {
  throw new RegionalFailure({
    code: 'world.invalid-route',
    message: `Route "${v.name}" (${v.start} to ${v.end}) ${reason}.`,
    span: v.span,
  });
}

function mouth(v: Volume, lift: number): Aperture {
  const { dx, dz } = OUTWARD[v.outward!]!;
  const [x, y, z] = v.low,
    [right, top, back] = v.high;
  const edge = (lo: number, hi: number, n: number) =>
    n === 0 ? Math.floor((lo + hi) / 2) : n > 0 ? hi - 1 : lo;
  return {
    x: edge(x, right, dx),
    z: edge(z, back, dz),
    y: y + lift,
    dx,
    dz,
    width: dx ? back - z : right - x,
    height: top - y,
  };
}

export function socket(
  p: PlacedStructure,
  grid: StructureShapeGrid,
  place: RegionalInput['intent']['places'][number],
  name: string,
) {
  const anchors = grid.sockets.filter((s) => s.capability?.kind === 'entry' && s.id === name);
  const anchor = anchors.length === 1 ? anchors[0] : undefined;
  if (!anchor) return;
  const [x, y, z] = anchor.position;
  const normal = OUTWARD[anchor.normal]!;
  if (!normal) return;
  const port = place.use
    .find((ref) => ref.id === p.packId)
    ?.ports?.find((d) => {
      const [u, t, w] = d.cell;
      const lane = (z - w) * normal.dx - (x - u) * normal.dz;
      return (
        d.exterior &&
        d.outward.dx === normal.dx &&
        d.outward.dz === normal.dz &&
        t === 2 * y &&
        (x - u) * normal.dx + (z - w) * normal.dz === 0 &&
        lane >= 0 &&
        lane < d.widthBlocks
      );
    });
  if (!port) return;
  const [width, , depth] = grid.size;
  for (let lane = 0; lane < port.widthBlocks; lane++) {
    const u = port.cell[0] - lane * normal.dz,
      w = port.cell[2] + lane * normal.dx;
    const state = readCell(grid.voxels, (y * depth + w) * width + u);
    if (grid.states[state]?.descriptor.shape !== 'door') return;
  }
  const dir = turnedCell(p.rotation, normal.dx, normal.dz);
  return {
    ...worldCell(p, { x, z }),
    socket: true,
    y: p.bottomTick + 2 * y,
    dx: dir.x,
    dz: dir.z,
    width: port.widthBlocks,
    height: port.heightTicks,
  };
}

function targets(
  input: RegionalInput,
  plan: RegionalPlan,
  grids: Grids,
  volumes: readonly Volume[],
  lift: number,
) {
  const nodes = new Map(volumes.map((v) => [v.name, v]));
  const sites = plan.zones.flatMap((z) => z.structures);
  const claimed = new Map<string, Volume>();
  return (v: Volume, end: boolean) => {
    const ref = (end ? v.end : v.start)!;
    const [name, part] = ref.split('.');
    const node = nodes.get(name!);
    let target: Aperture | undefined, span: SourceSpan;
    if (node) {
      span = node.span;
      target = part ? incident(node, part === 'end', lift) : mouth(node, lift);
    } else {
      const place = input.intent.places.find((b) => b.name === name)!;
      span = place.span;
      const matches = sites.filter((p) => p.blockSymbol === place.symbol);
      if (matches.length === 1)
        target = socket(matches[0]!, grids.get(matches[0]!.packId)!, place, part!);
    }
    const side = `"${ref}" at ${span.start.line}:${span.start.column}`;
    if (!target) return fail(v, `cannot match a unique door at ${side}`);
    const p = incident(v, end, lift);
    const { x, y, z, dx, dz, width, height } = target;
    if (
      dx !== -p.dx ||
      dz !== -p.dz ||
      x + dx !== p.x ||
      z + dz !== p.z ||
      y !== p.y ||
      Math.min(width, p.width) < (v.lanes ?? 1) ||
      Math.min(height, p.height) < (v.clearance ?? 4)
    )
      fail(
        v,
        `does not match the normal, sill, width or headroom of ${side} at (${x},${y / 2},${z})`,
      );
    const key = [x, z, y, dx, dz].join();
    const other = claimed.get(key);
    if (other)
      fail(v, `conflicts with "${other.name}" at line ${other.span.start.line} over ${side}`);
    claimed.set(key, v);
    return { ...target, side };
  };
}

function stamp(runs: Run[], grid: StructureShapeGrid, p: PlacedStructure, x: number, z: number) {
  const [width, height, depth] = grid.size;
  const at = turnedCell(
    ((4 - p.rotation) % 4) as PlacedStructure['rotation'],
    x - p.origin.x,
    z - p.origin.z,
  );
  if (at.x < 0 || at.z < 0 || at.x >= width || at.z >= depth) return;
  for (let y = 0; y < height; y++) {
    const state = readCell(grid.voxels, (y * depth + at.z) * width + at.x);
    const ticks = solidTicks(grid, state, y);
    if (ticks) runs.push({ low: p.origin.y + ticks[0], high: p.origin.y + ticks[1] });
  }
}

// Merge the actual placed solids into just the columns visited by the proof.
// Discard both the sampled tiles and the frontier before returning the plan.
function passageColumns(plan: RegionalPlan, grids: Grids) {
  const side = plan.summary.tileBlocks;
  const tiles = new Map<string, RegionalTile>();
  return (x: number, z: number) => {
    const tx = floorDiv(x, side),
      tz = floorDiv(z, side),
      key = tx + ',' + tz;
    let tile = tiles.get(key);
    if (!tile) {
      if (tiles.size === 8) tiles.delete(tiles.keys().next().value!);
      tile = regionalTile(plan, { tx, tz });
      tiles.set(key, tile);
    }
    const i = (z - tz * side) * side + x - tx * side;
    const runs = [...(tile.solids[i] ?? [{ low: plan.field.floor, high: tile.heights[i]! }])];
    const content = plan.tiles.get(key);
    for (const p of content?.structures ?? []) stamp(runs, grids.get(p.packId)!, p, x, z);
    for (const cell of content?.ground ?? [])
      if (cell.x === x && cell.z === z && cell.surface === 'bridge')
        runs.push({ low: cell.y - 2, high: cell.y });
    const water = tile.terrain.waterKind[i] ? tile.terrain.waterLevelTicks[i]! : -Infinity;
    return supports(runs, water, plan.field.floor);
  };
}
function supports(runs: Run[], water: number, base: number) {
  const spans: Run[] = [];
  let floor = -Infinity;
  for (const run of runs.sort((a, b) => a.low - b.low)) {
    if (floor >= water && floor > base && run.low > floor)
      spans.push({ low: floor, high: run.low });
    floor = Math.max(floor, run.high);
  }
  if (floor >= water && floor > base) spans.push({ low: floor, high: Infinity });
  return spans;
}

/** An even number of lanes includes the centre cell and extends one farther on the negative side. */
export function firstLane(center: number, width: number) {
  return Math.floor(center) - Math.floor(width / 2);
}

function corridor(v: Volume, read: ReturnType<typeof passageColumns>) {
  const width = v.lanes ?? 1;
  const across = (x: number, z: number, y: number, alongX: boolean) => {
    let ceiling = Infinity;
    for (let i = 0; i < width; i++) {
      const d = i + firstLane(0, width);
      const span = read(x + (alongX ? 0 : d), z + (alongX ? d : 0)).find((s) => s.low === y);
      if (!span) return -Infinity;
      ceiling = Math.min(ceiling, span.high);
    }
    return ceiling;
  };
  return across;
}
function routeRows(v: Volume, lift: number, read: ReturnType<typeof passageColumns>) {
  const across = corridor(v, read);
  const clearance = v.clearance ?? 4;
  const row = (x: number, z: number) => {
    const hit = nearest(v, v.sweep!.edges, x + 0.5, z + 0.5, 0);
    if (!hit) return [];
    const {
      edge: { a, b },
      t,
    } = hit;
    const floor = lift + a.floor + (b.floor - a.floor) * t;
    const alongX = Math.abs(b.x - a.x) > Math.abs(b.z - a.z);
    return read(x, z).flatMap(({ low: y }) => {
      if (Math.abs(y - floor) > 2) return [];
      const ceiling = across(x, z, y, alongX);
      return ceiling - y >= clearance ? [{ x, y, z, ceiling }] : [];
    });
  };
  const join = ({ x, y, z, dx, dz, socket, side }: Join) => {
    const head = across(x, z, y, dx !== 0);
    const outside = row(x + dx, z + dz).find((s) => s.y === y);
    const inside = !socket || across(x - dx, z - dz, y, dx !== 0) - y >= clearance;
    if (head - y < clearance || !outside || !inside)
      return fail(v, `has a blocked aperture on ${side} at (${x},${y / 2},${z})`);
    return outside;
  };
  return { join, row, clearance };
}
function walk(
  v: Volume,
  { join, row, clearance }: ReturnType<typeof routeRows>,
  from: Join,
  to: Join,
) {
  const start = join(from),
    end = join(to);
  const seen = new Set([[start.x, start.y, start.z].join()]);
  const queue = [start];
  for (const p of queue) {
    if (p.x === end.x && p.z === end.z && p.y === end.y) return;
    for (const { dx, dz } of CARDINAL_DIRS) {
      for (const q of row(p.x + dx, p.z + dz)) {
        if (
          Math.abs(q.y - p.y) > 2 ||
          Math.min(p.ceiling, q.ceiling) - Math.max(q.y, p.y) < clearance
        )
          continue;
        const key = [q.x, q.y, q.z].join();
        if (seen.has(key)) continue;
        if (seen.size >= 65536) fail(v, 'exceeds the route search limit');
        seen.add(key);
        queue.push(q);
      }
    }
  }
  const last = queue.at(-1)!;
  fail(v, `is disconnected beyond (${last.x},${last.y / 2},${last.z})`);
}

export function proveRoutes(input: RegionalInput, plan: RegionalPlan, grids: Grids) {
  const domain = input.intent.terrains.find((t) => t.priority === undefined)!;
  const volumes = domain.volumes ?? [],
    lift = domain.datum + (domain.at?.[1] ?? 0);
  if (!volumes.some((v) => v.start)) return;
  const resolve = targets(input, plan, grids, volumes, lift);
  const read = passageColumns(plan, grids);
  for (const v of volumes) {
    if (!v.start) continue;
    const a = resolve(v, false),
      b = resolve(v, true);
    const rows = routeRows(v, lift, cacheColumns(read));
    walk(v, rows, a, b);
    walk(v, rows, b, a);
  }
}

function cacheColumns(read: ReturnType<typeof passageColumns>) {
  const samples = new Map<string, Run[]>();
  return (x: number, z: number) => {
    const key = x + ',' + z;
    if (!samples.has(key)) samples.set(key, read(x, z));
    return samples.get(key)!;
  };
}
