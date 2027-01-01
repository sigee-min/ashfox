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
  RegionalTarget,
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
  fixtures: Map<string, THREE.Box3 | undefined>;
  flux: number;
  daylight: number;
  box: THREE.Box3;
  portals: Portal[];
  solids: THREE.Box3[];
  runs: { box: THREE.Box3; skip: number }[];
  partials: THREE.Box3[];
  recesses: THREE.Box3[];
  treadStart: number;
  bounds: THREE.Box3;
  offset: number;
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

/** The same target owns its voxel in point shadows and in room partitions. */
export function fixtureVoxel(
  member: RegionalLight['members'][number],
  targets?: readonly RegionalTarget[],
) {
  if (!targets?.[member.target]?.exclude.length || !/^light_-?\d+_-?\d+_-?\d+$/.test(member.id))
    return;
  return member.id.slice(6).split('_').map(Number);
}

function fixtureBounds(
  light: RegionalLight,
  targets: RoomPlacement['targets'],
  moved: (box: Box16) => THREE.Box3,
) {
  const lead = light.members?.find((m) => m.id === light.id);
  const cell = lead && fixtureVoxel(lead, targets);
  if (!cell) return;
  const [x, y, z] = cell.map((n) => n * 16);
  return moved([x!, y!, z!, x! + 16, y! + 16, z! + 16]);
}

const place = (
  { id, interior: { rooms, origin }, lights, targets, matrix }: RoomPlacement,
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
      fixtures: new Map(),
      flux: 0,
      daylight: 0,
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
    if (!light.room) continue;
    const owner = fixtureBounds(light, targets, moved);
    byId.get(light.room)?.fixtures.set(id + '/' + light.id, owner);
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

// Build shared skip ranges bottom-up. Clear rays can now pass their lamp's
// own cell, so a missed band must also skip its descendants in a large hall.
const indexSolids = ({ solids, treadStart, runs }: Room) => {
  const append = (first: number, end: number, flight = false): THREE.Box3 => {
    const node = { box: new THREE.Box3(), skip: 0 };
    const grouped = end - first > 8;
    if (grouped || flight) runs.push(node);
    const start = runs.length;
    const size = Math.ceil((end - first) / 4);
    if (grouped) {
      for (let i = first; i < end; i += size) node.box.union(append(i, Math.min(i + size, end)));
    } else {
      for (let i = first; i < end; i++) {
        const box = solids[i]!;
        runs.push({ box, skip: 0 });
        node.box.union(box);
      }
    }
    node.skip = flight ? start - runs.length : runs.length - start;
    return node.box;
  };
  append(0, treadStart);
  if (treadStart === solids.length) return;
  // Upper and lower faces of the same flight can arrive in separate runs.
  const treads = solids.slice(treadStart).sort((a, b) => a.min.y - b.min.y);
  solids = solids.slice(0, treadStart).concat(treads);
  append(treadStart, solids.length, true);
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

function writeRoom(data: Float32Array, r: Room) {
  r.daylight = 0;
  let at = r.offset * 4;
  const push = (v: THREE.Vector3, w: number) => {
    v.toArray(data, at);
    data[at + 3] = w;
    at += 4;
  };
  const end = r.offset + 4 + 4 * r.portals.length;
  push(r.box.min, end);
  push(r.box.max, end + 2 * r.runs.length);
  data.set([r.surface, r.returnGain, r.start, pane], at);
  data.set([r.bounds.min.x, r.bounds.min.z, r.bounds.max.x, r.bounds.max.z], at + 4);
  at += 8;
  for (const p of r.portals) {
    // A positive address links rooms. Exterior panes store the signed split.
    push(p.box.min, p.next?.offset ?? -p.split);
    push(p.box.max, p.next?.sky ?? p.transmission);
    push(p.normal, p.area);
    at += 4; // Incident flux, refreshed with the light schedule.
  }
  for (const { box, skip } of r.runs) {
    push(box.min, 2 * skip);
    push(box.max, 0);
  }
  for (const b of r.recesses) {
    push(b.min, 0);
    push(b.max, 0);
  }

  r.grid.toArray(data, r.start * 4);
  const start = 4 * (r.start + 1);
  data.set(r.masks, start);
  r.masks = data.subarray(start, start + r.masks.length);
}

// Each texel is a vec4. The first row indexes eight-block ground cells by
// hash. Exact bounds reject collisions and distinguish the floors of a house.
const pack = (rooms: Room[], cell: number) => {
  const buckets = Array.from({ length: 256 }, () => new Set<Room>());
  // One cell per native slot, indexed by the same 32 bits as the receiver masks.
  let at = 256 + 32;
  for (const r of rooms) {
    r.offset = at;
    at += 4 + 4 * r.portals.length + 2 * (r.runs.length + r.recesses.length);
    for (let x = Math.floor(r.bounds.min.x / cell); x <= Math.floor(r.bounds.max.x / cell); x++)
      for (let z = Math.floor(r.bounds.min.z / cell); z <= Math.floor(r.bounds.max.z / cell); z++)
        buckets[(x + 31 * z) & 255]!.add(r);
  }
  let count = buckets.reduce((n, bucket) => n + bucket.size, at);
  for (const r of rooms) {
    r.start = count + 3 * r.fixtures.size;
    count = r.start + 1 + r.masks.length / 4;
  }
  const rows = Math.ceil(count / 256);
  const data = new Float32Array(rows * 1024);
  for (const r of rooms) writeRoom(data, r);

  // Reject the whole column or a single floor before fetching room geometry.
  buckets.forEach((bucket, i) => {
    if (!bucket.size) return;
    const start = at;
    let low = Infinity,
      high = -Infinity;
    for (const r of bucket) {
      low = Math.min(low, r.bounds.min.y);
      high = Math.max(high, r.bounds.max.y);
      data.set([r.offset, r.recesses.length, r.bounds.min.y, r.bounds.max.y], 4 * at++);
    }
    data.set([start, at, low, high], 4 * i);
  });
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
  return { texture, data, update, daylight: undefined as ResolvedLightSchedule['room'] };
};

type Sources = readonly {
  light: THREE.PointLight;
  entry?: RankedLight;
}[];

// Both faces of an opening must be clear. Trace back from a receiver cell
// along the segment to the source, without allocating a ray per cell.
const blocked = (room: Room, p: THREE.Vector3, d: THREE.Vector3, end: number) => {
  for (const { min, max } of room.solids) {
    const x = (min.x - p.x) / d.x,
      y = (min.y - p.y) / d.y,
      z = (min.z - p.z) / d.z;
    const a = (max.x - p.x) / d.x,
      b = (max.y - p.y) / d.y,
      c = (max.z - p.z) / d.z;
    if (
      Math.max(0, Math.min(x, a), Math.min(y, b), Math.min(z, c)) <
      Math.min(end, Math.max(x, a), Math.max(y, b), Math.max(z, c))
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

const visibility = (
  room: Room,
  p: THREE.Vector3,
  d: THREE.Vector3,
  local: boolean,
  end: number,
): number => {
  for (let hop = 0; hop < 4; hop++) {
    if (blocked(room, p, d, end)) return 0;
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

// Stop at the near face of the owned cell, even if the solid extends farther.
function fixtureEntry(owner: THREE.Box3 | undefined, p: THREE.Vector3, d: THREE.Vector3) {
  if (!owner) return 1;
  const { min, max } = owner;
  const near = (a: number, b: number, x: number, v: number) =>
    v === 0 ? 0 : ((v > 0 ? a : b) - x) / v;
  return Math.max(
    0,
    near(min.x, max.x, p.x, d.x),
    near(min.y, max.y, p.y, d.y),
    near(min.z, max.z, p.z, d.z),
  );
}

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
  const cell = room.fixtures.get(entry.source.data.id);
  const owner = local && cell?.containsPoint(position) ? cell : undefined;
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
        const end = fixtureEntry(owner, pos, delta);
        const value = visibility(room, pos, delta, local, end);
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
      if (transfer(room, slot, i)) table.update(4 * (room.start + 1), room.masks.length);
  }
  previous.length = slots.length;
  return changed;
};
const luma = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

export function lampChromaticity(color: THREE.Color) {
  const y = luma(color);
  return y > 0 ? color.multiplyScalar(1 / y) : color;
}

// The meter and the fragment shader consume the same transmitted flux.
const writeDaylight = (
  table: ReturnType<typeof pack>,
  rooms: Room[],
  day: ResolvedLightSchedule['room'],
) => {
  if (table.daylight === day) return;
  table.daylight = day;
  const sky = new THREE.Color(0),
    beam = new THREE.Color(0),
    power = new THREE.Color();
  const sun = new THREE.Vector3();
  if (day) {
    sky.fromArray(day.sky);
    beam.fromArray(day.sun);
    sun.fromArray(day.direction);
  }
  for (const room of rooms) {
    room.daylight = 0;
    const start = (room.offset + 4) * 4;
    let at = start;
    for (const p of room.portals) {
      const cosine = p.next ? 0 : Math.max(0, p.normal.dot(sun));
      power
        .copy(beam)
        .multiplyScalar(cosine)
        .add(sky)
        .multiplyScalar(table.data[at + 7]! * p.area);
      power.toArray(table.data, at + 12);
      room.daylight += luma(power);
      at += 16;
    }
    if (at > start) table.update(start, at - start);
  }
};

// Enclosed sources belong to the receiver, independent of the camera's point
// budget. Three texels per source immediately precede the receiver grid.
type Fixtures = ReadonlyMap<string, AshfoxWorldNightLight>;
const writeFixtures = (
  table: ReturnType<typeof pack>,
  rooms: Room[],
  fixtures: Fixtures,
  slots: Sources,
) => {
  const { data } = table;
  const power = new THREE.Color();
  const center = new THREE.Vector3();
  const writeCell = (at: number, owner?: THREE.Box3) => {
    if (owner) owner.getCenter(center).toArray(data, at);
    data[at + 3] = owner ? (owner.max.x - owner.min.x) * 0.5 : 0;
  };
  data.fill(0, 4 * 256, 4 * (256 + slots.length));
  for (const room of rooms) {
    let count = 0;
    room.flux = 0;
    for (const [id, owner] of room.fixtures) {
      const source = fixtures.get(id);
      if (!source) continue;
      // Meter nominal power once, independent of flicker and point-slot ownership.
      lampChromaticity(power.set(source.color)).multiplyScalar(source.intensity);
      room.flux += 4 * Math.PI * luma(power);
      const slot = slots.findIndex((s) => s.entry?.source.data.id === id);
      if (slot >= 0) {
        writeCell((256 + slot) * 4, owner);
        continue;
      }
      const at = (room.start - 3 * ++count) * 4;
      writeCell(at + 8, owner);
      data.set(source.position, at);
      data[at + 3] = source.radius;
      power.toArray(data, at + 4);
      data[at + 7] = source.flicker ?? 0;
    }
    data[room.start * 4 + 3] = count;
    table.update(4 * (room.start - 3 * count), 12 * count + 4);
  }
  if (slots.length) table.update(4 * 256, 4 * slots.length);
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
const incidentAt = (eye: THREE.Vector3, slots: Sources) => {
  let energy = 0;
  for (const { light } of slots) {
    if (!light.visible || !light.intensity) continue;
    const d2 = eye.distanceToSquared(light.position);
    const range2 = light.distance ** 2;
    if (d2 >= range2) continue;
    energy +=
      (light.intensity * luma(light.color) * (1 - (d2 / range2) ** 2) ** 2) / Math.max(0.01, d2);
  }
  return energy;
};

interface EyeField {
  openness: number;
  floor: number;
  sky: number;
  lit: { sky: number; block: number };
  rain: number;
  reset: boolean;
}

const meter = (
  room: Room | undefined,
  slots: Sources,
  eye: THREE.Vector3,
  field: EyeField | undefined,
  schedule?: ResolvedLightSchedule,
) => {
  if (!schedule || (!room && (!field || (field.rain && field.sky >= 1)))) return;
  const floor = field && !field.rain ? field.floor : undefined;
  let energy: number;
  if (room) {
    energy = room.flux + room.daylight;
    for (const { light, entry } of slots)
      if (!entry?.source.data.room && light.visible && room.box.containsPoint(light.position))
        energy += 4 * Math.PI * light.intensity * luma(light.color);
    energy *= room.returnGain / room.surface;
  } else {
    energy = incidentAt(eye, slots) + (schedule.room?.horizontalLux ?? 0) * field!.lit.sky;
    energy += 1.2 * Math.PI * field!.lit.block;
  }
  const max = floor === undefined ? schedule.maxShift : schedule.stageEv - floor;
  const shift = THREE.MathUtils.clamp(
    schedule.stageEv + Math.log2((1.2 * Math.PI) / energy),
    schedule.minShift,
    max,
  );
  // Blend meter readings in EV. Open air keeps the stage exposure.
  return room ? shift : shift * (1 - field!.openness);
};

export interface RoomPlacement {
  id: string;
  interior: RegionalInterior;
  lights?: readonly RegionalLight[];
  targets?: readonly RegionalTarget[];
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
      binding.placement.targets !== placement.targets ||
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
  { schedule, sun, hemiIntensity }: ReturnType<typeof computeWorldStageParams>,
  lamps: LampHazeUniforms,
  color: THREE.Color,
  direction: THREE.Vector3,
): ResolvedLightSchedule => ({
  ...schedule,
  room: {
    horizontalLux: hemiIntensity + sun.sunIntensity * Math.max(0, direction.y),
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
    .map(({ id, position, radius }) => {
      const height = Math.max(0, position[1] - floorY) * scale;
      const d2 = height * height;
      const cutoff = Math.max(0, 1 - (height / radius) ** 4);
      const falloff = (cutoff * cutoff) / Math.max(d2, 0.01);
      return {
        id,
        fraction: (4 * falloff * d2) / (surface + 4 * Math.PI * d2),
      };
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
    color.multiplyScalar(WALL_CEILING_REFLECTANCE);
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

function adaptView(ev: number, target: number, dt: number, reset?: boolean) {
  if (reset || dt === 0) return target;
  if (dt > 0) ev = THREE.MathUtils.damp(ev, target, target > ev ? 2 : 4, dt);
  return Math.abs(ev - target) < 1e-4 ? target : ev;
}

export const createRoomLight = (
  getSlots: () => Sources,
  environment?: () => EyeField | undefined,
) => {
  const resident: Resident = new Map();
  let table: ReturnType<typeof pack> | undefined;
  const empty: Fixtures = new Map();
  const windows: WindowLighting = { fixtures: empty };
  let rooms: Room[] = [];
  const previous: (RankedLight | undefined)[] = [];
  let cell = 0;
  let meteredRoom: Room | boolean = false;
  const views = new WeakMap<THREE.Camera, { ev: number; target: number }>();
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
    windows,
    get texture() {
      return table?.texture ?? null;
    },
    get cell() {
      return cell;
    },
    get meteredRoom(): object | boolean {
      return meteredRoom;
    },
    shift(camera: THREE.Camera, cut = false) {
      const view = views.get(camera);
      if (!view) return 0;
      if (cut) view.ev = view.target;
      return view.ev;
    },
    update(
      root: THREE.Object3D,
      camera: THREE.Camera,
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
      if (table) writeDaylight(table, rooms, schedule?.room);
      windows.fixtures = next;
      windows.schedule = schedule;
      frame.copy(root.matrixWorld).invert();
      if (lamps) {
        lamps.uAshfoxRoomTime.value = time;
        lamps.uAshfoxLampFrame.value = frame;
        lamps.uAshfoxRooms.value = table?.texture ?? null;
        lamps.uAshfoxRoomCell.value = cell;
      }
      const room = rooms.find((r) => insideRoom(r, eye));
      const field = environment?.();
      const reading = meter(room, slots, eye, field, schedule);
      meteredRoom = room ?? reading !== undefined;
      const target = reading ?? 0;
      const view = views.get(camera);
      if (view) {
        view.target = target;
        view.ev = adaptView(view.ev, target, dt, field?.reset);
      } else views.set(camera, { ev: target, target });
    },
    dispose() {
      table?.texture.dispose();
      resident.clear();
    },
  };
};
