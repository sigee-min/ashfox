/**
 * Pure reader and reference queries. All positions and travel are world metres, +Y up.
 * A snapshot borrows one committed RegionalRevision throughout a step. Rebase by
 * subtracting the same origin from placements and probes before applying local frames.
 * Geometry is closed, two-sided, including tangency, start and end. No one-sided
 * triangles or render LODs participate. A sphere is a capsule with a zero axis.
 *
 * Read the finest tile's spatial range and each referenced spatial.json with
 * readSpatial. Index spatialLeaf by regionalChunkKey. On RegionalEdits commit,
 * discard the before ranges of each RegionalDirty and load after.spatial and
 * after.placements together. Never mix instances from different generations.
 *
 * Spawn readiness uses querySpatial(snapshot, { origin, probe: capsule, limit,
 * path: { kind: 'ground', travel: drop } }) for support and a second call with
 * path: { kind: 'cast', direction, travel } for the accepted control movement.
 * A camera casts the same way with probe: { kind: 'capsule', axis: [0,0,0],
 * radius } and layers: ['terrain','bridge','structure','door','model'].
 * Only miss certifies free space. The host chooses permitted support contacts.
 * The shared well-conditioned metre fixtures allow 1e-10 m distance error.
 * Plane and direction classification use 1e-12 in f64. Rebase large coordinates
 * before precision approaches the smallest feature or gap.
 */
import { regionalChunkKey } from './regionalIndex.ts';
import type { GameSolid, GameSpace } from './gameNested.ts';
import type {
  Box16,
  RegionalArchetype,
  RegionalPlacement,
  RegionalRevision,
} from './regionalIndex.ts';

type Vec3 = readonly [number, number, number];
type Bounds = { readonly min: Vec3; readonly max: Vec3 };
type Layer = 'terrain' | 'bridge' | 'structure' | 'door' | 'model' | 'water' | 'trigger';
/** Local sixteenths, including fractional details. Surface is a material or terrain array layer.
 * Water uses the column water kind. A frame names a door hinge or a rotated fixture. */
export type SpatialBox = readonly [Layer, string | number, ...Box16, string?];
type Frame = { readonly pos: Vec3; readonly basis: readonly [Vec3, Vec3, Vec3] };
export interface SpatialBody {
  readonly ports: readonly {
    readonly id: string;
    readonly position: Vec3;
    readonly schema: string;
    readonly normal: string;
  }[];
  readonly boxes: readonly SpatialBox[];
  /** Frame translations in metres. For boxes the frame origin is their pivot. */
  readonly frames: Readonly<Record<string, Frame>>;
  readonly solids: readonly GameSolid[];
  readonly sockets: readonly GameSpace[];
}
const axes = [0, 1, 2] as const;
const zero: Vec3 = [0, 0, 0];
const finite = (v: Vec3) =>
  Array.isArray(v) && v.length === 3 && axes.every((i) => Number.isFinite(v[i]));
const ordered = (a: Vec3, b: Vec3) => finite(a) && finite(b) && axes.every((i) => a[i] < b[i]);
const layers: readonly Layer[] = [
  'terrain',
  'bridge',
  'structure',
  'door',
  'model',
  'water',
  'trigger',
];
function validBox(b: SpatialBox) {
  const [layer, surface, x, y, z, u, v, w, frame] = b;
  return (
    (b.length === 8 || b.length === 9) &&
    layers.includes(layer) &&
    (typeof surface === 'string' ? !!surface : Number.isSafeInteger(surface)) &&
    ordered([x, y, z], [u, v, w]) &&
    (frame === undefined || typeof frame === 'string')
  );
}
export function readSpatial(bytes: Uint8Array): SpatialBody {
  const body: SpatialBody = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const has = (key: string) => Object.hasOwn(body.frames, key);
  if (
    !body.ports.every((p) => finite(p.position) && !!p.id && !!p.schema) ||
    !body.boxes.every((b) => validBox(b) && (b[8] === undefined || has(b[8]))) ||
    !Object.values(body.frames).every(
      (f) => finite(f.pos) && f.basis.length === 3 && f.basis.every(finite),
    ) ||
    !body.solids.every(
      (s) =>
        has(s.bone) &&
        (s.shape === 'box'
          ? ordered(s.min, s.max)
          : s.shape === 'convex' && s.vertices.length >= 4 && s.vertices.every(finite)),
    ) ||
    !body.sockets.every((s) => has(s.bone) && finite(s.origin))
  )
    throw new Error('Invalid spatial body');
  return body;
}

/** Add two 3D vectors component-wise. */
const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/** Subtract two 3D vectors component-wise (`a - b`). */
const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** Scale a 3D vector by a scalar factor. */
const scale3 = (v: Vec3, scalar: number): Vec3 => [v[0] * scalar, v[1] * scalar, v[2] * scalar];

/** Compute `a + b * scalar` component-wise. */
const addScaled3 = (a: Vec3, b: Vec3, scalar: number): Vec3 => [
  a[0] + b[0] * scalar,
  a[1] + b[1] * scalar,
  a[2] + b[2] * scalar,
];

/** Compute the Euclidean dot product of two 3D vectors. */
const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Compute the right-handed cross product of two 3D vectors. */
const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** Compute the Euclidean length of a 3D vector. */
const length3 = (v: Vec3): number => Math.hypot(v[0], v[1], v[2]);

/** Normalize a 3D vector, returning `fallback` when shorter than `eps`. */
const normalize3 = (v: Vec3, eps = 1e-6, fallback: Vec3 = [1, 0, 0]): Vec3 => {
  const length = length3(v);
  return length > eps ? [v[0] / length, v[1] / length, v[2] / length] : fallback;
};
// The moving centre starts at zero. Keep the original solid witness through
// Minkowski expansion so a swept box reports a point on the actual solid.
interface Vertex {
  readonly p: Vec3;
  readonly witness: Vec3;
}
interface Contact {
  readonly distance: number;
  readonly normal: Vec3;
  readonly point: Vec3;
}
interface Cast {
  readonly direction: Vec3;
  readonly travel: number;
  readonly radius: number;
}

const roundoff = 1e-12;

const blend = (a: Vertex, b: Vertex, t: number): Vertex => ({
  p: addScaled3(a.p, sub3(b.p, a.p), t),
  witness: addScaled3(a.witness, sub3(b.witness, a.witness), t),
});

// Solve for first entry into a sphere or infinite cylinder in the
// perpendicular subspace. Closest approach avoids subtracting squared ranges.
function roundedEntry(offset: Vec3, velocity: Vec3, cast: Cast) {
  if (length3(offset) <= cast.radius) return 0;
  const speed2 = dot3(velocity, velocity);
  if (!speed2) return;
  const closest = dot3(offset, velocity) / speed2;
  if (closest < 0) return;
  const separation = length3(addScaled3(offset, velocity, -closest));
  if (separation > cast.radius) return;
  const t = closest - Math.sqrt(((cast.radius - separation) * (cast.radius + separation)) / speed2);
  return Math.max(0, t);
}

function roundedContact(a: Vertex, b: Vertex, cast: Cast) {
  const edge = sub3(b.p, a.p);
  const squared = dot3(edge, edge);
  const project = (v: Vec3) => (squared ? dot3(v, edge) / squared : 0);
  const reject = (v: Vec3) => addScaled3(v, edge, -project(v));
  const distance = roundedEntry(reject(a.p), reject(cast.direction), cast);
  if (distance === undefined || distance > cast.travel) return;
  const center = scale3(cast.direction, distance);
  const u = project(sub3(center, a.p));
  if (u < 0 || u > 1) return;
  const vertex = blend(a, b, u);
  return {
    depth: length3(vertex.p),
    distance,
    normal: normalize3(sub3(center, vertex.p), 0),
    point: vertex.witness,
  };
}

function supportNormal(vertices: readonly Vertex[], a: Vec3, cross: Vec3) {
  if (!length3(cross)) return;
  const n = normalize3(cross, 0);
  let positive = false,
    negative = false;
  for (const v of vertices) {
    const side = dot3(n, sub3(v.p, a));
    if (side > roundoff) positive = true;
    if (side < -roundoff) negative = true;
    if (positive && negative) return;
  }
  if (positive !== negative) return positive ? scale3(n, -1) : n;
}

function facePoint(a: Vertex, b: Vertex, c: Vertex, cross: Vec3, p: Vec3) {
  const delta = sub3(p, a.p);
  const squared = dot3(cross, cross);
  const u = dot3(cross3(delta, sub3(c.p, a.p)), cross) / squared;
  const v = dot3(cross3(sub3(b.p, a.p), delta), cross) / squared;
  if (u < -roundoff || v < -roundoff || u + v > 1 + roundoff) return;
  return addScaled3(blend(a, b, u).witness, sub3(c.witness, a.witness), v);
}

function faceContact(a: Vertex, b: Vertex, c: Vertex, vertices: readonly Vertex[], cast: Cast) {
  const cross = cross3(sub3(b.p, a.p), sub3(c.p, a.p));
  const normal = supportNormal(vertices, a.p, cross);
  if (!normal) return;
  const depth = dot3(normal, a.p);
  const speed = -dot3(normal, cast.direction);
  const gap = -depth - cast.radius;
  if (gap > 0 && speed <= 0) return { depth, separated: true };
  const distance = gap > 0 ? gap / speed : 0;
  if (distance > cast.travel) return { depth, separated: true };
  const center = scale3(cast.direction, distance);
  const projected = addScaled3(center, normal, depth - dot3(normal, center));
  const point = facePoint(a, b, c, cross, projected);
  return { depth, contact: point ? { normal, distance, point } : undefined };
}

const compareNormal = (a: Vec3, b: Vec3) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// A closed convex hull dilated by a ball consists of shifted faces,
// edge cylinders and vertex spheres. Interior chords cannot precede entry.
// Exhaustive support triples are intentional here, independent of SDK BVHs.
function castHull(points: readonly Vec3[], offsets: readonly Vec3[], cast: Cast) {
  const vertices = points.flatMap((witness) =>
    offsets.map((offset) => ({ p: add3(witness, offset), witness })),
  );
  let best: Contact | undefined;
  let nearest = Infinity;
  const supports = Array.from(faces(vertices, cast));
  // No barycentric tolerance can bridge a strictly separating plane.
  if (supports.some((face) => face.separated)) return;
  const inside = supports.every((face) => face.depth >= 0);
  function consider(hit: Contact | undefined, depth: number) {
    if (!hit) return;
    const rank = hit.distance === 0 ? depth : 0;
    if (
      best &&
      (hit.distance - best.distance || rank - nearest || compareNormal(hit.normal, best.normal)) >=
        0
    )
      return;
    best = hit;
    nearest = rank;
  }
  for (const face of supports) {
    if (!inside && face.depth >= 0) continue;
    consider(face.contact, Math.abs(face.depth));
  }
  if (!inside && cast.radius > 0) {
    for (const [i, a] of vertices.entries()) {
      for (let j = i; j < vertices.length; j++) {
        const hit = roundedContact(a, vertices[j]!, cast);
        if (hit) consider(hit, hit.depth);
      }
    }
  }
  return best;
}

function* faces(vertices: readonly Vertex[], cast: Cast) {
  for (const [i, a] of vertices.entries()) {
    for (let j = i + 1; j < vertices.length; j++) {
      for (let k = j + 1; k < vertices.length; k++) {
        const face = faceContact(a, vertices[j]!, vertices[k]!, vertices, cast);
        if (face) yield face;
      }
    }
  }
}
type Probe =
  | { readonly kind: 'point' }
  | { readonly kind: 'box'; readonly half: Vec3 }
  | { readonly kind: 'capsule'; readonly axis: Vec3; readonly radius: number };
type Path =
  | { readonly kind: 'overlap' }
  | { readonly kind: 'ground'; readonly travel: number }
  | { readonly kind: 'cast'; readonly travel: number; readonly direction: Vec3 };
export interface SpatialQuery {
  readonly origin: Vec3;
  readonly probe: Probe;
  readonly path: Path;
  readonly limit: number;
  readonly layers?: readonly Layer[];
  readonly exclude?: string;
}
const down: Vec3 = [0, -1, 0];
function corners(min: Vec3, max: Vec3): Vec3[] {
  return Array.from({ length: 8 }, (_, i) => [
    (i & 1 ? max : min)[0],
    (i & 2 ? max : min)[1],
    (i & 4 ? max : min)[2],
  ]);
}

function probeGeometry(probe: Probe) {
  switch (probe.kind) {
    case 'point':
      return { offsets: [zero], radius: 0, extent: zero };
    case 'box':
      if (!finite(probe.half) || probe.half.some((x) => x <= 0)) return;
      return {
        offsets: corners(scale3(probe.half, -1), probe.half),
        radius: 0,
        extent: probe.half,
      };
    case 'capsule': {
      const { axis, radius } = probe;
      if (!finite(axis) || !Number.isFinite(radius) || radius <= 0) return;
      const extent: Vec3 = [
        Math.abs(axis[0]) + radius,
        Math.abs(axis[1]) + radius,
        Math.abs(axis[2]) + radius,
      ];
      return {
        offsets: axis.every((v) => v === 0) ? [zero] : [axis, scale3(axis, -1)],
        radius,
        extent,
      };
    }
  }
}

function prepare({ origin, probe, path, limit }: SpatialQuery) {
  if (!['overlap', 'ground', 'cast'].includes(path.kind)) return;
  const shape = probeGeometry(probe);
  if (!shape || !finite(origin) || !Number.isSafeInteger(limit) || limit <= 0) return;
  const direction = path.kind === 'cast' ? path.direction : down;
  const travel = path.kind === 'overlap' ? 0 : path.travel;
  if (
    !Number.isFinite(travel) ||
    travel < 0 ||
    !finite(direction) ||
    Math.abs(length3(direction) - 1) > 1e-12
  )
    return;
  const end = addScaled3(origin, direction, travel);
  const min: Vec3 = [
    Math.min(origin[0], end[0]),
    Math.min(origin[1], end[1]),
    Math.min(origin[2], end[2]),
  ];
  const max: Vec3 = [
    Math.max(origin[0], end[0]),
    Math.max(origin[1], end[1]),
    Math.max(origin[2], end[2]),
  ];
  const bounds = { min: sub3(min, shape.extent), max: add3(max, shape.extent) };
  if (!finite(bounds.min) || !finite(bounds.max)) return;
  return { ...shape, direction, travel, bounds };
}

/** Frame columns map local metres into world metres, including nonuniform scale.
 * Supply the sampled world frame for a moving bone or hinge, in the same step as
 * its socket and velocity. A static instance uses its rest frames. */
export interface SpatialInstance {
  readonly id: string;
  readonly body: SpatialBody;
  readonly root: Frame;
  readonly poses?: ReadonlyMap<string, Frame>;
  readonly velocityAt?: (frame: string | undefined, point: Vec3) => Vec3;
  readonly interior?: RegionalArchetype['interior'];
  readonly anchor?: Frame;
}
export interface SpatialSnapshot {
  readonly revision: RegionalRevision;
  readonly blockMeters: number;
  readonly tileBlocks: number;
  /** Including every instance intersecting the leaf. Undefined means incomplete. */
  readonly chunk: (key: string) => readonly SpatialInstance[] | undefined;
}
type Hit = Contact & {
  readonly id: string;
  readonly entity: string;
  readonly frame?: string;
  readonly layer: Layer;
  readonly surface: string | number;
  readonly fraction: number;
  readonly startOverlap: boolean;
  readonly velocity: Vec3;
};
interface Result {
  readonly revision: RegionalRevision;
  readonly status: 'invalid' | 'unknown' | 'miss' | 'hit' | 'truncated';
  readonly hits: readonly Hit[];
}

const linear = ({ basis: [x, y, z] }: Frame, v: Vec3) =>
  addScaled3(addScaled3(scale3(x, v[0]), y, v[1]), z, v[2]);
const apply = (f: Frame, v: Vec3) => add3(f.pos, linear(f, v));
const compose = (a: Frame, b: Frame): Frame => ({
  pos: apply(a, b.pos),
  basis: [linear(a, b.basis[0]), linear(a, b.basis[1]), linear(a, b.basis[2])],
});
const posed = (entity: SpatialInstance, bone?: string) =>
  bone === undefined
    ? entity.root
    : (entity.poses?.get(bone) ?? compose(entity.root, entity.body.frames[bone]!));

function yaw(pos: Vec3, degrees: number): Frame {
  const angle = (degrees * Math.PI) / 180;
  const exact = (v: number) => (degrees % 90 === 0 ? Math.round(v) : v);
  const c = exact(Math.cos(angle)),
    s = exact(Math.sin(angle));
  return {
    pos,
    basis: [
      [c, 0, -s],
      [0, 1, 0],
      [s, 0, c],
    ],
  };
}

/** One placement plus its interior props. A missing archetype leaves the chunk unknown. */
export function spatialPlacement(
  p: RegionalPlacement,
  archetypes: readonly RegionalArchetype[],
  bodyOf: (index: number) => SpatialBody | undefined,
  blockMeters: number,
): SpatialInstance[] | undefined {
  const result: SpatialInstance[] = [];
  function add(id: string, index: number, anchor: Frame) {
    const body = bodyOf(index);
    if (!body) return false;
    const {
      pivot: [x, z],
      interior,
    } = archetypes[index]!;
    const root = { ...anchor, pos: apply(anchor, scale3([-x, 0, -z], blockMeters)) };
    result.push({ id, root, body, anchor, interior });
    return true;
  }
  const anchor = yaw(scale3([p.x, p.y / 2, p.z], blockMeters), 90 * p.turn);
  if (!add(p.id, p.archetype, anchor)) return;
  for (const [i, prop] of (result[0]!.interior?.props ?? []).entries()) {
    const local = yaw(scale3(prop.position, blockMeters), prop.rotation);
    if (!add(JSON.stringify([p.id, i]), prop.archetype, compose(anchor, local))) return;
  }
  return result;
}

/** Each socket retains its full load and access contract in its sampled bone frame. */
export function spatialSockets(entity: SpatialInstance) {
  return entity.body.sockets.map((socket) => {
    const frame = posed(entity, socket.bone);
    return { socket, frame, origin: apply(frame, socket.origin) };
  });
}

/** Half-open room coordinates. The authored room ID is structure/floor/room. */
export function spatialRooms(entity: SpatialInstance, point: Vec3, blockMeters: number) {
  const { interior, anchor } = entity;
  if (!interior || !anchor) return [];
  const local = sub3(point, anchor.pos);
  const at = anchor.basis.map(
    (axis, i) => (dot3(local, axis) / blockMeters - interior.origin[i]!) * 16,
  );
  return interior.rooms
    .filter(({ clear }) => axes.every((i) => at[i]! >= clear[i] && at[i]! < clear[i + 3]!))
    .map(({ id }) => ({ id, floor: id.slice(0, id.lastIndexOf('/')) }));
}

function candidates(snapshot: SpatialSnapshot, { min, max }: Bounds) {
  const side = snapshot.tileBlocks * snapshot.blockMeters;
  const x0 = Math.ceil(min[0] / side) - 1,
    z0 = Math.ceil(min[2] / side) - 1;
  const x1 = Math.floor(max[0] / side),
    z1 = Math.floor(max[2] / side);
  if (
    ![x0, z0, x1, z1].every(
      (n) => Number.isSafeInteger(n) && n >= -2147483648 && n <= 2147483647,
    ) ||
    (x1 - x0 + 1) * (z1 - z0 + 1) > 4096
  )
    return;
  const all = new Map<string, SpatialInstance>();
  for (let z = z0; z <= z1; z++)
    for (let x = x0; x <= x1; x++) {
      const chunk = snapshot.chunk(regionalChunkKey(snapshot.revision.world, { level: 0, x, z }));
      if (!chunk) return;
      for (const entity of chunk) all.set(entity.id, entity);
    }
  return all.values();
}

function* features(entity: SpatialInstance, scale: number) {
  for (const [i, b] of entity.body.boxes.entries()) {
    const [layer, surface, x, y, z, u, v, w, frame] = b;
    yield {
      index: i,
      layer,
      surface,
      frame,
      points: corners(scale3([x, y, z], scale), scale3([u, v, w], scale)),
    };
  }
  for (const [i, s] of entity.body.solids.entries()) {
    const points = s.shape === 'box' ? corners(s.min, s.max) : s.vertices;
    yield {
      index: i + entity.body.boxes.length,
      layer: 'model' as const,
      surface: s.bone,
      frame: s.bone,
      points,
    };
  }
}

// Conservative broad phase only. The support solver receives unrounded vertices.
function outside(points: readonly Vec3[], bounds: Bounds) {
  return axes.some(
    (i) => points.every((p) => p[i] < bounds.min[i]) || points.every((p) => p[i] > bounds.max[i]),
  );
}
function inspect(
  entity: SpatialInstance,
  blockMeters: number,
  query: SpatialQuery,
  cast: NonNullable<ReturnType<typeof prepare>>,
  hits: Hit[],
) {
  const bounds = {
    min: sub3(cast.bounds.min, query.origin),
    max: sub3(cast.bounds.max, query.origin),
  };
  for (const f of features(entity, blockMeters / 16)) {
    if (query.layers && !query.layers.includes(f.layer)) continue;
    const ground = query.path.kind === 'ground';
    if (ground && (f.layer === 'water' || f.layer === 'trigger')) continue;
    const pose = posed(entity, f.frame);
    const relative = { ...pose, pos: sub3(pose.pos, query.origin) };
    const points = f.points.map((p) => apply(relative, p));
    if (outside(points, bounds)) continue;
    const contact = castHull(points, cast.offsets, cast);
    if (!contact || (ground && contact.normal[1] <= 0)) continue;
    const { distance, normal } = contact;
    const point = add3(query.origin, contact.point);
    hits.push({
      id: JSON.stringify([entity.id, f.index]),
      entity: entity.id,
      layer: f.layer,
      surface: f.surface,
      frame: f.frame,
      point,
      distance,
      normal,
      velocity: entity.velocityAt?.(f.frame, point) ?? zero,
      fraction: cast.travel ? distance / cast.travel : 0,
      startOverlap: distance === 0,
    });
  }
}

/**
 * Closed swept bounds include both owners of a seam even at negative coordinates.
 * Unknown takes precedence over hits, including beyond the 4096-leaf reference budget.
 * Zero travel is overlap. Start penetration returns the nearest separating face.
 * Ties use ordinal UTF-16 feature ID, then lexicographic normal within a feature.
 * Ground returns upward-facing support only. Returned IDs are scoped to revision.
 */
export function querySpatial(snapshot: SpatialSnapshot, query: SpatialQuery): Result {
  const { revision, blockMeters } = snapshot;
  const cast = prepare(query);
  if (query.layers?.some((layer) => !layers.includes(layer)) || !cast)
    return { revision, status: 'invalid', hits: [] };
  const instances = candidates(snapshot, cast.bounds);
  if (!instances) return { revision, status: 'unknown', hits: [] };
  const hits: Hit[] = [];
  for (const entity of instances) {
    if (entity.id === query.exclude) continue;
    inspect(entity, blockMeters, query, cast, hits);
  }
  hits.sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const status = hits.length > query.limit ? 'truncated' : hits.length ? 'hit' : 'miss';
  return { revision, status, hits: hits.slice(0, query.limit) };
}

/** Build a leaf from its range and the existing placement ranges in the 3x3
 * compiler neighbourhood. Missing ranges fail closed. Pass [] for known empty lists.
 * A spatial range in RegionalDirty invalidates this leaf atomically with placements. */
export function spatialLeaf(
  revision: RegionalRevision,
  tile: { readonly x: number; readonly z: number },
  header: Pick<
    import('./regionalIndex.ts').RegionalHeader,
    'tileBlocks' | 'blockMeters' | 'archetypes' | 'bounds'
  >,
  terrain: SpatialBody,
  placements: (key: string) => readonly RegionalPlacement[] | undefined,
  bodyOf: (index: number) => SpatialBody | undefined,
): SpatialInstance[] | undefined {
  const { tileBlocks, blockMeters, archetypes, bounds } = header;
  if (
    tile.x < bounds.minTx ||
    tile.x >= bounds.maxTx ||
    tile.z < bounds.minTz ||
    tile.z >= bounds.maxTz
  )
    return;
  const span = tileBlocks * blockMeters;
  const id = regionalChunkKey(revision.world, { level: 0, x: tile.x, z: tile.z });
  const instances: SpatialInstance[] = [
    { id, body: terrain, root: yaw([tile.x * span, 0, tile.z * span], 0) },
  ];
  for (let z = Math.max(bounds.minTz, tile.z - 1); z < Math.min(bounds.maxTz, tile.z + 2); z++) {
    for (let x = Math.max(bounds.minTx, tile.x - 1); x < Math.min(bounds.maxTx, tile.x + 2); x++) {
      const owned = placements(regionalChunkKey(revision.world, { level: 0, x, z }));
      if (!owned) return;
      for (const p of owned) {
        const placed = spatialPlacement(p, archetypes, bodyOf, blockMeters);
        if (!placed) return;
        instances.push(...placed);
      }
    }
  }
  return instances;
}
