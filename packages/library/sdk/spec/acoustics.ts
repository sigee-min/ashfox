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
  for (const zone of program.zones) {
    let depth = zone.fade;
    for (let i = 0; i < 3; i++)
      depth = Math.min(depth, point[i]! - zone.min[i]!, zone.max[i]! - point[i]!);
    apply(program.profiles[zone.profile], depth / zone.fade);
  }
  return { rt60, damping, send, impulse };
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
  const openness = known ? 1 - hits / known : 0;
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
  return { confidence: known / 6, openness, size, reflections, ...response };
}

export type AcousticState = ReturnType<typeof measureAcousticRoom>;
export function roomProbe(reader: RoomReader, program: RoomProgram) {
  let previous: SpatialPoint | undefined,
    last = -Infinity,
    valid = -Infinity;
  let state: AcousticState | undefined;
  return (point: SpatialPoint, now: number) => {
    const travel = previous ? Math.hypot(...point.map((x, i) => x - previous![i]!)) : Infinity;
    if (travel > 8) {
      state = undefined;
      valid = -Infinity;
    }
    if (state && now - last < 0.1) return state;
    if (travel >= 0.15) previous = [...point];
    const next = measureAcousticRoom(reader, program, point);
    const w = 1 - Math.exp(-(now - last) / 0.12);
    last = now;
    if (next.confidence === 1) valid = now;
    else if (state && now - valid <= 0.25) return { ...state, confidence: next.confidence };
    else next.send = 0;
    if (state) {
      for (const k of ['openness', 'rt60', 'damping', 'send'] as const)
        next[k] = roomLerp(state[k], next[k], w);
      next.size = next.size.map((x, i) => roomLerp(state!.size[i]!, x, w));
      next.reflections = next.reflections.map((x, i) => roomLerp(state!.reflections[i]!, x, w));
    }
    return (state = next);
  };
}
