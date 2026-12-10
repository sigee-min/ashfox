import * as THREE from 'three';
import { threeAdapter } from './adapter';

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
  chicken: 0.6,
  sheep: 0.45,
  cow: 0.4,
  guard: 1.05,
  farmer: 1.1,
};
const LIFE_INDOORS = 'door';
const LIFE_FADE_S = 0.4;
const PERSON_HIP_Y = 0.72;
const SIT_DROP_M = 0.3;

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
    if (seat) this.seatOrigin.set(seat[0], seat[1] - (PERSON_HIP_Y - SIT_DROP_M), seat[2]);
    this.sit += ((seat ? 1 : 0) - this.sit) * ease;
    this.visualPosition.copy(this.position).lerp(this.seatOrigin, this.sit);
  }
}

/**
 * Dye mode: 0 = fixed color, 1 = primary tunic/coat dye, 2 = secondary cloak/hat/apron accent,
 * 3 = warm glowing emissive lantern core.
 * Part tag: 0 = always visible, 1 = straw hat, 2 = hooded cloak, 3 = cloth cap, 4 = guard helm+cape,
 * 5 = craftsman apron, 6 = wicker basket, 7 = leather satchel, 8 = wooden staff/spear, 9 = night lantern.
 */
type LifeBox = readonly [
  size: LifeVector,
  center: LifeVector,
  color: number,
  swing?: number,
  dyeMode?: 0 | 1 | 2 | 3,
  partTag?: number,
  pivotY?: number,
];

const LIFE_LEGS = (x: number, z: number, h: number, w: number, color: number): LifeBox[] => [
  [[w, h, w], [x, h / 2, z], color, 1],
  [[w, h, w], [-x, h / 2, z], color, -1],
  [[w, h, w], [x, h / 2, -z], color, -1],
  [[w, h, w], [-x, h / 2, -z], color, 1],
];

const PERSON_BOXES: readonly LifeBox[] = [
  // Articulated legs + leather boots (pivot at hip y = 0.72)
  [[0.17, 0.21, 0.24], [0.1, 0.105, 0.02], 0x3a2a1e, 1, 0, 0, PERSON_HIP_Y],
  [[0.17, 0.21, 0.24], [-0.1, 0.105, 0.02], 0x3a2a1e, -1, 0, 0, PERSON_HIP_Y],
  [[0.16, 0.51, 0.18], [0.1, 0.465, 0], 0x4b3d32, 1, 0, 0, PERSON_HIP_Y],
  [[0.16, 0.51, 0.18], [-0.1, 0.465, 0], 0x4b3d32, -1, 0, 0, PERSON_HIP_Y],
  // Layered medieval tunic, skirt hem, linen collar, belt & brass buckle
  [[0.46, 0.18, 0.28], [0, 0.75, 0], 0xdcd6cc, 0, 1, 0],
  [[0.44, 0.44, 0.26], [0, 1.04, 0], 0xffffff, 0, 1, 0],
  [[0.24, 0.08, 0.27], [0, 1.24, 0.01], 0xeae2d2, 0, 0, 0],
  [[0.48, 0.07, 0.29], [0, 0.82, 0], 0x332419, 0, 0, 0],
  [[0.1, 0.08, 0.04], [0, 0.82, 0.15], 0xc8a248, 0, 0, 0],
  // Articulated shoulders, sleeves & hands (pivot at shoulder y = 1.24)
  [[0.16, 0.16, 0.2], [0.29, 1.18, 0], 0xffffff, -0.7, 1, 0, 1.24],
  [[0.16, 0.16, 0.2], [-0.29, 1.18, 0], 0xffffff, 0.7, 1, 0, 1.24],
  [[0.13, 0.34, 0.15], [0.29, 0.94, 0], 0xe6dfd0, -0.7, 1, 0, 1.24],
  [[0.13, 0.34, 0.15], [-0.29, 0.94, 0], 0xe6dfd0, 0.7, 1, 0, 1.24],
  [[0.11, 0.11, 0.11], [0.29, 0.73, 0.01], 0xdca886, -0.7, 0, 0, 1.24],
  [[0.11, 0.11, 0.11], [-0.29, 0.73, 0.01], 0xdca886, 0.7, 0, 0, 1.24],
  // Neck, expressive head, eyes, nose & hair
  [[0.14, 0.08, 0.14], [0, 1.3, 0], 0xd69e7c, 0, 0, 0],
  [[0.32, 0.32, 0.3], [0, 1.48, 0], 0xe0ac8a, 0, 0, 0],
  [[0.05, 0.05, 0.02], [0.075, 1.5, 0.155], 0x261d18, 0, 0, 0],
  [[0.05, 0.05, 0.02], [-0.075, 1.5, 0.155], 0x261d18, 0, 0, 0],
  [[0.05, 0.06, 0.04], [0, 1.45, 0.16], 0xcf9674, 0, 0, 0],
  [[0.34, 0.1, 0.33], [0, 1.63, -0.01], 0x4b3424, 0, 0, 0],
  [[0.33, 0.18, 0.06], [0, 1.51, -0.15], 0x4b3424, 0, 0, 0],
  // Tag 1: Wide-brim woven straw hat (farmers & villagers)
  [[0.62, 0.05, 0.62], [0, 1.65, 0], 0xc8a45a, 0, 0, 1],
  [[0.36, 0.14, 0.36], [0, 1.74, 0], 0xd6b46a, 0, 0, 1],
  [[0.37, 0.04, 0.37], [0, 1.69, 0], 0xffffff, 0, 2, 1],
  // Tag 2: Hooded traveler cloak & shoulder mantle
  [[0.38, 0.08, 0.36], [0, 1.66, -0.02], 0xffffff, 0, 2, 2],
  [[0.38, 0.32, 0.08], [0, 1.49, -0.16], 0xffffff, 0, 2, 2],
  [[0.06, 0.28, 0.24], [0.17, 1.49, -0.04], 0xffffff, 0, 2, 2],
  [[0.06, 0.28, 0.24], [-0.17, 1.49, -0.04], 0xffffff, 0, 2, 2],
  [[0.54, 0.12, 0.34], [0, 1.24, -0.04], 0xffffff, 0, 2, 2],
  [[0.46, 0.66, 0.08], [0, 0.88, -0.17], 0xe2ddd4, 0, 2, 2],
  // Tag 3: Medieval cloth cap / merchant beret with feather
  [[0.38, 0.12, 0.38], [0.02, 1.67, -0.01], 0xffffff, 0, 2, 3],
  [[0.4, 0.06, 0.22], [0, 1.62, 0.08], 0xdcd6cc, 0, 2, 3],
  [[0.04, 0.18, 0.04], [0.18, 1.74, 0.04], 0xebd89e, 0, 0, 3],
  // Tag 4: Guard steel kettle-helmet, pauldrons & heraldic cape
  [[0.38, 0.18, 0.38], [0, 1.67, 0], 0x828c98, 0, 0, 4],
  [[0.5, 0.05, 0.5], [0, 1.6, 0], 0x6a7480, 0, 0, 4],
  [[0.05, 0.12, 0.04], [0, 1.52, 0.17], 0x76808c, 0, 0, 4],
  [[0.19, 0.14, 0.24], [0.31, 1.23, 0], 0x7a8490, -0.7, 0, 4, 1.24],
  [[0.19, 0.14, 0.24], [-0.31, 1.23, 0], 0x7a8490, 0.7, 0, 4, 1.24],
  [[0.44, 0.62, 0.07], [0, 0.89, -0.17], 0xffffff, 0, 2, 4],
  // Tag 5: Craftsman leather/linen apron
  [[0.38, 0.56, 0.05], [0, 0.86, 0.15], 0xffffff, 0, 2, 5],
  [[0.24, 0.22, 0.05], [0, 1.14, 0.145], 0xffffff, 0, 2, 5],
  // Tag 6: Wicker market basket (left hand)
  [[0.2, 0.18, 0.24], [-0.34, 0.62, 0.08], 0xb2864a, 0.7, 0, 6, 1.24],
  [[0.04, 0.12, 0.2], [-0.34, 0.74, 0.08], 0x8a6432, 0.7, 0, 6, 1.24],
  [[0.14, 0.07, 0.16], [-0.34, 0.72, 0.08], 0x6e8c42, 0.7, 0, 6, 1.24],
  // Tag 7: Leather hip satchel
  [[0.1, 0.22, 0.22], [0.27, 0.76, -0.02], 0x6c4327, 0, 0, 7],
  [[0.04, 0.05, 0.06], [0.32, 0.78, -0.02], 0xc8a248, 0, 0, 7],
  // Tag 8: Wooden staff / guard halberd
  [[0.05, 1.52, 0.05], [-0.33, 0.92, 0.12], 0x5c3e24, 0.7, 0, 8, 1.24],
  [[0.08, 0.22, 0.05], [-0.33, 1.72, 0.12], 0x909aa8, 0.7, 0, 8, 1.24],
  // Tag 9: Handheld glowing night lantern (right hand)
  [[0.14, 0.04, 0.14], [0.32, 0.68, 0.16], 0x3a2c1e, -0.7, 0, 9, 1.24],
  [[0.14, 0.04, 0.14], [0.32, 0.5, 0.16], 0x3a2c1e, -0.7, 0, 9, 1.24],
  [[0.11, 0.14, 0.11], [0.32, 0.59, 0.16], 0xffcc6e, -0.7, 3, 9, 1.24],
];

const LIFE_BODIES: Readonly<Record<string, readonly LifeBox[]>> = {
  person: PERSON_BOXES,
  chicken: [
    [[0.04, 0.12, 0.04], [0.05, 0.06, 0], 0xd69a3a, 1],
    [[0.04, 0.12, 0.04], [-0.05, 0.06, 0], 0xd69a3a, -1],
    [[0.22, 0.18, 0.28], [0, 0.21, 0], 0xffffff, 0, 1],
    [[0.05, 0.12, 0.2], [0.12, 0.21, -0.01], 0xe6ded0, 0, 1],
    [[0.05, 0.12, 0.2], [-0.12, 0.21, -0.01], 0xe6ded0, 0, 1],
    [[0.12, 0.16, 0.08], [0, 0.34, -0.16], 0xded6c8, 0, 1],
    [[0.08, 0.1, 0.06], [0, 0.42, -0.2], 0xd4ccbe, 0, 1],
    [[0.11, 0.18, 0.11], [0, 0.38, 0.13], 0xffffff, 0, 1],
    [[0.05, 0.04, 0.07], [0, 0.39, 0.21], 0xe0a030],
    [[0.04, 0.06, 0.09], [0, 0.5, 0.13], 0xc42a20],
    [[0.04, 0.05, 0.04], [0, 0.34, 0.19], 0xc42a20],
  ],
  sheep: [
    ...LIFE_LEGS(0.14, 0.26, 0.36, 0.11, 0x3b332d),
    [[0.52, 0.48, 0.86], [0, 0.57, 0], 0xeae4d6],
    [[0.58, 0.36, 0.72], [0, 0.58, -0.02], 0xf2ece0],
    [[0.16, 0.16, 0.14], [0, 0.58, -0.46], 0xe6e0d2],
    [[0.26, 0.28, 0.28], [0, 0.76, 0.5], 0x4a4038],
    [[0.3, 0.14, 0.22], [0, 0.92, 0.44], 0xf2ece0],
    [[0.1, 0.06, 0.08], [0.16, 0.82, 0.46], 0x423830],
    [[0.1, 0.06, 0.08], [-0.16, 0.82, 0.46], 0x423830],
  ],
  cow: [
    ...LIFE_LEGS(0.2, 0.46, 0.6, 0.16, 0xe2d8c8),
    [[0.66, 0.62, 1.3], [0, 0.9, 0], 0xffffff, 0, 1],
    [[0.68, 0.32, 0.44], [0, 0.98, -0.18], 0xe6dccb],
    [[0.08, 0.46, 0.08], [0, 0.86, -0.68], 0x4a3426],
    [[0.36, 0.38, 0.42], [0, 1.22, 0.82], 0xffffff, 0, 1],
    [[0.3, 0.18, 0.12], [0, 1.1, 1.06], 0xd8b49c],
    [[0.12, 0.08, 0.08], [0.22, 1.32, 0.76], 0x5c3e2c],
    [[0.12, 0.08, 0.08], [-0.22, 1.32, 0.76], 0x5c3e2c],
    [[0.58, 0.07, 0.07], [0, 1.44, 0.74], 0xd9ceb4],
  ],
};

const LIFE_DYES: Readonly<Record<string, readonly number[]>> = {
  villager: [0x825a3c, 0x566e4a, 0x8e4a3c, 0x4e6480, 0x9c804c, 0x6c5468],
  farmer: [0x8c7242, 0x667844, 0x7d623e],
  smith: [0x4b4440, 0x5a4c44],
  shopkeeper: [0x784468, 0x3b6c70, 0x8a5c3c],
  innkeeper: [0x9c3d32, 0x7e3a34],
  guard: [0x395170, 0x3e4e68],
  commuter: [0x343a44, 0x2d425a, 0x9c7d5a, 0x4d5e48, 0x78333e, 0xc6c4be, 0x3c587a],
  chicken: [0xece6da, 0xa65f2e, 0x4c3a30],
  cow: [0x5d3d2a, 0x39302c],
};

const LIFE_ACCENTS: Readonly<Record<string, readonly number[]>> = {
  villager: [0x4c3c30, 0x3f5240, 0x6e3a32, 0x3c4a62, 0x7c6444],
  farmer: [0x6e4a2e, 0x4d5e3a],
  smith: [0x332720],
  shopkeeper: [0x4e3048, 0x2c4e52, 0x8a6e3e],
  innkeeper: [0xe4dccb],
  guard: [0x8c2e28, 0x2e4260],
  commuter: [0x242830, 0x3a414c, 0x54463c, 0x2a3644, 0x663434],
  chicken: [0xd4ccbe],
  cow: [0xe2d8c8],
};

/** Picks deterministic headwear, garment layer, and carried prop for a resident. */
function pickPersonOutfit(w: LifeWalker): readonly [number, number, number, number] {
  const r = lifeHash(w.id, 4);
  const p = lifeHash(w.id, 5);
  if (w.role === 'guard') return [4, 4, 8, 1];
  if (w.role === 'commuter') return [r < 0.28 ? 3 : 0, 0, p < 0.55 ? 7 : 0, 0];
  if (w.role === 'farmer') return [1, r > 0.5 ? 2 : 0, p > 0.45 ? 6 : 8, 0];
  if (w.role === 'smith') return [0, 5, 7, 0];
  if (w.role === 'innkeeper') return [3, 5, 0, 0];
  if (w.role === 'shopkeeper') return [3, r > 0.45 ? 5 : 2, p > 0.5 ? 6 : 7, 0];
  const hat = r < 0.34 ? 2 : r < 0.64 ? 1 : r < 0.86 ? 3 : 0;
  const layer = hat === 2 ? 2 : r > 0.72 ? 5 : 0;
  const prop = p < 0.4 ? 6 : p < 0.76 ? 7 : 8;
  return [hat, layer, prop, 0];
}

function buildLifeBody(boxes: readonly LifeBox[]): THREE.BufferGeometry {
  const position: number[] = [];
  const normal: number[] = [];
  const color: number[] = [];
  const limb: number[] = [];
  const index: number[] = [];
  const tint = new THREE.Color();
  for (const [size, center, hex, swing = 0, dyeMode = 0, partTag = 0, pivotY] of boxes) {
    const box = new THREE.BoxGeometry(...size);
    const base = position.length / 3;
    const at = box.attributes.position!;
    const facing = box.attributes.normal!;
    tint.set(hex);
    const py = pivotY ?? center[1] + size[1] / 2;
    for (let i = 0; i < at.count; i += 1) {
      position.push(at.getX(i) + center[0], at.getY(i) + center[1], at.getZ(i) + center[2]);
      normal.push(facing.getX(i), facing.getY(i), facing.getZ(i));
      color.push(tint.r, tint.g, tint.b);
      limb.push(swing, py, dyeMode, partTag);
    }
    for (const i of box.index!.array) index.push(base + i);
    box.dispose();
  }
  const body = new THREE.BufferGeometry();
  body.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  body.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  body.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
  body.setAttribute('aLimb', new THREE.Float32BufferAttribute(limb, 4));
  body.setIndex(index);
  return body;
}

const lifeLimbPars = `
  attribute vec4 aLimb;
  attribute vec3 aDye;
  attribute vec3 aAccent;
  attribute vec4 aStride;
  attribute vec4 aOutfit;
  varying float vLifeGlow;
`;
const lifePoseMath = `
  float lifeTag = aLimb.w;
  float lifeMask = 1.0;
  if (lifeTag > 0.5) {
    if (lifeTag < 4.5) {
      lifeMask = max(step(abs(aOutfit.x - lifeTag), 0.5), step(abs(aOutfit.y - lifeTag), 0.5));
    } else if (lifeTag < 5.5) {
      lifeMask = step(abs(aOutfit.y - 5.0), 0.5);
    } else if (lifeTag < 8.5) {
      lifeMask = step(abs(aOutfit.z - lifeTag), 0.5) * (1.0 - step(0.5, aStride.w) * step(abs(aLimb.x + 0.7), 0.2));
    } else {
      lifeMask = step(0.5, aStride.w);
    }
  }
  float lifeSit = aStride.z;
  float isLeg = step(0.85, abs(aLimb.x));
  float isArm = step(0.3, abs(aLimb.x)) * (1.0 - isLeg);
  float walkAng = sin(aStride.x) * aStride.y * aLimb.x * 0.62;
  float sitAng = lifeSit * (isLeg * -1.42 + isArm * -0.46);
  float lifeSwing = mix(walkAng, sitAng, lifeSit);
  mat2 lifeTurn = mat2(cos(lifeSwing), sin(lifeSwing), -sin(lifeSwing), cos(lifeSwing));
`;
const lifeLimbPosition = `
  #include <begin_vertex>
  transformed.y -= aLimb.y;
  transformed.yz = lifeTurn * transformed.yz;
  transformed.y += aLimb.y;
  transformed.y -= lifeSit * ${SIT_DROP_M};
  transformed *= lifeMask;
  vLifeGlow = step(2.5, aLimb.z) * lifeMask;
`;
const lifeDyeColor = `
  #include <color_vertex>
  float dyeKind = aLimb.z;
  vec3 chosenDye = dyeKind < 0.5 ? vec3(1.0) : dyeKind < 1.5 ? aDye : dyeKind < 2.5 ? aAccent : vec3(1.0);
  vColor.rgb *= chosenDye;
`;
const lifeFragPars = `
  varying float vLifeGlow;
`;
const lifeFragEmissive = `
  #include <emissivemap_fragment>
  totalEmissiveRadiance += vec3(2.2, 1.35, 0.42) * vLifeGlow;
`;

function createLifeBodyMaterial(): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  material.name = 'ashfox_life_body';
  threeAdapter().materialHooks.install(material, { cacheKey: () => 'ashfox-life-body-v2' });
  threeAdapter().materialHooks.install(material, {
    compile: (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${lifeLimbPars}`)
        .replace(
          '#include <beginnormal_vertex>',
          `#include <beginnormal_vertex>\n${lifePoseMath}\nobjectNormal.yz = lifeTurn * objectNormal.yz;`,
        )
        .replace('#include <begin_vertex>', lifeLimbPosition)
        .replace('#include <color_vertex>', lifeDyeColor);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${lifeFragPars}`)
        .replace('#include <emissivemap_fragment>', lifeFragEmissive);
    },
  });
  return material;
}

function patchLifeShadowMaterial(material: THREE.Material): THREE.Material {
  threeAdapter().materialHooks.install(material, {
    compile: (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${lifeLimbPars}`)
        .replace('#include <begin_vertex>', `${lifePoseMath}\n${lifeLimbPosition}`);
    },
  });
  threeAdapter().materialHooks.install(material, { cacheKey: () => 'ashfox-life-shadow-v1' });
  return material;
}

/** How far a body leans over its work, from its activity and its own clock. */
function lifeLean(activity: string, beat: number): number {
  if (activity === 'forage') return 0.3 + 0.3 * Math.max(0, Math.sin(beat * 5));
  if (activity === 'smith') return 0.12 + 0.2 * Math.max(0, Math.sin(beat * 4));
  if (activity === 'chores' || activity === 'tend_field' || activity === 'draw_water') {
    return 0.25 + 0.15 * Math.sin(beat * 2);
  }
  return 0;
}

class LifeTroupe {
  readonly mesh: THREE.InstancedMesh;
  private readonly stride: THREE.InstancedBufferAttribute;
  private readonly matrix = new THREE.Matrix4();
  private readonly turn = new THREE.Quaternion();
  private readonly pose = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly scale = new THREE.Vector3();
  private readonly gait: number;
  private readonly isPerson: boolean;

  constructor(
    kind: string,
    materials: readonly [THREE.Material, THREE.Material, THREE.Material],
    private readonly walkers: readonly LifeWalker[],
  ) {
    this.isPerson = kind === 'person';
    const body = buildLifeBody(LIFE_BODIES[kind]!);
    const dyes = walkers.flatMap((w) => {
      const choices = LIFE_DYES[w.role] ?? [0xffffff];
      return new THREE.Color(choices[Math.floor(lifeHash(w.id, 3) * choices.length)]).toArray();
    });
    const accents = walkers.flatMap((w) => {
      const choices = LIFE_ACCENTS[w.role] ?? [0x5c4a3c];
      return new THREE.Color(choices[Math.floor(lifeHash(w.id, 6) * choices.length)]).toArray();
    });
    const outfits = walkers.flatMap((w) => (this.isPerson ? pickPersonOutfit(w) : [0, 0, 0, 0]));
    body.setAttribute('aDye', new THREE.InstancedBufferAttribute(new Float32Array(dyes), 3));
    body.setAttribute('aAccent', new THREE.InstancedBufferAttribute(new Float32Array(accents), 3));
    body.setAttribute('aOutfit', new THREE.InstancedBufferAttribute(new Float32Array(outfits), 4));
    this.stride = new THREE.InstancedBufferAttribute(new Float32Array(walkers.length * 4), 4);
    this.stride.setUsage(THREE.DynamicDrawUsage);
    body.setAttribute('aStride', this.stride);
    this.mesh = new THREE.InstancedMesh(body, materials[0], walkers.length);
    this.mesh.customDepthMaterial = materials[1];
    this.mesh.customDistanceMaterial = materials[2];
    this.mesh.name = `ashfoxWorldLife_${kind}`;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.raycast = () => {};
    this.gait = kind === 'chicken' ? 14 : this.isPerson ? 7.5 : 4;
  }

  /** Poses everyone in sight; whoever is indoors or too far away shrinks to nothing. */
  draw(
    elapsed: number,
    viewer: LifeGroundPoint | undefined,
    reach: number,
    lanternLevel = 0,
  ): void {
    let isAnyoneOut = false;
    for (let i = 0; i < this.walkers.length; i += 1) {
      const w = this.walkers[i]!;
      let isNear = true;
      if (viewer) {
        // Math.hypot boxes its arguments, which would feed the collector every frame.
        const dx = w.position.x - viewer.x;
        const dz = w.position.z - viewer.z;
        isNear = dx * dx + dz * dz <= reach * reach;
      }
      const size = isNear ? w.shown : 0;
      if (size > 0) isAnyoneOut = true;
      const beat = elapsed + i * 1.7;
      this.pose.set(lifeLean(w.activity, beat) * (1 - w.stride), w.heading, 0);
      this.turn.setFromEuler(this.pose);
      this.scale.setScalar(size);
      this.matrix.compose(w.visualPosition, this.turn, this.scale);
      this.mesh.setMatrixAt(i, this.matrix);
      const carriesLantern =
        this.isPerson &&
        w.role !== 'commuter' &&
        lanternLevel > 0.5 &&
        (w.role === 'guard' || lanternLevel > 0.85 || (i & 1) === 0)
          ? 1
          : 0;
      this.stride.setXYZW(i, beat * this.gait, w.stride, this.isPerson ? w.sit : 0, carriesLantern);
    }
    this.mesh.visible = isAnyoneOut;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.stride.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}

/** Crafted multi-part voxel bodies for every walker, one draw call per kind of body. */
export class LifeCast {
  readonly meshes: readonly THREE.InstancedMesh[];
  private readonly troupes: readonly LifeTroupe[];
  private readonly materials = [
    createLifeBodyMaterial(),
    patchLifeShadowMaterial(new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking })),
    patchLifeShadowMaterial(new THREE.MeshDistanceMaterial()),
  ] as const;

  constructor(walkers: readonly LifeWalker[]) {
    const kindOf = (w: LifeWalker): string => (LIFE_BODIES[w.role] ? w.role : 'person');
    this.troupes = Object.keys(LIFE_BODIES)
      .map((kind) => ({ kind, members: walkers.filter((w) => kindOf(w) === kind) }))
      .filter(({ members }) => members.length > 0)
      .map(({ kind, members }) => new LifeTroupe(kind, this.materials, members));
    this.meshes = this.troupes.map((t) => t.mesh);
  }

  draw(
    elapsed: number,
    viewer: LifeGroundPoint | undefined,
    reach: number,
    lanternLevel = 0,
  ): void {
    for (let i = 0; i < this.troupes.length; i += 1) {
      this.troupes[i]!.draw(elapsed, viewer, reach, lanternLevel);
    }
  }

  dispose(): void {
    for (const troupe of this.troupes) troupe.dispose();
    for (const material of this.materials) material.dispose();
  }
}
