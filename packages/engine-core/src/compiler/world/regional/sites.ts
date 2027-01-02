import { columnRow } from '../regions/columnRows';
import type { WorldBlockIntent } from '../../../project/world/intent';
import { OUTWARD } from '../../../project/world/intent/packRead';
import type { Bounds2, QuarterTurn } from '../frontage';
import type { WalkCell } from '../access';
import { binding, freeVoxel, patch, type SupportCell } from '../support';
import {
  turnedCell,
  structureColumns,
  worldCell,
  localCell,
  placedSolids,
  type SiteColumn as Column,
} from './shape';
import { socket, firstLane } from './portal';
import { contentOf } from './lookup';
import { lotId, type LotPlan } from './lots';
import { sampleZone, type WorldTerrain, type ZoneGround } from './terrain';
import { turned } from './measure';
import { objectItem, placed } from './spots';
import { nearest, type Run } from './volume';
import {
  RegionalFailure,
  type House,
  type PlacedStructure,
  type RegionalInput,
  type ZonePlan,
} from './types';

type Place = WorldBlockIntent<'place'>;
type Owner = { site: PlacedStructure; house: House };
type Site = { origin: WalkCell; rotation: QuarterTurn; anchors?: SupportCell[] };
const directions = [OUTWARD.south!, OUTWARD.east!, OUTWARD.north!, OUTWARD.west!] as const;

type SiteRequest = Pick<
  Place,
  'name' | 'span' | 'symbol' | 'mount' | 'support' | 'use' | 'search' | 'clearance'
>;
function reject(p: Pick<Place, 'name' | 'span'>, reason: string): never {
  throw new RegionalFailure({
    code: 'world.invalid-placement',
    span: p.span,
    message: 'Place "' + p.name + '" ' + reason + '.',
  });
}

function footprint(
  { origin: { x, z }, rotation }: Site,
  {
    grid: {
      size: [w, , d],
    },
  }: House,
): Bounds2 {
  const far = turnedCell(rotation, w - 1, d - 1);
  return {
    minX: x + Math.min(0, far.x),
    maxX: x + Math.max(0, far.x),
    minZ: z + Math.min(0, far.z),
    maxZ: z + Math.max(0, far.z),
  };
}

function ownerRuns(owner: Owner, x: number, z: number) {
  return placedSolids(owner.house.grid, owner.site, x, z);
}
function contact(owner: Owner | undefined, x: number, tick: number, z: number): SupportCell {
  if (!owner) return { x, y: Math.floor(tick / 2), z };
  const cell = localCell(owner.site, x, z);
  return {
    owner: owner.site.id,
    x: cell.x,
    y: Math.floor((tick - owner.site.bottomTick) / 2),
    z: cell.z,
  };
}

function reservations(
  input: RegionalInput,
  ground: ZoneGround,
  earlier: readonly ZonePlan[],
  planned?: LotPlan,
) {
  const { grid } = ground;
  const claims = new Map<number, Run[]>();
  const index = (x: number, z: number) => {
    const dx = x - grid.minX,
      dz = z - grid.minZ;
    return dx < 0 || dx >= grid.sizeX || dz < 0 || dz >= grid.sizeZ ? -1 : dz * grid.sizeX + dx;
  };
  function hold(x: number, z: number, low: number, high: number) {
    const i = index(x, z);
    if (i < 0) return true;
    const row = claims.get(i) ?? [];
    row.push({ low, high });
    claims.set(i, row);
    return true;
  }
  function addStructure(p: PlacedStructure) {
    const b = p.footprint;
    if (
      b.maxX < grid.minX ||
      b.maxZ < grid.minZ ||
      b.minX >= grid.minX + grid.sizeX ||
      b.minZ >= grid.minZ + grid.sizeZ
    )
      return;
    visitClaims(claimsOf.get(p)!, p.origin.y, hold);
  }
  function addObject(p: ZonePlan['objects'][number]) {
    const top = p.origin.y + p.heightTicks;
    for (const { x, z } of objectCells(p.footprint)) hold(x, z, p.origin.y, top);
    for (const [dx, dz, low] of p.hanging ?? [])
      hold(p.origin.x + dx, p.origin.z + dz, p.origin.y + low, top);
  }
  const addGround = (c: WalkCell) => hold(c.x, c.z, c.y - 1, c.y + 4);
  for (const zone of earlier) {
    zone.structures.forEach(addStructure);
    zone.ground.forEach(addGround);
    zone.objects.forEach(addObject);
  }
  if (planned) {
    planned.structures.forEach(addStructure);
    planned.frontage.publicCells.forEach(addGround);
    planned.frontage.walk.forEach(addGround);
    planned.porches.forEach(addGround);
    for (const c of planned.contacts) hold(c.x, c.z, c.y - 1, c.y);
  }
  return { seed: input.intent.seed, index, hold, claims, grid, blocked: routeEnvelope(input) };
}

function routeEnvelope(input: RegionalInput) {
  const domain = input.intent.terrains.find((t) => t.priority === undefined)!;
  const lift = domain.datum + (domain.at?.[1] ?? 0);
  const routes = domain.volumes?.filter((v) => v.start) ?? [];
  function blocked(x: number, z: number, low: number, high: number) {
    return routes.some((v) => {
      const hit = nearest(v, v.sweep!.edges, x + 0.5, z + 0.5, 0);
      if (!hit) return false;
      const {
        edge: { a, b },
        t,
      } = hit;
      const alongX = Math.abs(b.x - a.x) > Math.abs(b.z - a.z);
      const axis = alongX ? 'z' : 'x';
      const width = v.lanes ?? 1;
      const lane = (alongX ? z : x) - firstLane(a[axis] + t * (b[axis] - a[axis]), width);
      if (lane < 0 || lane >= width) return false;
      const y = lift + Math.round(a.floor + t * (b.floor - a.floor));
      return low < y + (v.clearance ?? 4) && high > y;
    });
  }
  return blocked;
}
type Space = ReturnType<typeof reservations>;

type Profile = { columns: Column[]; below: number; above: number };
// Keep placement-only claims off the published plan. Earlier zones replay exactly what was tested.
const claimsOf = new WeakMap<PlacedStructure, Profile>();
function profile(site: Site, house: House, below = 0, above = 0): Profile {
  const { columns } = structureColumns(house.grid);
  return {
    columns: Array.from(columns.values(), (c) => ({ ...c, ...worldCell(site, c) })),
    below,
    above,
  };
}

function free(
  space: Space,
  x: number,
  z: number,
  low: number,
  high: number,
  waterline: number,
  solid = true,
) {
  const i = space.index(x, z);
  if (i < 0 || low < -32767 || high > 32767) return false;
  const intersects = (r: Run) => r.low < high && r.high > low;
  return (
    (!solid || !space.blocked(x, z, low, high)) &&
    !space.claims.get(i)?.some(intersects) &&
    !space.grid.columns[i]!.some(intersects) &&
    !space.grid.media[i]?.some((r) => r.low < high && r.high > Math.max(low, waterline))
  );
}

function visitClaims(
  { columns, below, above }: Profile,
  y: number,
  visit: (x: number, z: number, low: number, high: number, solid: boolean) => boolean,
) {
  for (const { x, z, solids, reserved } of columns) {
    for (const { low, high } of solids)
      if (!visit(x, z, y + low - below, y + high + above, true)) return false;
    for (const { low, high } of reserved)
      if (!visit(x, z, y + low - below, y + high + above, false)) return false;
  }
  return true;
}

function bankPatch(
  space: Space,
  base: Column[],
  columns: Column[],
  predicate: Place['support'],
  datum: number,
  bottom: number,
) {
  const cells: SupportCell[] = [];
  const minWater = predicate === 'water' ? datum : datum - 2;
  const waterAt = (at: number) =>
    space.grid.media[at]?.find((r) => r.high <= datum && r.high >= minWater);
  let wet = 0;
  for (const { x, z } of base) {
    const at = space.index(x, z);
    const surface = waterAt(at);
    if (surface) wet++;
    else if (predicate === 'water' || !patch(space.grid.columns[at]!, bottom, bottom, false, 0))
      return [];
    cells.push(contact(undefined, x, (surface?.high ?? bottom) - 1, z));
  }
  // A deck can span water between two dry banks without bearing on the stream.
  if (predicate === 'shore') {
    if (wet === cells.length) return [];
    if (!wet && !columns.some((c) => c.solids.length && waterAt(space.index(c.x, c.z)))) return [];
  }
  return cells;
}

function mountNormal(block: SiteRequest) {
  const face = OUTWARD[block.mount ?? 'floor'];
  return face
    ? { x: face.dx, y: 0, z: face.dz }
    : { x: 0, y: block.mount === 'ceiling' ? -1 : 1, z: 0 };
}

function bearing(columns: Column[], normal: WalkCell, base: number, top: number) {
  if (normal.y > 0) return columns.filter((c) => c.solids[0]?.low === base);
  if (normal.y < 0) return columns.filter((c) => c.solids.at(-1)?.high === top);
  const distance = (c: Column) => c.x * normal.x + c.z * normal.z;
  let face = Infinity;
  for (const c of columns) if (c.solids.length) face = Math.min(face, distance(c));
  return columns.filter((c) => c.solids.length && distance(c) === face);
}

function supports(
  space: Space,
  owner: Owner | undefined,
  base: Column[],
  columns: Column[],
  normal: WalkCell,
  bottom: number,
  top: number,
  predicate: Place['support'],
  datum: number,
) {
  if (predicate !== 'land') return bankPatch(space, base, columns, predicate, datum, bottom);
  const cells: SupportCell[] = [];
  const edge = normal.y < 0 ? top : bottom;
  for (const { x, z, solids } of base) {
    const u = x - normal.x,
      v = z - normal.z;
    const at = space.index(u, v);
    if (at < 0) return [];
    const runs = owner ? ownerRuns(owner, u, v) : space.grid.columns[at]!;
    if (normal.y) {
      if (!patch(runs, edge, edge, normal.y < 0, 0)) return [];
      cells.push(contact(owner, u, edge - Number(normal.y > 0), v));
    } else {
      const tick = wallContact(runs, solids, datum);
      if (tick === undefined) return [];
      cells.push(contact(owner, u, tick, v));
    }
  }
  return cells;
}

function wallContact(runs: readonly Run[], solids: Run[], y: number) {
  for (const solid of solids) {
    const hit = runs.find((r) => r.high > y + solid.low && r.low < y + solid.high);
    if (hit) return Math.max(y + solid.low, hit.low);
  }
}

function resolveSite(
  space: Space,
  house: House,
  block: SiteRequest,
  site: Site,
  owner?: Owner,
  ordinal?: number,
): PlacedStructure {
  const box = footprint(site, house);
  const normal = mountNormal(block);
  const { search: [a, b] = [0, 0], clearance = 0 } = block;
  const { rotation, origin } = site;
  const interval = [origin.y + 2 * a, origin.y + 2 * b] as const;
  const floating = block.mount === 'floating';
  const below = normal.y < 0 || floating ? clearance : 0;
  const above = normal.y < 0 ? 0 : clearance;
  const facing = directions[rotation];
  const frame = { interval, clearance, footprint: box, facing };
  const { base, top } = structureColumns(house.grid);
  if (!Number.isFinite(top)) reject(block, 'has no occupied cells');
  const projected = profile(site, house, below, above);
  const feet = bearing(projected.columns, normal, base, top);
  const anchors = floating ? [] : site.anchors;
  if (!anchors && !feet.length)
    reject(block, 'has no solid support contacts on its mounting plane');
  for (const y of heights(space, owner, block, feet, normal, origin, base, top, interval)) {
    if (y < interval[0] || y > interval[1]) continue;
    const bottomTick = y + base,
      topTick = y + top;
    const waterline = block.support === 'land' ? -Infinity : y;
    if (
      !visitClaims(projected, y, (x, z, low, high, solid) =>
        free(space, x, z, low, high, waterline, solid),
      )
    )
      continue;
    const position = { ...origin, y };
    const contacts =
      anchors ??
      supports(
        space,
        owner,
        feet,
        projected.columns,
        normal,
        bottomTick,
        topTick,
        block.support,
        y,
      );
    if (!floating && !contacts.length) continue;
    visitClaims(projected, y, space.hold);
    const result: PlacedStructure = {
      id: lotId(space.seed, block.symbol, box, ordinal),
      blockSymbol: block.symbol,
      ordinal: ordinal ?? 0,
      packId: block.use[0]!.id,
      origin: position,
      rotation,
      footprint: box,
      lot: box,
      bottomTick,
      topTick,
      doors: [],
      binding: floating
        ? { ...frame, mode: 'floating', origin: position }
        : binding(
            box,
            facing,
            interval,
            clearance,
            site.anchors ? 'socket' : block.support,
            normal,
            contacts,
          ),
    };
    claimsOf.set(result, projected);
    return result;
  }
  return reject(block, 'has no clear supported transform within its bounds');
}

type Exact = WorldBlockIntent<'at'>;

function exactSpace(
  input: RegionalInput,
  terrain: WorldTerrain,
  earlier: readonly ZonePlan[],
  block: Exact,
  box: Bounds2,
) {
  const { minX, maxX, minZ, maxZ } = terrain.bounds;
  if (
    !Object.values(box).every(Number.isSafeInteger) ||
    box.minX < minX ||
    box.maxX > maxX ||
    box.minZ < minZ ||
    box.maxZ > maxZ
  )
    reject(block, 'is outside the terrain');
  return reservations(input, sampleZone(terrain, box), earlier);
}

function* objectCells(box: Bounds2) {
  for (let x = box.minX; x <= box.maxX; x++)
    for (let z = box.minZ; z <= box.maxZ; z++) yield { x, z };
}

// The crossed block occupies the water above its support without displacing it.
// A fill with its own emissive material is a different medium.
function plantWaterline(terrain: WorldTerrain, space: Space, x: number, z: number, y: number) {
  const wet = columnRow(terrain.field.water, x, z)?.find((run) => run.low === y);
  if (wet?.owner && terrain.field.fills.some((v) => v.name === wet.owner && v.material)) return y;
  return space.grid.media[space.index(x, z)]?.find((run) => run.low === y)?.high ?? y;
}

function exactObject(
  input: RegionalInput,
  terrain: WorldTerrain,
  earlier: readonly ZonePlan[],
  block: Exact,
) {
  const {
    position: [x, y, z],
    mount,
  } = block;
  const { item } = objectItem(input, block, 'land');
  const facing = OUTWARD[block.facing]!;
  const size = turned(item.size, facing);
  if (size.cell && (mount === 'floating' || ![x, z].every(Number.isSafeInteger) || !freeVoxel(y)))
    reject(block, 'requires an integral supported grid cell');
  const anchor = size.cell ? ([x + 0.5, z + 0.5] as const) : ([x, z] as const);
  const left = Math.floor(anchor[0] - size.sizeX / 2),
    near = Math.floor(anchor[1] - size.sizeZ / 2);
  const width = Math.ceil(anchor[0] + size.sizeX / 2) - left,
    depth = Math.ceil(anchor[1] + size.sizeZ / 2) - near;
  const object = placed(
    item,
    { x: left, z: near, facing },
    y,
    { sizeX: width, sizeZ: depth },
    anchor,
  );
  const box = object.footprint;
  const extent = { ...box };
  for (const [dx, dz] of object.hanging ?? []) {
    extent.minX = Math.min(extent.minX, left + dx);
    extent.maxX = Math.max(extent.maxX, left + dx);
    extent.minZ = Math.min(extent.minZ, near + dz);
    extent.maxZ = Math.max(extent.maxZ, near + dz);
  }
  const space = exactSpace(input, terrain, earlier, block, extent);
  const top = y + size.heightTicks;
  for (const { x, z } of objectCells(box)) {
    const waterline = item.kind === 'block' ? plantWaterline(terrain, space, x, z, y) : y;
    if (!free(space, x, z, y, top, waterline)) reject(block, 'has no clearance');
  }
  for (const [dx, dz, ticks] of object.hanging ?? []) {
    const u = left + dx,
      v = near + dz;
    if (!free(space, u, v, y + ticks, top, y + ticks)) reject(block, 'has no overhead clearance');
  }
  const normal = { x: 0, y: 1, z: 0 };
  const interval = [y, y] as const;
  const floating = mount === 'floating';
  const cells: SupportCell[] = [];
  if (!floating)
    for (const { x, z } of objectCells(box)) {
      if (!patch(space.grid.columns[space.index(x, z)]!, y, y, false, 0))
        reject(block, 'has no support at the requested height');
      cells.push(contact(undefined, x, y - 1, z));
    }
  return {
    ...object,
    binding: floating
      ? {
          mode: 'floating' as const,
          origin: object.origin,
          interval,
          facing,
          footprint: box,
          clearance: size.heightTicks,
        }
      : binding(box, facing, interval, size.heightTicks, 'land', normal, cells),
  };
}

export function exactSites(input: RegionalInput, terrain: WorldTerrain) {
  const zones: ZonePlan[] = [];
  for (const block of input.intent.ats) {
    const {
      use,
      position: [x, y, z],
      symbol,
    } = block;
    const common = {
      id: symbol,
      ground: [],
      contacts: [],
      headroom: [],
      kit: new Map<string, string>(),
    };
    if (use.kind !== 'structure') {
      const object = exactObject(input, terrain, zones, block);
      zones.push({ ...common, bounds: object.footprint, objects: [object], structures: [] });
      continue;
    }
    if (![x, z].every(Number.isSafeInteger) || !freeVoxel(y))
      reject(block, 'requires whole grid coordinates');
    const house = contentOf(input.packs, use, 'structure', block.span);
    const site = {
      origin: { x, y, z },
      rotation: directions.indexOf(OUTWARD[block.facing]!) as QuarterTurn,
    };
    const bounds = footprint(site, house);
    const space = exactSpace(input, terrain, zones, block, bounds);
    const request = { ...block, support: 'land' as const, use: [use] };
    const structure = resolveSite(space, house, request, site);
    zones.push({ ...common, bounds, objects: [], structures: [structure] });
  }
  return zones;
}

function span(
  block: Place,
  house: House,
  endpoint: (ref: string) => { owner: Owner; block: Place },
): Site[] {
  const landing = (ref: string) => {
    const { owner, block: source } = endpoint(ref);
    const port = socket(owner.site, owner.house.grid, source, ref.split('.')[1]!);
    if (!port) return reject(block, 'needs a unique exterior socket at ' + ref);
    if (!patch(ownerRuns(owner, port.x, port.z), port.y, port.y, false, 0))
      reject(block, 'requires a solid landing at ' + ref);
    return { ...port, cell: contact(owner, port.x, port.y - 1, port.z) };
  };
  const a = landing(block.start!),
    b = landing(block.end!);
  const dx = b.x - a.x,
    dz = b.z - a.z,
    dy = b.y - a.y;
  const distance = dx * a.dx + dz * a.dz;
  const [width, height, length] = house.grid.size;
  const vertical = block.join === 'column';
  const step = vertical ? height * 2 : length;
  const gap = vertical ? Math.abs(dy) : distance - 1;
  const repeats = gap / step;
  if (
    !Number.isInteger(repeats) ||
    repeats < 1 ||
    repeats > 10000 ||
    width > Math.min(a.width, b.width)
  )
    reject(block, 'does not fit the span or its landings');
  if (
    vertical
      ? a.x + a.dx !== b.x + b.dx || a.z + a.dz !== b.z + b.dz
      : a.dx !== -b.dx || a.dz !== -b.dz || dx * a.dz !== dz * a.dx
  )
    reject(block, 'has incompatible socket normals');
  if (!vertical && (block.join === 'stairs' ? Math.abs(dy) > 2 * (repeats - 1) : dy !== 0))
    reject(block, 'exceeds the allowed grade');
  const rotation = directions.findIndex((d) => d.dx === a.dx && d.dz === a.dz) as QuarterTurn;
  const anchors = [a.cell, b.cell];
  return Array.from({ length: repeats }, (_, i) => {
    const run = vertical ? 1 : 1 + i * step;
    const sag =
      block.join === 'hanging' ? Math.min(i, repeats - 1 - i, Math.floor(repeats / 4)) : 0;
    const rise = vertical
      ? Math.min(a.y, b.y) + i * step
      : a.y + Math.round((dy * i) / Math.max(1, repeats - 1)) - 2 * height - sag;
    const x = a.x + run * a.dx - Math.floor(width / 2) * a.dz,
      z = a.z + run * a.dz + Math.floor(width / 2) * a.dx;
    return { origin: { x, z, y: rise - 2 * (house.grid.originY ?? 0) }, rotation, anchors };
  });
}

export function resolveSites(
  input: RegionalInput,
  blocks: readonly Place[],
  ground: ZoneGround,
  earlier: readonly ZonePlan[],
  planned: LotPlan,
): LotPlan {
  for (const p of planned.structures) claimsOf.set(p, profile(p, planned.houses.get(p.packId)!));
  if (!blocks.length) return planned;
  const structures = [...planned.structures],
    houses = new Map(planned.houses);
  const space = reservations(input, ground, earlier, planned);
  const declared = new Map(input.intent.places.map((b) => [b.symbol, b]));
  const byName = new Map(input.intent.places.map((b) => [b.name, b]));
  const owners = new Map<string, PlacedStructure[]>();
  function remember(site: PlacedStructure) {
    const row = owners.get(site.blockSymbol) ?? [];
    row.push(site);
    owners.set(site.blockSymbol, row);
  }
  for (const site of [...earlier.flatMap((z) => z.structures), ...structures]) remember(site);
  for (const block of ordered(blocks, input.intent.places)) {
    const resolve = (symbol: string): Owner => {
      const sites = owners.get(symbol);
      if (sites?.length !== 1) return reject(block, 'requires one resolved owner for ' + symbol);
      const site = sites[0]!;
      const ref = declared.get(symbol)!.use.find((r) => r.id === site.packId)!;
      return { site, house: contentOf(input.packs, ref, 'structure', block.span) };
    };
    const ref = block.use[0]!;
    const house = contentOf(input.packs, ref, 'structure', block.span);
    houses.set(ref.id, house);
    const owner = block.owner ? resolve(block.owner) : undefined;
    const sites = block.join
      ? span(block, house, (key) => {
          const parts = key.split('.');
          const target = byName.get(parts[0]!);
          if (!target || parts.length !== 2) return reject(block, 'cannot resolve ' + key);
          return { owner: resolve(target.symbol), block: target };
        })
      : [
          {
            origin: { x: block.at![0], y: block.at![1], z: block.at![2] },
            rotation: (block.turn ?? 0) as QuarterTurn,
          },
        ];
    sites.forEach((site, i) => {
      const result = resolveSite(space, house, block, site, owner, block.join ? i : undefined);
      structures.push(result);
      remember(result);
    });
  }
  return { ...planned, structures, houses };
}
/** Stable Kahn traversal. Reuse the same edges to solve prerequisite zones first. */
export function ordered<T extends Place | WorldBlockIntent<'zone'>>(
  nodes: readonly T[],
  places: readonly Place[],
) {
  const byName = new Map(places.map((p) => [p.name, p]));
  const symbols = new Map(places.map((p) => [p.symbol, p]));
  const counts = new Map(nodes.map((p) => [p.symbol, 0]));
  const after = new Map<string, T[]>();
  const targets = new Map(nodes.map((n) => [n.symbol, n]));
  for (const place of places) {
    const key = targets.has(place.symbol) ? place.symbol : place.in;
    const node = targets.get(key);
    if (!node) continue;
    const owners = place.join
      ? [place.start!, place.end!].map((s) => byName.get(s.split('.')[0]!))
      : place.owner
        ? [symbols.get(place.owner)]
        : [];
    for (const owner of owners) {
      if (!owner) reject(place, 'has an unknown owner');
      const from = key === place.in ? owner.in : owner.symbol;
      if (!counts.has(from) || from === place.in) continue;
      const list = after.get(from) ?? [];
      list.push(node);
      after.set(from, list);
      counts.set(key, counts.get(key)! + 1);
    }
  }
  return topological(nodes, places, counts, after);
}
function topological<T extends { symbol: string }>(
  nodes: readonly T[],
  places: readonly Place[],
  counts: Map<string, number>,
  after: Map<string, T[]>,
) {
  const ready = nodes.filter((n) => !counts.get(n.symbol));
  for (const node of ready)
    for (const next of after.get(node.symbol) ?? []) {
      const left = counts.get(next.symbol)! - 1;
      counts.set(next.symbol, left);
      if (!left) ready.push(next);
    }
  if (ready.length !== nodes.length)
    reject(
      places.find((p) => counts.get(p.symbol) || counts.get(p.in))!,
      'has a cyclic support dependency',
    );
  return ready;
}

function heights(
  space: Space,
  owner: Owner | undefined,
  block: SiteRequest,
  feet: Column[],
  normal: WalkCell,
  origin: WalkCell,
  offset: number,
  top: number,
  interval: readonly [number, number],
) {
  const candidates = new Set<number>();
  if (interval[0] === interval[1]) return [interval[0]];
  const first = feet[0];
  if (!first) return [];
  const x = first.x - normal.x,
    z = first.z - normal.z;
  const at = space.index(x, z);
  if (at < 0) reject(block, 'is outside its zone');
  for (const { high: wet } of block.support === 'land' ? [] : (space.grid.media[at] ?? [])) {
    candidates.add(wet);
    if (block.support === 'shore') {
      candidates.add(wet + 1);
      candidates.add(wet + 2);
    }
  }
  const runs = owner ? ownerRuns(owner, x, z) : space.grid.columns[at]!;
  for (const r of runs) {
    if (normal.y) candidates.add(normal.y < 0 ? r.low - top : r.high - offset);
    else
      for (const solid of first.solids) {
        const low = Math.max(interval[0], r.low - solid.high + 1),
          high = Math.min(interval[1], r.high - solid.low - 1);
        if (low <= high) candidates.add(Math.max(low, Math.min(high, origin.y)));
      }
  }
  const rank = (y: number) => Math.abs(y - origin.y);
  return [...candidates].sort((u, v) => rank(u) - rank(v) || u - v);
}
