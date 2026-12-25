/** Regional aperture geometry in the root frame, shared by the native light loops. */
import * as THREE from 'three';
import type { LampHazeUniforms } from './lampHaze';
import type { Box16, RegionalInterior, RoomOpeningRecord } from '../../spec/regionalIndex';

// Two air/glass interfaces at normal incidence, using glTF's default glass IOR.
const ior = 1.5;
const pane = (1 - ((ior - 1) / (ior + 1)) ** 2) ** 2;

interface Portal {
  transmission: number;
  box: THREE.Box3;
  normal: THREE.Vector3;
  area: number;
  next?: Room;
}

interface Room {
  box: THREE.Box3;
  portals: Portal[];
  solids: THREE.Box3[];
  offset: number;
  sky: number;
  surface: number;
  returnGain: number;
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

const place = ({ rooms, origin }: RegionalInterior, matrix: THREE.Matrix4) => {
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
  for (const r of rooms)
    byId.set(r.id, {
      box: moved(r.clear),
      solids: r.occluders.map(moved),
      portals: [],
      offset: 0,
      sky: 0,
      surface: 0,
      returnGain: 1,
    });
  for (const r of rooms) {
    const room = byId.get(r.id)!;
    for (const op of r.openings) {
      if (!op.transmits) continue;
      const normal = new THREE.Vector3(...op.outward).transformDirection(matrix);
      const next = byId.get(op.beyond);
      const parts = panes(op).map((b) => b.applyMatrix4(frame));
      const total = parts.reduce((sum, b) => sum + area(b, normal), 0);
      const transmission = Math.min(1, (op.clearArea * matrix.elements[5] ** 2) / (256 * total));
      for (const box of parts) {
        const portal = {
          box,
          transmission: op.kind === 'window' ? pane : 1,
          normal,
          area: area(box, normal) * transmission,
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
  placed.forEach(measureRoom);
  return placed;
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
  const retained =
    (enclosure * WALL_CEILING_REFLECTANCE + floor * FLOOR_REFLECTANCE) / room.surface;
  room.returnGain = 1 / (1 - retained);
};

// Each texel is a vec4. The first row indexes eight-block ground cells by
// hash. Exact bounds reject collisions and distinguish the floors of a house.
const pack = (rooms: Room[], cell: number) => {
  const buckets = Array.from({ length: 256 }, () => new Set<Room>());
  let at = 256;
  for (const r of rooms) {
    r.offset = at;
    at += 3 + 3 * r.portals.length + 2 * r.solids.length;
    for (let x = Math.floor(r.box.min.x / cell); x <= Math.floor(r.box.max.x / cell); x++)
      for (let z = Math.floor(r.box.min.z / cell); z <= Math.floor(r.box.max.z / cell); z++)
        buckets[(x + 31 * z) & 255]!.add(r);
  }
  const values = new Array<number>(256 * 4).fill(0);
  const push = (v: THREE.Vector3, w: number) => values.push(v.x, v.y, v.z, w);
  for (const r of rooms) {
    const end = r.offset + 3 + 3 * r.portals.length;
    push(r.box.min, end);
    push(r.box.max, end + 2 * r.solids.length);
    values.push(r.surface, r.returnGain, 0, 0);
    for (const p of r.portals) {
      push(p.box.min, p.next?.offset ?? 0);
      push(p.box.max, p.next?.sky ?? p.transmission);
      push(p.normal, p.area);
    }
    for (const b of r.solids) {
      push(b.min, 0);
      push(b.max, 0);
    }
  }
  buckets.forEach((bucket, i) => {
    values[4 * i] = values.length / 4;
    for (const r of bucket) values.push(r.offset, 0, 0, 0);
    values[4 * i + 1] = values.length / 4;
  });
  const rows = Math.ceil(values.length / 1024);
  const data = new Float32Array(rows * 1024);
  data.set(values);
  const texture = new THREE.DataTexture(data, 256, rows, THREE.RGBAFormat, THREE.FloatType);
  texture.needsUpdate = true;
  return texture;
};

type Sources = readonly { light: THREE.PointLight }[];
const luma = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

// Average flux per wall area, metered before exposure. A still samples the
// settled value. A moving eye adapts more slowly to the dark than to the sun.
const meter = (room: Room | undefined, sky: THREE.Color | undefined, slots: Sources) => {
  if (!room) return 0;
  let energy = sky ? room.sky * luma(sky) : 0;
  for (const { light } of slots)
    if (light.visible && room.box.containsPoint(light.position))
      energy += (4 * Math.PI * light.intensity * luma(light.color)) / room.surface;
  // A Lambertian mid-grey card reflects irradiance divided by pi.
  return THREE.MathUtils.clamp(Math.log2(Math.PI / (energy * room.returnGain)), 0, 4);
};

export const createRoomLight = () => {
  let rooms: Room[] = [];
  let texture: THREE.DataTexture | null = null;
  let cell = 0;
  let ev = 0;
  const frame = new THREE.Matrix4();
  return {
    frame,
    setRooms(
      placements: readonly {
        interior: RegionalInterior;
        matrix: THREE.Matrix4;
      }[],
      blockMeters: number,
    ) {
      rooms = placements.flatMap(({ interior, matrix }) => place(interior, matrix));
      cell = rooms.length ? 8 * blockMeters : 0;
      texture?.dispose();
      texture = rooms.length ? pack(rooms, cell) : null;
    },
    get texture() {
      return texture;
    },
    get cell() {
      return cell;
    },
    get ev() {
      return ev;
    },
    update(
      root: THREE.Object3D,
      eye: THREE.Vector3,
      dt: number,
      lamps: LampHazeUniforms | undefined,
      slots: Sources,
    ) {
      frame.copy(root.matrixWorld).invert();
      if (lamps) {
        lamps.uAshfoxLampFrame.value = frame;
        lamps.uAshfoxRooms.value = texture;
        lamps.uAshfoxRoomCell.value = cell;
      }
      const room = rooms.find((r) => r.box.containsPoint(eye));
      const target = meter(room, lamps?.uAshfoxRoomSky.value, slots);
      if (dt > 0) ev = THREE.MathUtils.damp(ev, target, target > ev ? 2 : 4, dt);
      else if (dt === 0) ev = target;
      if (Math.abs(ev - target) < 1e-4) ev = target;
    },
    dispose() {
      texture?.dispose();
    },
  };
};
