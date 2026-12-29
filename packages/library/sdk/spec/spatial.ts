/**
 * Pure reader and reference queries. All positions and travel are world metres, +Y up.
 * A snapshot borrows one committed RegionalRevision throughout a step. Rebase by
 * subtracting the same origin from placements and probes before applying local frames.
 * Geometry is closed, two-sided, including tangency, start and end. No one-sided
 * triangles or render LODs participate. A sphere is a capsule with a zero axis.
 *
 * Read the finest tile's spatial range and each referenced spatial.json with
 * readSpatial. Index spatialLeaf by regionalChunkKey.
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
import { requireSimulationModule } from './simulation.ts';
import { REGIONAL_WATER_BODY_CAPACITY, regionalChunkKey } from './regionalIndex.ts';
import { spaceListError, type GameSolid, type GameSpace } from './gameNested.ts';
import type {
  Box16,
  RegionalArchetype,
  RegionalHeader,
  RegionalPlacement,
  RegionalRevision,
} from './regionalIndex.ts';

export type SpatialPoint = readonly [number, number, number];
type SpatialBounds = { readonly min: SpatialPoint; readonly max: SpatialPoint };
const layers = ['terrain', 'bridge', 'structure', 'door', 'model', 'water', 'trigger'] as const;
export type Layer = (typeof layers)[number] | { readonly authored: string };
export function validSpatialLayer(layer: Layer) {
  if (typeof layer === 'string') return layers.includes(layer);
  return (
    !!layer &&
    Object.keys(layer).length === 1 &&
    Object.hasOwn(layer, 'authored') &&
    typeof layer.authored === 'string' &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(layer.authored) &&
    !layers.some((name) => name === layer.authored)
  );
}
/** Local sixteenths, including fractional details. Surface is a material or terrain array layer.
 * Terrain water uses a leaf-local medium index. A frame names a door hinge or a rotated fixture. */
export type SpatialBox = readonly [Layer, string | number, ...Box16, string?];
type Frame = {
  readonly pos: SpatialPoint;
  readonly basis: readonly [SpatialPoint, SpatialPoint, SpatialPoint];
};
export interface SpatialMedium {
  readonly id: string;
  readonly body: number;
  readonly surface: number;
  readonly direction: SpatialPoint;
  readonly effect: string | null;
  readonly outlet: string | null;
}
export interface SpatialBody {
  readonly media?: readonly SpatialMedium[];
  readonly ports: readonly {
    readonly id: string;
    readonly position: SpatialPoint;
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
const zero: SpatialPoint = [0, 0, 0];
const finite = (v: SpatialPoint) =>
  Array.isArray(v) &&
  v.length === 3 &&
  Number.isFinite(v[0]) &&
  Number.isFinite(v[1]) &&
  Number.isFinite(v[2]);
const ordered = (a: SpatialPoint, b: SpatialPoint) =>
  finite(a) && finite(b) && axes.every((i) => a[i] < b[i]);
const spatialName = (value: unknown) => typeof value === 'string' && value.length > 0;
function validSpatialPort(p: SpatialBody['ports'][number]) {
  return (
    finite(p.position) &&
    spatialName(p.id) &&
    spatialName(p.schema) &&
    ['north', 'south', 'east', 'west'].includes(p.normal)
  );
}
function validSpatialBox(b: SpatialBox) {
  const [layer, surface, x, y, z, u, v, w, frame] = b;
  return (
    (b.length === 8 || b.length === 9) &&
    validSpatialLayer(layer) &&
    (typeof surface === 'number'
      ? Number.isInteger(surface) && surface >= 0 && surface <= 0xffffffff
      : spatialName(surface)) &&
    ordered([x, y, z], [u, v, w]) &&
    (frame === undefined || typeof frame === 'string')
  );
}
function validMedium(m: SpatialMedium) {
  return (
    Object.keys(m).length === 6 &&
    spatialName(m.id) &&
    Number.isInteger(m.body) &&
    m.body >= 0 &&
    m.body < REGIONAL_WATER_BODY_CAPACITY &&
    Number.isInteger(m.surface) &&
    Math.abs(m.surface) <= 32767 &&
    finite(m.direction) &&
    m.direction.every(Number.isInteger) &&
    Math.hypot(...m.direction) <= 1 &&
    (m.effect === null || spatialName(m.effect)) &&
    (m.outlet === null || (spatialName(m.outlet) && m.id !== m.outlet))
  );
}

const declaredLayers = new WeakMap<SpatialBody['boxes'], ReadonlySet<string>>();
export function spatialLayerNames(body: SpatialBody): ReadonlySet<string> {
  const known = declaredLayers.get(body.boxes);
  if (known) return known;
  const names = new Set<string>();
  for (const [layer] of body.boxes) if (typeof layer !== 'string') names.add(layer.authored);
  declaredLayers.set(body.boxes, names);
  return names;
}

export function readSpatial(bytes: Uint8Array, terrain = false): SpatialBody {
  const body: SpatialBody = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const has = (key: string) => Object.hasOwn(body.frames, key);
  if (
    ((terrain || body.boxes.some((b) => b[0] === 'water')) && !body.media) ||
    (body.media !== undefined &&
      (!body.media.every(validMedium) ||
        body.boxes.some(
          (b) =>
            b[0] === 'water' &&
            (typeof b[1] !== 'number' ||
              !body.media![b[1]] ||
              b[6] > body.media![b[1]]!.surface * 8),
        ))) ||
    !body.ports.every(validSpatialPort) ||
    !body.boxes.every((b) => validSpatialBox(b) && (b[8] === undefined || has(b[8]))) ||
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
    spaceListError(body.sockets, 'sockets') ||
    !body.sockets.every((s) => has(s.bone))
  )
    throw new Error('Invalid spatial body');
  return body;
}

/** Add two 3D vectors component-wise. */
const add3 = (a: SpatialPoint, b: SpatialPoint): SpatialPoint => [
  a[0] + b[0],
  a[1] + b[1],
  a[2] + b[2],
];

/** Subtract two 3D vectors component-wise (`a - b`). */
const sub3 = (a: SpatialPoint, b: SpatialPoint): SpatialPoint => [
  a[0] - b[0],
  a[1] - b[1],
  a[2] - b[2],
];

/** Scale a 3D vector by a scalar factor. */
const scale3 = (v: SpatialPoint, scalar: number): SpatialPoint => [
  v[0] * scalar,
  v[1] * scalar,
  v[2] * scalar,
];

/** Compute `a + b * scalar` component-wise. */
const addScaled3 = (a: SpatialPoint, b: SpatialPoint, scalar: number): SpatialPoint => [
  a[0] + b[0] * scalar,
  a[1] + b[1] * scalar,
  a[2] + b[2] * scalar,
];

/** Compute the Euclidean dot product of two 3D vectors. */
const dot3 = (a: SpatialPoint, b: SpatialPoint): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

interface SpatialContact {
  readonly distance: number;
  readonly normal: SpatialPoint;
  readonly point: SpatialPoint;
}
type Probe =
  | { readonly kind: 'point' }
  | { readonly kind: 'box'; readonly half: SpatialPoint }
  | {
      readonly kind: 'capsule';
      readonly axis: SpatialPoint;
      readonly radius: number;
    };
type Path =
  | { readonly kind: 'overlap' }
  | { readonly kind: 'ground'; readonly travel: number }
  | {
      readonly kind: 'cast';
      readonly travel: number;
      readonly direction: SpatialPoint;
    };
export interface SpatialQuery {
  readonly origin: SpatialPoint;
  readonly probe: Probe;
  readonly path: Path;
  readonly limit: number;
  readonly layers?: readonly Layer[];
  readonly exclude?: string;
}
const down: SpatialPoint = [0, -1, 0];
function corners(min: SpatialPoint, max: SpatialPoint): SpatialPoint[] {
  return Array.from({ length: 8 }, (_, i) => [
    (i & 1 ? max : min)[0],
    (i & 2 ? max : min)[1],
    (i & 4 ? max : min)[2],
  ]);
}

function probeVector(probe: SpatialQuery['probe']) {
  switch (probe.kind) {
    case 'point':
      return zero;
    case 'box':
      return probe.half;
    case 'capsule':
      return probe.axis;
  }
}

/** Reusable swept bounds and support offsets for native indexes and the reference. */
export class SpatialSweep {
  readonly bounds = {
    min: [0, 0, 0] as [number, number, number],
    max: [0, 0, 0] as [number, number, number],
  };
  direction: SpatialPoint = down;
  travel = 0;
  radius = 0;
  count = 0;
  axial = false;
  distance = Infinity;
  readonly point: [number, number, number] = [0, 0, 0];
  readonly normal: [number, number, number] = [0, 0, 0];
  private filter?: readonly Layer[];
  readonly authored = new Set<string>();
  accepts(layer: Layer) {
    return (
      !this.filter ||
      (typeof layer === 'string' ? this.filter.includes(layer) : this.authored.has(layer.authored))
    );
  }
  private api?: SpatialAbi;
  private buffer?: Float64Array;
  private words(api: SpatialAbi) {
    if (this.buffer?.buffer !== api.memory.buffer) {
      const ptr = api.spatial_input();
      this.buffer = new Float64Array(api.memory.buffer, ptr, 384);
    }
    return this.buffer;
  }
  prepare({ origin, probe, path, limit, layers: filter }: SpatialQuery) {
    const api = (this.api ??= new WebAssembly.Instance(requireSimulationModule())
      .exports as SpatialAbi);
    this.filter = filter;
    this.authored.clear();
    for (const layer of filter ?? []) {
      if (!validSpatialLayer(layer)) return false;
      if (typeof layer !== 'string') this.authored.add(layer.authored);
    }
    if (path.kind !== 'cast' && path.kind !== 'ground' && path.kind !== 'overlap') return false;
    if (!finite(origin) || !Number.isSafeInteger(limit) || limit <= 0) return false;
    const shape = probeVector(probe);
    if (!shape || !finite(shape) || (probe.kind === 'box' && shape.some((v) => v <= 0)))
      return false;
    this.direction = path.kind === 'cast' ? path.direction : down;
    this.travel = path.kind === 'overlap' ? 0 : path.travel;
    this.radius = probe.kind === 'capsule' ? probe.radius : 0;
    if (!finite(this.direction) || (probe.kind === 'capsule' && !(this.radius > 0))) return false;
    const w = this.words(api);
    w.set(origin);
    w.set(this.direction, 3);
    w[6] = this.travel;
    w.set(shape, 7);
    w[10] = this.radius;
    if (!api.spatial_prepare()) return false;
    for (let j = 0; j < 3; j++) {
      this.bounds.min[j] = w[j]!;
      this.bounds.max[j] = w[3 + j]!;
    }
    this.count = w[6]!;
    this.axial = !!w[7];
    return true;
  }

  private readonly span = { x0: 0, z0: 0, x1: 0, z1: 0 };
  tiles(side: number) {
    const api = this.api!;
    if (!api.spatial_tiles(side)) return;
    const w = this.words(api),
      span = this.span;
    span.x0 = w[0]!;
    span.z0 = w[1]!;
    span.x1 = w[2]!;
    span.z1 = w[3]!;
    return span;
  }
  contact(points: readonly SpatialPoint[], min?: SpatialPoint, max?: SpatialPoint) {
    const api = this.api!;
    const input = this.words(api);
    if (min && max) {
      input.set(min);
      input.set(max, 3);
    } else {
      if (!points.length || points.length * 3 > input.length) return false;
      for (let i = 0; i < points.length; i++) input.set(points[i]!, i * 3);
    }
    const result = api.spatial_contact(min ? 0 : points.length);
    const w = this.words(api);
    this.distance = result === 1 ? w[0]! : Infinity;
    for (let i = 0; i < 3; i++) {
      this.point[i] = w[1 + i]!;
      this.normal[i] = w[4 + i]!;
    }
    return result >= 0;
  }
}
interface SpatialAbi extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  spatial_input(): number;
  spatial_prepare(): number;
  spatial_tiles(side: number): number;
  spatial_contact(n: number): number;
}

/** Frame columns map local metres into world metres, including nonuniform scale.
 * Supply the sampled world frame for a moving bone or hinge, in the same step as
 * its socket and velocity. A static instance uses its rest frames. */
export interface SpatialInstance {
  readonly id: string;
  readonly archetype?: number;
  readonly body: SpatialBody;
  readonly root: Frame;
  readonly poses?: ReadonlyMap<string, Frame>;
  readonly velocityAt?: (frame: string | undefined, point: SpatialPoint) => SpatialPoint;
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
export type SpatialHit = SpatialContact & {
  readonly id: string;
  readonly entity: string;
  readonly frame?: string;
  readonly layer: Layer;
  readonly surface: string | number;
  readonly medium?: SpatialMedium;
  readonly interval?: readonly [number, number];
  readonly fraction: number;
  readonly startOverlap: boolean;
  readonly velocity: SpatialPoint;
};
export interface SpatialResult {
  readonly revision: RegionalRevision;
  readonly status: 'invalid' | 'unknown' | 'miss' | 'hit' | 'truncated';
  readonly hits: readonly SpatialHit[];
}

const linear = ({ basis: [x, y, z] }: Frame, v: SpatialPoint) =>
  addScaled3(addScaled3(scale3(x, v[0]), y, v[1]), z, v[2]);
const apply = (f: Frame, v: SpatialPoint) => add3(f.pos, linear(f, v));
export const composeSpatialFrame = (a: Frame, b: Frame): Frame => ({
  pos: apply(a, b.pos),
  basis: [linear(a, b.basis[0]), linear(a, b.basis[1]), linear(a, b.basis[2])],
});
const posed = (entity: SpatialInstance, bone?: string) =>
  bone === undefined
    ? entity.root
    : (entity.poses?.get(bone) ?? composeSpatialFrame(entity.root, entity.body.frames[bone]!));

function yaw(pos: SpatialPoint, degrees: number): Frame {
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

/** One structure or freestanding model. A missing archetype leaves the chunk unknown. */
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
    const root = {
      ...anchor,
      pos: apply(anchor, scale3([-x, 0, -z], blockMeters)),
    };
    result.push({ id, root, body, anchor, interior, archetype: index });
    return true;
  }
  const anchor = yaw(scale3([p.x, p.y / 2, p.z], blockMeters), 90 * p.turn);
  if (!add(p.id, p.archetype, anchor)) return;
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
export function spatialRooms(entity: SpatialInstance, point: SpatialPoint, blockMeters: number) {
  const { interior, anchor } = entity;
  if (!interior || !anchor) return [];
  const local = sub3(point, anchor.pos);
  const at = anchor.basis.map(
    (axis, i) => (dot3(local, axis) / blockMeters - interior.origin[i]!) * 16,
  );
  return interior.rooms
    .filter(({ clear }) => axes.every((i) => at[i]! >= clear[i] && at[i]! < clear[i + 3]!))
    .map(({ id, acousticSpace }) => ({
      id,
      acousticSpace,
      floor: id.slice(0, id.lastIndexOf('/')),
    }));
}

function candidates(snapshot: SpatialSnapshot, cast: SpatialSweep) {
  const span = cast.tiles(snapshot.tileBlocks * snapshot.blockMeters);
  if (!span) return;
  const { x0, z0, x1, z1 } = span;
  const all = new Map<string, SpatialInstance>();
  for (let z = z0; z <= z1; z++)
    for (let x = x0; x <= x1; x++) {
      const chunk = snapshot.chunk(regionalChunkKey(snapshot.revision.world, { level: 0, x, z }));
      if (!chunk) return;
      for (const entity of chunk) all.set(entity.id, entity);
    }
  return all;
}

export function* spatialFeatures(
  entity: SpatialInstance,
  blockMeters: number,
  origin: SpatialPoint = zero,
) {
  const scale = blockMeters / 16;
  function project(source: readonly SpatialPoint[], frame?: string) {
    const rest =
      frame === undefined ? source : source.map((p) => apply(entity.body.frames[frame]!, p));
    const points = source.map((): [number, number, number] => [0, 0, 0]);
    function update() {
      const pose = frame === undefined ? undefined : entity.poses?.get(frame);
      const f = pose ?? entity.root;
      const local = pose ? source : rest;
      for (let j = 0; j < local.length; j++) {
        const p = local[j]!;
        for (let i = 0; i < 3; i++)
          points[j]![i] =
            f.pos[i]! -
            origin[i]! +
            (f.basis[0][i]! * p[0] + f.basis[1][i]! * p[1] + f.basis[2][i]! * p[2]);
      }
    }
    update();
    return { points, update };
  }
  for (const [i, b] of entity.body.boxes.entries()) {
    const [layer, surface, x, y, z, u, v, w, frame] = b;
    yield {
      index: i,
      layer,
      surface,
      medium:
        layer === 'water' && typeof surface === 'number' ? entity.body.media?.[surface] : undefined,
      frame,
      ...project(corners(scale3([x, y, z], scale), scale3([u, v, w], scale)), frame),
    };
  }
  for (const [i, s] of entity.body.solids.entries()) {
    const points = s.shape === 'box' ? corners(s.min, s.max) : s.vertices;
    yield {
      index: i + entity.body.boxes.length,
      layer: 'model' as const,
      surface: s.bone,
      medium: undefined,
      frame: s.bone,
      ...project(points, s.bone),
    };
  }
}

// Conservative broad phase only. The support solver receives unrounded vertices.
function outside(points: readonly SpatialPoint[], bounds: SpatialBounds) {
  return axes.some(
    (i) => points.every((p) => p[i] < bounds.min[i]) || points.every((p) => p[i] > bounds.max[i]),
  );
}
function inspect(
  entity: SpatialInstance,
  blockMeters: number,
  query: SpatialQuery,
  cast: SpatialSweep,
  hits: SpatialHit[],
) {
  for (const f of spatialFeatures(entity, blockMeters)) {
    if (!cast.accepts(f.layer)) continue;
    const ground = query.path.kind === 'ground';
    if (ground && (f.layer === 'water' || f.layer === 'trigger')) continue;
    const { points } = f;
    if (outside(points, cast.bounds) || !cast.contact(points)) continue;
    if (cast.distance === Infinity || (ground && cast.normal[1] <= 0)) continue;
    const distance = cast.distance;
    const point: SpatialPoint = [...cast.point];
    const normal: SpatialPoint = [...cast.normal];
    hits.push({
      id: JSON.stringify([entity.id, f.index]),
      entity: entity.id,
      layer: f.layer,
      surface: f.surface,
      ...(f.medium && {
        medium: f.medium,
        interval: [points[0]![1], points[7]![1]] as const,
      }),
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
export function querySpatial(
  snapshot: SpatialSnapshot,
  query: SpatialQuery,
  cast = new SpatialSweep(),
): SpatialResult {
  const { revision, blockMeters } = snapshot;
  if (!cast.prepare(query)) return { revision, status: 'invalid', hits: [] };
  const instances = candidates(snapshot, cast);
  if (!instances) return { revision, status: 'unknown', hits: [] };
  const hits: SpatialHit[] = [];
  if (cast.authored.size) {
    const missing = new Set(cast.authored);
    for (const entity of instances.values()) {
      for (const name of spatialLayerNames(entity.body)) missing.delete(name);
      if (!missing.size) break;
    }
    if (missing.size) return { revision, status: 'invalid', hits: [] };
  }
  for (const entity of instances.values()) {
    if (entity.id === query.exclude) continue;
    inspect(entity, blockMeters, query, cast, hits);
  }
  hits.sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const status = hits.length > query.limit ? 'truncated' : hits.length ? 'hit' : 'miss';
  return { revision, status, hits: hits.slice(0, query.limit) };
}

/** Owners can stand several tiles away from the outer edge of a turned building. */
export function* spatialOwners(
  tile: { x: number; z: number },
  header: Pick<RegionalHeader, 'tileBlocks' | 'archetypes' | 'bounds'>,
) {
  const { tileBlocks, bounds, archetypes } = header;
  let reach = 1;
  for (const a of archetypes) {
    if (!a.fragments) continue;
    const origin = a.interior!.origin;
    for (const group of [a.fragments.exterior, a.fragments.interior])
      for (const f of group)
        for (const axis of [0, 2] as const)
          reach = Math.max(
            reach,
            Math.ceil(
              Math.max(Math.abs(origin[axis] + f.min[axis]), Math.abs(origin[axis] + f.max[axis])) /
                tileBlocks,
            ),
          );
  }
  for (
    let z = Math.max(bounds.minTz, tile.z - reach);
    z <= Math.min(bounds.maxTz - 1, tile.z + reach);
    z++
  )
    for (
      let x = Math.max(bounds.minTx, tile.x - reach);
      x <= Math.min(bounds.maxTx - 1, tile.x + reach);
      x++
    )
      yield { level: 0, x, z };
}

/** Resolve every placement reference from the same generation. */
export function spatialLeaf(
  revision: RegionalRevision,
  tile: { readonly x: number; readonly z: number },
  header: Pick<RegionalHeader, 'tileBlocks' | 'blockMeters' | 'archetypes' | 'bounds'>,
  terrain: SpatialBody,
  placements: (key: string) => readonly RegionalPlacement[] | undefined,
  bodyOf: (index: number) => SpatialBody | undefined,
): SpatialInstance[] | undefined {
  if (!terrain.media) return;
  const { tileBlocks, blockMeters, archetypes, bounds } = header;
  if (
    tile.x < bounds.minTx ||
    tile.x >= bounds.maxTx ||
    tile.z < bounds.minTz ||
    tile.z >= bounds.maxTz
  )
    return;
  const span = tileBlocks * blockMeters;
  const id = regionalChunkKey(revision.world, {
    level: 0,
    x: tile.x,
    z: tile.z,
  });
  const instances: SpatialInstance[] = [
    { id, body: terrain, root: yaw([tile.x * span, 0, tile.z * span], 0) },
  ];
  for (const owner of spatialOwners(tile, header)) {
    const owned = placements(regionalChunkKey(revision.world, owner));
    if (!owned) return;
    for (const p of owned) {
      const placed = spatialPlacement(p, archetypes, bodyOf, blockMeters);
      if (!placed) return;
      instances.push(...placed);
    }
  }
  return instances;
}
