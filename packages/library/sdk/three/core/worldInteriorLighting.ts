/** Regional aperture geometry in the root frame, shared by the native light loops. */
import * as THREE from 'three';
import type { AshfoxWorldNightLight } from './worldTypes';
import type { computeWorldStageParams, ResolvedLightSchedule } from './worldAtmoMath';
import type { RankedLight } from './worldLightRank';
import type { LampHazeUniforms } from './lampHaze';
import type {
  Box16,
  RegionalDesign,
  RegionalInterior,
  RegionalLight,
  RoomOpeningRecord,
  StructureRoomRecord,
} from '../../spec/regionalIndex';

// Two air/glass interfaces at normal incidence, using glTF's default glass IOR.
const ior = 1.5;
const pane = (1 - ((ior - 1) / (ior + 1)) ** 2) ** 2;

interface Portal {
  transmission: number;
  split: number;
  box: THREE.Box3;
  normal: THREE.Vector3;
  area: number;
  next?: Room;
}

interface Room {
  fixtures: string[];
  flux: number;
  box: THREE.Box3;
  portals: Portal[];
  solids: THREE.Box3[];
  runs: { box: THREE.Box3; skip: number }[];
  partials: THREE.Box3[];
  recesses: THREE.Box3[];
  treadStart: number;
  bounds: THREE.Box3;
  offset: number;
  capacity: number;
  sky: number;
  surface: number;
  returnGain: number;
  start: number;
  grid: THREE.Vector3;
  masks: Float32Array;
  bound: (Uint8Array | undefined)[];
  paths: Map<number, { position: THREE.Vector3; local: boolean; cells: Uint8Array }>;
}

// Project frame and slab blockers onto the opening. Keep disjoint rectangles, so a
// partially cut stair has neither a luminous bounding box nor a dim intact step.
const panes = (op: RoomOpeningRecord) => {
  const axes = (['x', 'y', 'z'] as const).filter((_, i) => !op.outward[i]);
  const box = (b: Box16) =>
    new THREE.Box3(new THREE.Vector3().fromArray(b), new THREE.Vector3().fromArray(b, 3));
  let pieces = [box(op.rect)];
  for (const blocker of op.blockers) {
    const cut = box(blocker);
    pieces = pieces.flatMap((piece) => {
      if (axes.some((a) => cut.max[a] <= piece.min[a] || cut.min[a] >= piece.max[a]))
        return [piece];
      const rest: THREE.Box3[] = [];
      for (const a of axes) {
        if (cut.min[a] > piece.min[a]) {
          const edge = piece.clone();
          edge.max[a] = piece.min[a] = cut.min[a];
          rest.push(edge);
        }
        if (cut.max[a] < piece.max[a]) {
          const edge = piece.clone();
          edge.min[a] = piece.max[a] = cut.max[a];
          rest.push(edge);
        }
      }
      return rest;
    });
  }
  return pieces;
};

const area = (box: THREE.Box3, normal: THREE.Vector3) => {
  const { x, y, z } = box.getSize(new THREE.Vector3());
  return Math.abs(normal.x) * y * z + Math.abs(normal.y) * x * z + Math.abs(normal.z) * x * y;
};

// Room records carry geometry alone. Use neutral diffuse reflectances for
// the enclosure, accounting for the generally darker floor separately.
const WALL_CEILING_REFLECTANCE = 0.45;
const FLOOR_REFLECTANCE = 0.3;

const transmission = (kind: RoomOpeningRecord['kind']) =>
  kind === 'window' || kind === 'bay_window' ? pane : 1;

const reflectance = (enclosure: number, floor: number, surface: number) =>
  (enclosure * WALL_CEILING_REFLECTANCE + floor * FLOOR_REFLECTANCE) / surface;

const placeFlight = (
  op: RoomOpeningRecord,
  lower: Room,
  upper: Room,
  moved: (b: Box16) => THREE.Box3,
) => {
  upper.bounds.union(moved(op.rect));
  for (const tread of op.treads!) {
    const solid = moved(tread);
    lower.solids.push(solid);
    if (tread[4] > op.rect[1]) upper.solids.push(solid);
  }
  for (const b of op.recesses!) upper.recesses.push(moved(b));
};

const place = (
  { id, interior: { rooms, origin }, lights, matrix }: RoomPlacement,
  blockMeters: number,
) => {
  const frame = matrix
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(...origin))
    .multiply(new THREE.Matrix4().makeScale(1 / 16, 1 / 16, 1 / 16));
  const moved = (b: Box16) =>
    new THREE.Box3(
      new THREE.Vector3().fromArray(b),
      new THREE.Vector3().fromArray(b, 3),
    ).applyMatrix4(frame);
  const byId = new Map<string, Room>();
  for (const r of rooms) {
    const box = moved(r.clear);
    // Half-block receivers. Bound the volume even for large halls.
    const grid = box
      .getSize(new THREE.Vector3())
      .multiplyScalar(2 / blockMeters)
      .ceil()
      .clampScalar(1, 32);
    const solids = r.occluders.map(moved);
    byId.set(r.id, {
      box,
      fixtures: [],
      flux: 0,
      solids,
      runs: [],
      partials: solids.filter((_, i) => r.occluders[i]!.some((n) => n % 16 !== 0)),
      recesses: [],
      treadStart: r.occluders.length,
      // The full reveal stays indexed even while a leaf closes every pane.
      bounds: r.openings
        .filter((op) => op.beyond === 'exterior')
        .reduce((bounds, op) => bounds.union(moved(op.rect)), box.clone()),
      portals: [],
      offset: 0,
      // Each covered slab can split the clear portion of the reveal.
      capacity: r.openings.reduce((n, o) => n + (o.leafIds ? 1 + 4 * o.blockers.length : 0), 0),
      sky: 0,
      surface: 0,
      returnGain: 1,
      start: 0,
      grid,
      masks: new Float32Array(4 * grid.x * grid.y * grid.z),
      bound: [],
      paths: new Map(),
    });
  }
  for (const light of lights ?? []) {
    if (light.room) byId.get(light.room)?.fixtures.push(id + '/' + light.id);
  }
  for (const r of rooms) {
    const room = byId.get(r.id)!;
    for (const op of r.openings) {
      if (!op.transmits) continue;
      const normal = new THREE.Vector3(...op.outward).transformDirection(matrix);
      const next = byId.get(op.beyond);
      if (op.kind === 'stair') placeFlight(op, room, next!, moved);
      const parts = panes(op).map((b) => b.applyMatrix4(frame));
      const total = parts.reduce((sum, b) => sum + area(b, normal), 0);
      const fraction = Math.min(1, (op.clearArea * matrix.elements[5] ** 2) / (256 * total));
      for (const box of parts) {
        const portal = {
          box,
          transmission: transmission(op.kind),
          split: op.revealSplit,
          normal,
          area: area(box, normal) * fraction,
          next,
        };
        room.portals.push(portal);
        if (op.kind === 'stair')
          next!.portals.push({
            ...portal,
            normal: normal.clone().negate(),
            next: room,
          });
      }
    }
  }
  // Reverse stair openings may have been added by a later room.
  const placed = [...byId.values()];
  for (const room of placed) {
    measureRoom(room);
    indexSolids(room);
    // Rasterized edges can interpolate just past the adjoining wall. Allow
    // sub-texel error at seams without changing the measured surface or grid.
    room.box.expandByScalar(blockMeters / 16384);
    room.bounds.union(room.box);
  }
  return placed;
};

// The shader walks consecutive subtrees without a stack. Balance the number
// of groups and leaves per group. Partitions always precede treads.
const indexSolids = ({ solids, treadStart, runs }: Room) => {
  const group = (first: number, end: number) => {
    const box = new THREE.Box3();
    for (let i = first; i < end; i++) box.union(solids[i]!);
    const node = { box, skip: 0 };
    runs.push(node);
    return node;
  };
  const append = (first: number, end: number) => {
    const size = Math.ceil(Math.sqrt(end - first));
    for (let i = first; i < end; i += size) {
      const limit = Math.min(i + size, end);
      if (size < end - first && limit - i > 1) group(i, limit).skip = limit - i;
      for (let j = i; j < limit; j++) runs.push({ box: solids[j]!, skip: 0 });
    }
  };
  append(0, treadStart);
  if (treadStart === solids.length) return;
  // Upper and lower faces of the same flight can arrive in separate runs.
  // Group nearby heights so a missed bound skips a narrow band of steps.
  const treads = solids.slice(treadStart).sort((a, b) => a.min.y - b.min.y);
  solids = solids.slice(0, treadStart).concat(treads);
  const flight = group(treadStart, solids.length);
  const start = runs.length;
  append(treadStart, solids.length);
  flight.skip = start - runs.length;
};

const measureRoom = (room: Room) => {
  const { x, y, z } = room.box.getSize(new THREE.Vector3());
  const outside = room.portals.reduce((sum, p) => sum + (p.next ? 0 : p.area * p.transmission), 0);
  room.surface = 2 * (x * y + y * z + x * z);
  room.sky = outside / room.surface;
  let floor = x * z;
  let enclosure = room.surface - floor;
  for (const p of room.portals) {
    if (p.normal.y < 0) floor -= p.area;
    else enclosure -= p.area;
  }
  const retained = reflectance(enclosure, floor, room.surface);
  room.returnGain = 1 / (1 - retained);
};

const roomLength = (r: Room) => 4 + 3 * r.capacity + 2 * (r.runs.length + r.recesses.length);
function roomWords(r: Room) {
  const values: number[] = [];
  const push = (v: THREE.Vector3, w: number) => values.push(v.x, v.y, v.z, w);

  const end = r.offset + 4 + 3 * r.portals.length;
  push(r.box.min, end);
  push(r.box.max, end + 2 * r.runs.length);
  values.push(r.surface, r.returnGain, r.start, pane);
  values.push(r.bounds.min.x, r.bounds.min.z, r.bounds.max.x, r.bounds.max.z);
  for (const p of r.portals) {
    // A positive address links rooms. Exterior panes store the signed split.
    push(p.box.min, p.next?.offset ?? -p.split);
    push(p.box.max, p.next?.sky ?? p.transmission);
    push(p.normal, p.area);
  }
  for (const { box, skip } of r.runs) {
    push(box.min, 2 * skip);
    push(box.max, 0);
  }
  for (const b of r.recesses) {
    push(b.min, 0);
    push(b.max, 0);
  }

  return values;
}

// Each texel is a vec4. The first row indexes eight-block ground cells by
// hash. Exact bounds reject collisions and distinguish the floors of a house.
const pack = (rooms: Room[], cell: number) => {
  const buckets = Array.from({ length: 256 }, () => new Set<Room>());
  let at = 256;
  for (const r of rooms) {
    r.offset = at;
    r.capacity = Math.max(r.capacity, r.portals.length);
    at += roomLength(r);
    for (let x = Math.floor(r.bounds.min.x / cell); x <= Math.floor(r.bounds.max.x / cell); x++)
      for (let z = Math.floor(r.bounds.min.z / cell); z <= Math.floor(r.bounds.max.z / cell); z++)
        buckets[(x + 31 * z) & 255]!.add(r);
  }
  const values = new Array<number>(256 * 4).fill(0);
  for (const r of rooms) {
    for (const value of roomWords(r)) values.push(value);
    while (values.length < 4 * (r.offset + roomLength(r))) values.push(0);
  }
  // Reject the whole column or a single floor before fetching room geometry.
  buckets.forEach((bucket, i) => {
    if (!bucket.size) return;
    values[4 * i] = values.length / 4;
    let low = Infinity,
      high = -Infinity;
    for (const r of bucket) {
      low = Math.min(low, r.bounds.min.y);
      high = Math.max(high, r.bounds.max.y);
      values.push(r.offset, r.recesses.length, r.bounds.min.y, r.bounds.max.y);
    }
    values[4 * i + 2] = low;
    values[4 * i + 3] = high;
    values[4 * i + 1] = values.length / 4;
  });
  let count = values.length / 4;
  for (const room of rooms) {
    count += 2 * room.fixtures.length;
    room.start = count;
    values[room.offset * 4 + 10] = count;
    count += 1 + room.masks.length / 4;
  }
  const rows = Math.ceil(count / 256);
  const data = new Float32Array(rows * 1024);
  data.set(values);
  for (const room of rooms) {
    room.grid.toArray(data, room.start * 4);
    data.set(room.masks, 4 * (room.start + 1));
  }
  const texture = new THREE.DataTexture(data, 256, rows, THREE.RGBAFormat, THREE.FloatType);
  texture.needsUpdate = true;
  // Three applies update ranges even on allocation. Upload the complete room index
  // and geometry once before restricting writes to changed rows.
  let uploaded = false;
  texture.onUpdate = () => {
    uploaded = true;
  };
  const update = (offset: number, length: number) => {
    if (!uploaded) return;
    while (length > 0) {
      const count = Math.min(length, 1024 - (offset % 1024));
      texture.addUpdateRange(offset, count);
      offset += count;
      length -= count;
    }
    texture.needsUpdate = true;
  };
  return { texture, data, update };
};

type Sources = readonly {
  light: THREE.PointLight;
  entry?: RankedLight;
}[];

// Both faces of an opening must be clear. Trace back from a receiver cell
// along the segment to the source, without allocating a ray per cell.
const blocked = (room: Room, p: THREE.Vector3, d: THREE.Vector3) => {
  for (const { min, max } of room.solids) {
    const x = (min.x - p.x) / d.x,
      y = (min.y - p.y) / d.y,
      z = (min.z - p.z) / d.z;
    const a = (max.x - p.x) / d.x,
      b = (max.y - p.y) / d.y,
      c = (max.z - p.z) / d.z;
    if (
      Math.max(0, Math.min(x, a), Math.min(y, b), Math.min(z, c)) <
      Math.min(1, Math.max(x, a), Math.max(y, b), Math.max(z, c))
    )
      return true;
  }
  return false;
};

const crosses = (portal: Portal, p: THREE.Vector3, d: THREE.Vector3) => {
  const n = portal.normal,
    dot = n.dot(d);
  if (dot <= 0) return false;
  const { min, max } = portal.box;
  const near = Math.min(n.dot(min), n.dot(max)) - n.dot(p);
  const far = Math.max(n.dot(min), n.dot(max)) - n.dot(p);
  if (near < 0 || far > dot) return false;
  for (const a of ['x', 'y', 'z'] as const) {
    if (n[a]) continue;
    const t = d[a] / dot;
    if (p[a] + Math.min(t * near, t * far) < min[a] || p[a] + Math.max(t * near, t * far) > max[a])
      return false;
  }
  return true;
};

const visibility = (room: Room, p: THREE.Vector3, d: THREE.Vector3, local: boolean): number => {
  for (let hop = 0; hop < 4; hop++) {
    if (blocked(room, p, d)) return 0;
    if (local) return 1;
    let next: Room | undefined;
    for (const portal of room.portals) {
      if (!crosses(portal, p, d)) continue;
      if (!portal.next) return portal.transmission;
      next = portal.next;
      break;
    }
    if (!next) return 0;
    room = next;
  }
  return 0;
};

// Rasterize only the half-open overlap, using the actual (possibly capped) grid.
const markPartialCells = (
  { box, grid, partials }: Room,
  cells: Uint8Array,
  size: THREE.Vector3,
  pos: THREE.Vector3,
  delta: THREE.Vector3,
) => {
  for (const { min, max } of partials) {
    const lo = pos.subVectors(min, box.min).divide(size).floor().clampScalar(0, Infinity);
    const hi = delta.subVectors(max, box.min).divide(size).ceil().min(grid);
    if (lo.x >= hi.x) continue;
    for (let z = lo.z; z < hi.z; z++)
      for (let y = lo.y; y < hi.y; y++) {
        const row = (z * grid.y + y) * grid.x;
        cells.fill(3, row + lo.x, row + hi.x);
      }
  }
};

// Slots change when the eye moves or a lamp is switched. The path between
// a fixed fixture and a receiver cell stays the same until this room leaves.
const pathsTo = (room: Room, { entry, light }: Sources[number]) => {
  const { box, grid, paths } = room;
  const local = !!entry?.source.data.enclosure;
  const position = light.position;
  if (
    !entry ||
    box.distanceToPoint(position) > light.distance ||
    (local && !box.containsPoint(position))
  )
    return;
  const saved = paths.get(entry.key);
  if (saved && saved.local === local && saved.position.equals(position)) return saved.cells;
  const cells = new Uint8Array(room.masks.length / 4);
  paths.set(entry.key, { position: position.clone(), local, cells });
  // A cell centre can lie inside the solid carrying an exposed receiver.
  if (local && room.treadStart < room.solids.length) return cells.fill(3);
  const size = box.getSize(new THREE.Vector3()).divide(grid);
  const pos = new THREE.Vector3(),
    delta = new THREE.Vector3();
  if (local && room.partials.length) markPartialCells(room, cells, size, pos, delta);
  let index = 0;
  for (let z = 0; z < grid.z; z++)
    for (let y = 0; y < grid.y; y++)
      for (let x = 0; x < grid.x; x++) {
        if (cells[index] === 3) {
          index++;
          continue;
        }
        pos
          .set(x + 0.5, y + 0.5, z + 0.5)
          .multiply(size)
          .add(box.min);
        delta.subVectors(position, pos);
        const value = visibility(room, pos, delta, local);
        cells[index++] = value === pane ? 2 : value;
      }
  return cells;
};

// Each cell holds one visible bit and one glass bit per native slot.
// Keep the halves in separate floats so all 32 bits survive the upload.
const transfer = (room: Room, slot: Sources[number], i: number) => {
  const cells = pathsTo(room, slot);
  if (room.bound[i] === cells) return false;
  room.bound[i] = cells;
  const data = room.masks,
    bit = 1 << (i & 15);
  for (let j = i >> 4; j < data.length; j += 4) {
    const value = cells?.[j >> 2];
    data[j] = (data[j]! & ~bit) | (value === 1 || value === 2 ? bit : 0);
    data[j + 2] = (data[j + 2]! & ~bit) | (value && value >= 2 ? bit : 0);
  }
  return true;
};

const refresh = (
  table: ReturnType<typeof pack>,
  rooms: Room[],
  slots: Sources,
  previous: (RankedLight | undefined)[],
) => {
  let changed = previous.length !== slots.length;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    if (previous[i] === slot.entry) continue;
    if (previous[i]?.source.data.room || slot.entry?.source.data.room) changed = true;
    previous[i] = slot.entry;
    for (const room of rooms)
      if (transfer(room, slot, i)) {
        table.data.set(room.masks, 4 * (room.start + 1));
        table.update(4 * (room.start + 1), room.masks.length);
      }
  }
  previous.length = slots.length;
  return changed;
};
const luma = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

export function lampChromaticity(color: THREE.Color) {
  const y = luma(color);
  return y > 0 ? color.multiplyScalar(1 / y) : color;
}

// Enclosed sources belong to the receiver, independent of the camera's point
// budget. Two texels per source immediately precede the receiver grid.
type Fixtures = ReadonlyMap<string, AshfoxWorldNightLight>;
const writeFixtures = (
  table: ReturnType<typeof pack>,
  rooms: Room[],
  fixtures: Fixtures,
  slots: Sources,
) => {
  const { data } = table;
  const power = new THREE.Color();
  for (const room of rooms) {
    let count = 0;
    room.flux = 0;
    for (const id of room.fixtures) {
      const source = fixtures.get(id);
      if (!source) continue;
      // Meter nominal power once, independent of flicker and point-slot ownership.
      lampChromaticity(power.set(source.color)).multiplyScalar(source.intensity);
      room.flux += 4 * Math.PI * luma(power);
      if (slots.some((slot) => slot.entry?.source.data.id === id)) continue;
      const at = (room.start - 2 * ++count) * 4;
      data.set(source.position, at);
      data[at + 3] = source.radius;
      power.toArray(data, at + 4);
      data[at + 7] = source.flicker ?? 0;
    }
    data[room.start * 4 + 3] = count;
    table.update(4 * (room.start - 2 * count), 8 * count + 4);
  }
};

// Measure from the inner mouth along the transformed outward normal, including
// negative axes. The exterior owns the plane itself.
const insideRoom = ({ box, bounds, portals }: Room, eye: THREE.Vector3) => {
  if (!bounds.containsPoint(eye)) return false;
  if (box.containsPoint(eye)) return true;
  return portals.some(({ next, box, normal, split }) => {
    if (next || !box.containsPoint(eye)) return false;
    const a = normal.dot(box.min);
    const b = normal.dot(box.max);
    return normal.dot(eye) < Math.min(a, b) + split * Math.abs(a - b);
  });
};

// Average flux per wall area, metered before exposure. A still samples the
// settled value. A moving eye adapts more slowly to the dark than to the sun.
const meter = (
  room: Room | undefined,
  lamps: LampHazeUniforms | undefined,
  slots: Sources,
  schedule?: ResolvedLightSchedule,
) => {
  if (!room) return 0;
  const sky = lamps?.uAshfoxRoomSky.value;
  let energy =
    (room.flux * (schedule?.preExposure ?? 1)) / room.surface + (sky ? room.sky * luma(sky) : 0);
  for (const { light, entry } of slots)
    if (!entry?.source.data.room && light.visible && room.box.containsPoint(light.position))
      energy += (4 * Math.PI * light.intensity * luma(light.color)) / room.surface;
  // A Lambertian mid-grey card reflects irradiance divided by pi.
  return THREE.MathUtils.clamp(
    Math.log2(Math.PI / (energy * room.returnGain)),
    schedule?.minShift ?? 0,
    schedule?.maxShift ?? 0,
  );
};

export interface RoomPlacement {
  id: string;
  interior: RegionalInterior;
  lights?: readonly RegionalLight[];
  matrix: THREE.Matrix4;
}
type Resident = Map<string, { placement: RoomPlacement; rooms: Room[]; cursor: number }>;
const bind = (
  resident: Resident,
  placements: readonly RoomPlacement[],
  blockMeters: number,
  slots: Sources,
  still: boolean,
) => {
  const deadline = still ? Infinity : performance.now() + 2;
  const keep = new Set(placements.map((p) => p.id));
  for (const id of resident.keys()) if (!keep.has(id)) resident.delete(id);

  for (const placement of placements) {
    const { id, interior, matrix, lights } = placement;
    let binding = resident.get(id);
    if (
      !binding ||
      binding.placement.interior !== interior ||
      binding.placement.lights !== lights ||
      !binding.placement.matrix.equals(matrix)
    ) {
      binding = { placement, rooms: place(placement, blockMeters), cursor: 0 };
      resident.set(id, binding);
    }
    // Complete the receiver cells before the window backing comes off.
    while (binding.cursor < binding.rooms.length * slots.length) {
      const i = binding.cursor++;
      transfer(
        binding.rooms[Math.floor(i / slots.length)]!,
        slots[i % slots.length]!,
        i % slots.length,
      );
      if (!still && performance.now() >= deadline) return false;
    }
  }

  return true;
};

/** Capture the resident room's incident light for windows without a receiver. */
export const roomSchedule = (
  { schedule, sun }: ReturnType<typeof computeWorldStageParams>,
  lamps: LampHazeUniforms,
  color: THREE.Color,
  direction: THREE.Vector3,
): ResolvedLightSchedule => ({
  ...schedule,
  room: {
    sky: lamps.uAshfoxRoomSky.value.toArray(),
    sun: color.clone().multiplyScalar(sun.sunIntensity).toArray(),
    direction: direction.toArray(),
    bounce: lamps.uAshfoxRoomAlbedo.value.toArray(),
  },
});

export interface WindowLighting {
  fixtures: Fixtures;
  schedule?: ResolvedLightSchedule;
}

/** Mean outgoing radiance behind the glass. The incident beam lights the floor
 * and returns from the ground. The pane itself supplies the exit transmission. */
export const windowRadiance = (
  { lights = [], interior }: RegionalDesign,
  room: StructureRoomRecord,
  scale: number,
  { fixtures, schedule }: WindowLighting,
) => {
  const [a, b, c, d, e, f] = room.clear;
  const unit = scale / 16;
  const x = (d - a) * unit,
    y = (e - b) * unit,
    z = (f - c) * unit;
  const surface = 2 * (x * y + y * z + x * z);
  let floor = x * z,
    enclosure = surface - floor,
    aperture = 0;
  const openings: THREE.Vector3[] = [];
  for (const o of room.openings) {
    if (!o.transmits) continue;
    const area = o.clearArea * unit * unit;
    if (o.outward[1] < 0) floor -= area;
    else enclosure -= area;
    if (o.beyond !== 'exterior') continue;
    const clear = area * transmission(o.kind);
    aperture += clear;
    openings.push(new THREE.Vector3(...o.outward).multiplyScalar(clear));
  }
  const rho = reflectance(enclosure, floor, surface);
  const gain = rho / (1 - rho);
  const day = schedule?.room;
  const sun = new THREE.Vector3(),
    sky = new THREE.Color(),
    beam = new THREE.Color();
  if (day) {
    const [x, y, z] = day.direction;
    // Project the beam onto the floor, bounded by the incident aperture flux.
    const slope = THREE.MathUtils.clamp(y / Math.hypot(x, z), 0, 1);
    const ground = new THREE.Color().fromArray(day.bounce);
    sky
      .fromArray(day.sky)
      .multiplyScalar(aperture / Math.PI)
      .multiply(ground.clone().addScalar(1));
    beam.fromArray(day.sun).multiply(ground.addScalar(slope));
  }
  // Sample the resident bounce directly below each lamp. The isotropic
  // 4π and Lambertian 1/π cancel. Only gain minus one is indirect.
  const floorY = interior!.origin[1] + b / 16;
  const sources = lights
    .filter((lamp) => lamp.room === room.id)
    .map(({ id, position, radius, when }) => {
      const height = Math.max(0, position[1] - floorY) * scale;
      const d2 = height * height;
      const cutoff = Math.max(0, 1 - (height / radius) ** 4);
      const falloff = (cutoff * cutoff) / Math.max(d2, 0.01);
      const level = when === 'night' ? (schedule?.emissionLevel ?? 1) : 1;
      return { id, fraction: (4 * level * falloff * d2) / (surface + 4 * Math.PI * d2) };
    });
  const color = new THREE.Color(),
    tint = new THREE.Color();
  return (id: string, turn: number) => {
    color.setRGB(0, 0, 0);
    for (const source of sources) {
      const lamp = fixtures.get(id + '/' + source.id);
      if (lamp)
        color.add(
          lampChromaticity(tint.set(lamp.color)).multiplyScalar(lamp.intensity * source.fraction),
        );
    }
    color.multiplyScalar(WALL_CEILING_REFLECTANCE * (schedule?.preExposure ?? 1));
    if (day) {
      sun.fromArray(day.direction).applyAxisAngle(THREE.Object3D.DEFAULT_UP, (-turn * Math.PI) / 2);
      const projected = openings.reduce((sum, n) => sum + Math.max(0, sun.dot(n)), 0);
      color.add(
        tint
          .copy(beam)
          .multiplyScalar(projected / Math.PI)
          .add(sky)
          .multiplyScalar(1 / surface),
      );
    }
    return color.multiplyScalar(gain);
  };
};

function replaceRooms(
  binding: ReturnType<Resident['get']>,
  table: ReturnType<typeof pack> | undefined,
  interior: RegionalInterior,
  blockMeters: number,
  rooms: Room[],
  slots: Sources,
) {
  if (!binding || !table) return false;
  const start = rooms.indexOf(binding.rooms[0]!);
  if (start < 0) return false;
  const placement = { ...binding.placement, interior };
  const fresh = place(placement, blockMeters);

  let resize = false;
  for (const [i, room] of fresh.entries()) {
    const old = binding.rooms[i]!;
    room.offset = old.offset;
    room.start = old.start;
    room.capacity = old.capacity;
    room.flux = old.flux;
    resize ||= room.portals.length > room.capacity || !old.bounds.equals(room.bounds);
    for (const [key, path] of old.paths) if (path.local) room.paths.set(key, path);
    slots.forEach((slot, i) => transfer(room, slot, i));
  }
  binding.rooms = fresh;
  binding.placement = placement;
  rooms.splice(start, fresh.length, ...fresh);
  if (resize) return true;
  for (const room of binding.rooms) {
    const words = roomWords(room);
    table.data.set(words, room.offset * 4);
    table.update(room.offset * 4, words.length);
    const offset = 4 * (room.start + 1);
    table.data.set(room.masks, offset);
    table.update(offset, room.masks.length);
  }
  return false;
}

export const createRoomLight = (getSlots: () => Sources) => {
  const resident: Resident = new Map();
  let table: ReturnType<typeof pack> | undefined;
  const empty: Fixtures = new Map();
  const windows: WindowLighting = { fixtures: empty };
  let rooms: Room[] = [];
  const previous: (RankedLight | undefined)[] = [];
  let cell = 0;
  let ev = 0;
  let target = 0;
  const frame = new THREE.Matrix4();
  return {
    frame,
    setRooms(placements: readonly RoomPlacement[], blockMeters: number, still = true) {
      if (!bind(resident, placements, blockMeters, getSlots(), still)) return false;
      previous.length = 0;
      rooms = placements.flatMap(({ id }) => resident.get(id)!.rooms);
      cell = rooms.length ? 8 * blockMeters : 0;
      table?.texture.dispose();
      table = rooms.length ? pack(rooms, cell) : undefined;
      windows.fixtures = empty;
      return true;
    },
    moveLeaf(id: string, interior: RegionalInterior, blockMeters: number) {
      if (replaceRooms(resident.get(id), table, interior, blockMeters, rooms, getSlots())) {
        table!.texture.dispose();
        table = pack(rooms, cell);
        previous.length = 0;
      }
    },
    windows,
    get texture() {
      return table?.texture ?? null;
    },
    get cell() {
      return cell;
    },
    resetExposure() {
      ev = target;
    },
    get ev() {
      return ev;
    },
    update(
      root: THREE.Object3D,
      eye: THREE.Vector3,
      dt: number,
      lamps: LampHazeUniforms | undefined,
      next: Fixtures,
      schedule: ResolvedLightSchedule | undefined,
      time: number,
    ) {
      const slots = getSlots();
      if (table && (refresh(table, rooms, slots, previous) || windows.fixtures !== next))
        writeFixtures(table, rooms, next, slots);
      windows.fixtures = next;
      windows.schedule = schedule;
      frame.copy(root.matrixWorld).invert();
      if (lamps) {
        lamps.uAshfoxRoomLight.value.set(schedule?.preExposure ?? 1, time);
        lamps.uAshfoxLampFrame.value = frame;
        lamps.uAshfoxRooms.value = table?.texture ?? null;
        lamps.uAshfoxRoomCell.value = cell;
      }
      const room = rooms.find((r) => insideRoom(r, eye));
      target = meter(room, lamps, slots, schedule);
      if (dt > 0) ev = THREE.MathUtils.damp(ev, target, target > ev ? 2 : 4, dt);
      else if (dt === 0) ev = target;
      if (Math.abs(ev - target) < 1e-4) ev = target;
    },
    dispose() {
      table?.texture.dispose();
      resident.clear();
    },
  };
};
