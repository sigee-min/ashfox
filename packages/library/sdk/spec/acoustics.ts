import type { RoomProgram, AcousticProfile } from './ambience.ts';
import type { SpatialPoint, SpatialQuery, SpatialResult } from './spatial.ts';

/** Bounded listener state. Seconds, metres, Hz and linear amplitude. Only the
 * direct engine panner attenuates by distance. Unknown never certifies a miss.
 * The reader owns its scratch. Consume each first hit before issuing another cast. */
export type RoomReader = {
  query(q: SpatialQuery): SpatialResult;
  acousticSpace?(point: SpatialPoint, entity: string): string | undefined;
};
const roomAxes: readonly SpatialPoint[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];
const roomClamp = (x: number) => Math.min(1, Math.max(0, x));
const roomLerp = (a: number, b: number, w: number) => a + (b - a) * w;
function roomRay(
  reader: RoomReader,
  origin: SpatialPoint,
  direction: SpatialPoint,
  travel: number,
) {
  const answer = reader.query({
    origin,
    probe: { kind: 'point' },
    path: { kind: 'cast', direction, travel },
    limit: 1,
    layers: ['terrain', 'bridge', 'structure', 'door', 'model'],
  });
  return answer.status === 'miss' ? null : answer.hits[0];
}

/** One segment, inset from the source to avoid counting support contact. */
export function roomObstruction(reader: RoomReader, ear: SpatialPoint, p: SpatialPoint) {
  const x = p[0] - ear[0],
    y = p[1] - ear[1],
    z = p[2] - ear[2],
    d = Math.hypot(x, y, z);
  if (d <= 0.1) return 0;
  const ray = roomRay(reader, ear, [x / d, y / d, z / d], Math.min(24, d - 0.08));
  return ray === undefined ? undefined : ray === null ? 0 : 1;
}

function composeRoom(
  program: RoomProgram,
  point: SpatialPoint,
  surface: string | undefined,
  rt60: number,
  damping: number,
  send: number,
) {
  let impulse = '';
  function apply(profile: AcousticProfile | undefined, w: number) {
    if (!profile || w <= 0) return;
    if (w >= 0.5) impulse = profile.impulse;
    rt60 = roomLerp(rt60, profile.rt60 ?? rt60, w);
    damping = roomLerp(damping, profile.damping ?? damping, w);
    send = roomLerp(send, profile.send ?? send, w);
  }
  if (surface) apply(program.profiles[surface], 1);
  for (const zone of program.zones.slice(0, 64)) {
    let depth = zone.fade;
    for (let i = 0; i < 3; i++)
      depth = Math.min(depth, point[i]! - zone.min[i]!, zone.max[i]! - point[i]!);
    apply(program.profiles[zone.profile], depth / zone.fade);
  }
  return { rt60, damping, send, impulse };
}

// Six axes and eight corners cover the view sphere evenly enough for an exposure reading.
const litRays: readonly SpatialPoint[] = [
  ...roomAxes,
  ...Array.from({ length: 8 }, (_, i): SpatialPoint => {
    const side = (bit: number) => (i & bit ? 1 : -1) / Math.sqrt(3);
    return [side(1), side(2), side(4)];
  }),
];

/** Mean committed sky and block light on the surfaces around a point, weighted by the
 * area each ray stands for. Null where a surface has no matching light, undefined
 * where no surface is within reach. */
export function surfaceLight(
  reader: RoomReader,
  point: SpatialPoint,
  light: (p: SpatialPoint) => { sky: number; block: number } | undefined,
) {
  let area = 0,
    sky = 0,
    block = 0;
  for (const direction of litRays) {
    const hit = roomRay(reader, point, direction, 8);
    if (hit === undefined) return null;
    if (!hit) continue;
    // The air just before the contact holds the light that reaches the surface.
    const reach = Math.max(0, hit.distance - 0.01);
    const found = light([
      point[0] + direction[0] * reach,
      point[1] + direction[1] * reach,
      point[2] + direction[2] * reach,
    ]);
    if (!found) return null;
    const weight = hit.distance ** 2;
    area += weight;
    sky += found.sky * weight;
    block += found.block * weight;
  }
  return area > 0 ? { sky: sky / area, block: block / area } : undefined;
}

export function measureAcousticRoom(reader: RoomReader, program: RoomProgram, point: SpatialPoint) {
  let known = 0,
    hits = 0,
    mid = 0,
    high = 0,
    low = 0,
    room: string | undefined,
    profile: string | undefined;
  const rays = roomAxes.map((direction) => {
    const h = roomRay(reader, point, direction, 24);
    if (h === undefined) return 24;
    known++;
    if (!h) return 24;
    hits++;
    room ??= reader.acousticSpace?.(point, h.entity);
    const b = program.surfaces[h.surface];
    profile ??= b?.profile;
    const energy = (i: number) => (b ? (b.reflection[i]! + 1 - b.absorption[i]!) * 0.5 : 0.58);
    low += energy(0);
    mid += energy(1);
    high += energy(2);
    return h.distance;
  });
  const size = [0, 2, 4].map((i) => Math.max(0.5, rays[i]! + rays[i + 1]!));
  const reflections = rays.map((d) => Math.max(0.002, (2 * d) / 343));
  const openness = known === 6 ? 1 - hits / 6 : 1;
  const enclosed = roomClamp((hits - 2) / 4) * (rays[2] === 24 ? 0.25 : 1);
  const span = Math.cbrt(size[0]! * size[1]! * size[2]!);
  const reflect = (low + 2 * mid) / (3 * Math.max(1, hits));
  const dry = room === 'outdoor' || room === 'open';
  const response = composeRoom(
    program,
    point,
    enclosed && !dry ? (room ? program.surfaces[room]?.profile : profile) : undefined,
    Math.min(2, 0.06 + (enclosed * span * 0.024) / Math.max(0.12, 1 - reflect)),
    800 + (high / Math.max(1, hits)) * 12000,
    dry ? 0 : enclosed * (0.12 + 0.31 * reflect),
  );
  if (known !== 6) response.send = 0;
  return { measuredAt: known === 6 ? point : undefined, openness, size, reflections, ...response };
}

export type AcousticState = ReturnType<typeof measureAcousticRoom>;

/** The nearest candidate must also be reachable. Keep borrowed contacts out of the next query. */
export function connectedWater(reader: RoomReader, point: SpatialPoint, reach: number) {
  if (reach <= 0) return Infinity;
  const result = reader.query({
    origin: point,
    probe: { kind: 'capsule', axis: [0, 0, 0], radius: reach },
    path: { kind: 'overlap' },
    layers: ['water'],
    limit: 16,
  });
  let distance = Infinity;
  let nearest: SpatialPoint | undefined;
  for (const hit of result.hits) {
    const [x, y, z] = hit.point;
    const top = hit.medium?.direction[1] ? y : (hit.interval?.[1] ?? y);
    const d = Math.hypot(x - point[0], top - point[1], z - point[2]);
    if (d < distance && d <= reach) {
      nearest = [x, top, z];
      distance = d;
    }
  }
  return nearest && roomObstruction(reader, point, nearest) === 0 ? distance : Infinity;
}
