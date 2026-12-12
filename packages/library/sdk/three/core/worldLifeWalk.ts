import { WORLD_LIVESTOCK } from '../../spec/lifeModels';
import * as THREE from 'three';

export type LifeVector = readonly [number, number, number];
export interface LifeGroundPoint {
  readonly x: number;
  readonly z: number;
}

export interface AshfoxWorldLifeLoop {
  readonly stages: readonly string[];
  readonly points: readonly LifeVector[];
  readonly stops: readonly {
    readonly at: number;
    readonly activity: string;
    readonly facingDeg: number;
    readonly dwellS: number;
    readonly seat?: LifeVector;
  }[];
}

/** Live pose of one resident or animal; the same object is updated in place every frame. */
export interface AshfoxWorldLifeAgent {
  readonly id: string;
  /** Trade of a resident or species of an animal. */
  readonly role: string;
  readonly position: THREE.Vector3;
  /** Yaw in radians, 0 along +Z. */
  readonly heading: number;
  /** What the agent has stopped to do, or `walk` on the way. */
  readonly activity: string;
  /** False while indoors or out of hours. */
  readonly present: boolean;
}

/** Repeatable value in [0, 1) for one index of one named thing. */
export function lifeHash(id: string, n: number): number {
  let h = 2166136261 ^ n;
  for (let i = 0; i < id.length; i += 1) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

const LIFE_PACE: Readonly<Record<string, number>> = {
  [WORLD_LIVESTOCK.poultry]: 0.6,
  [WORLD_LIVESTOCK.smallGrazer]: 0.45,
  [WORLD_LIVESTOCK.largeGrazer]: 0.4,
  guard: 1.05,
  farmer: 1.1,
};
const LIFE_INDOORS = 'door';
const LIFE_FADE_S = 0.4;
/** Feet sit this far below the bench seat so the BAT `sit` pose rests its hips on it. */
const LIFE_SEAT_FEET_DROP_M = 0.42;

interface LifeTrack {
  readonly loop: AshfoxWorldLifeLoop;
  /** Second at which each point is reached, then when it is left. */
  readonly arrive: Float64Array;
  readonly leave: Float64Array;
  readonly stopOf: Int16Array;
}

function createLifeTrack(loop: AshfoxWorldLifeLoop, pace: number): LifeTrack {
  const n = loop.points.length;
  const track = {
    loop,
    arrive: new Float64Array(n),
    leave: new Float64Array(n),
    stopOf: new Int16Array(n).fill(-1),
  };
  loop.stops.forEach((stop, i) => {
    track.stopOf[stop.at] = i;
  });
  for (let i = 0; i < n; i += 1) {
    if (i > 0) {
      const [a, b] = [loop.points[i - 1]!, loop.points[i]!];
      track.arrive[i] = track.leave[i - 1]! + Math.hypot(b[0] - a[0], b[2] - a[2]) / pace;
    }
    track.leave[i] = track.arrive[i]! + (loop.stops[track.stopOf[i]!]?.dwellS ?? 0);
  }
  return track;
}

/** What every walker needs to know about this frame; one object, refilled each time. */
export interface LifeFrame {
  dt: number;
  stage: string;
  /** The first frame starts in place instead of easing in. */
  snap: boolean;
}

/** One walker. All motion state lives in fields, so stepping it allocates nothing. */
export class LifeWalker implements AshfoxWorldLifeAgent {
  readonly position = new THREE.Vector3();
  readonly visualPosition = new THREE.Vector3();
  private readonly seatOrigin = new THREE.Vector3();
  heading = 0;
  activity = LIFE_INDOORS;
  present = false;
  /** 0 out of sight, 1 fully there. */
  shown = 0;
  stride = 0;
  /** 0 standing, 1 seated on a bench. */
  sit = 0;
  private readonly tracks: readonly LifeTrack[];
  private track: LifeTrack | undefined;
  private clock = 0;
  private leg = 0;

  constructor(
    readonly id: string,
    readonly role: string,
    loops: readonly AshfoxWorldLifeLoop[],
  ) {
    const pace = (LIFE_PACE[role] ?? 1.2) * (0.9 + lifeHash(id, 1) * 0.2);
    this.tracks = loops.filter((l) => l.points.length > 1).map((l) => createLifeTrack(l, pace));
  }

  /** The walk for this time of day, or none when the agent keeps indoors. */
  private trackFor(stage: string): LifeTrack | undefined {
    for (let i = 0; i < this.tracks.length; i += 1) {
      if (this.tracks[i]!.loop.stages.includes(stage)) return this.tracks[i];
    }
    return undefined;
  }

  private start(track: LifeTrack | undefined): void {
    this.track = track;
    this.leg = 0;
    if (track) this.clock = lifeHash(this.id, 2) * track.leave[track.leave.length - 1]!;
  }

  step(frame: LifeFrame): void {
    const { dt, stage, snap } = frame;
    const wanted = this.trackFor(stage);
    if (wanted !== this.track && (snap || this.shown === 0)) this.start(wanted);
    if (this.track) this.walk(this.track, frame);
    const isOut = this.track === wanted && wanted !== undefined && this.activity !== LIFE_INDOORS;
    this.present = isOut;
    const change = snap ? 1 : dt / LIFE_FADE_S;
    this.shown = isOut ? Math.min(1, this.shown + change) : Math.max(0, this.shown - change);
  }

  private walk(track: LifeTrack, { dt, snap }: LifeFrame): void {
    const { loop, arrive, leave, stopOf } = track;
    const total = leave[leave.length - 1]!;
    this.clock += dt;
    if (this.clock >= total) {
      this.clock %= total;
      this.leg = 0;
    }
    while (this.leg < leave.length - 2 && this.clock >= arrive[this.leg + 1]!) this.leg += 1;
    const from = loop.points[this.leg]!;
    const to = loop.points[this.leg + 1]!;
    const isResting = this.clock < leave[this.leg]!;
    const span = arrive[this.leg + 1]! - leave[this.leg]!;
    const t = isResting ? 0 : Math.min(1, (this.clock - leave[this.leg]!) / Math.max(1e-6, span));
    this.position.set(
      from[0] + (to[0] - from[0]) * t,
      from[1] + (to[1] - from[1]) * t,
      from[2] + (to[2] - from[2]) * t,
    );
    const stop = isResting ? loop.stops[stopOf[this.leg]!] : undefined;
    this.activity = stop ? stop.activity : 'walk';
    const facing = stop
      ? (stop.facingDeg * Math.PI) / 180
      : Math.atan2(to[0] - from[0], to[2] - from[2]);
    const turn = Math.atan2(Math.sin(facing - this.heading), Math.cos(facing - this.heading));
    const ease = snap ? 1 : 1 - Math.exp(-dt * 8);
    this.heading += turn * ease;
    this.stride += ((stop ? 0 : 1) - this.stride) * (snap ? 1 : 1 - Math.exp(-dt * 10));
    const seat = stop?.activity === 'sit' ? stop.seat : undefined;
    if (seat) this.seatOrigin.set(seat[0], seat[1] - LIFE_SEAT_FEET_DROP_M, seat[2]);
    this.sit += ((seat ? 1 : 0) - this.sit) * ease;
    this.visualPosition.copy(this.position).lerp(this.seatOrigin, this.sit);
  }
}

/** Squared ground distance test; `Math.hypot` boxes its arguments every frame. */
export function lifeWithinReach(
  w: LifeWalker,
  viewer: LifeGroundPoint | undefined,
  reach: number,
): boolean {
  if (!viewer) return true;
  const dx = w.position.x - viewer.x;
  const dz = w.position.z - viewer.z;
  return dx * dx + dz * dz <= reach * reach;
}
