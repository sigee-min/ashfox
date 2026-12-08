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
  heading = 0;
  activity = LIFE_INDOORS;
  present = false;
  /** 0 out of sight, 1 fully there. */
  shown = 0;
  stride = 0;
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
    this.heading += turn * (snap ? 1 : 1 - Math.exp(-dt * 8));
    this.stride += ((stop ? 0 : 1) - this.stride) * (snap ? 1 : 1 - Math.exp(-dt * 10));
  }
}

type LifeBox = readonly [
  size: LifeVector,
  center: LifeVector,
  color: number,
  /** Leg swing: 1 and -1 step in turn, 0 stays with the body. */
  swing?: number,
  /** Takes the wearer's own colour. */
  dyed?: true,
];

const LIFE_LEGS = (x: number, z: number, h: number, w: number, color: number): LifeBox[] => [
  [[w, h, w], [x, h / 2, z], color, 1],
  [[w, h, w], [-x, h / 2, z], color, -1],
  [[w, h, w], [x, h / 2, -z], color, -1],
  [[w, h, w], [-x, h / 2, -z], color, 1],
];
const LIFE_BODIES: Readonly<Record<string, readonly LifeBox[]>> = {
  person: [
    [[0.18, 0.72, 0.2], [0.11, 0.36, 0], 0x4a3a2c, 1],
    [[0.18, 0.72, 0.2], [-0.11, 0.36, 0], 0x4a3a2c, -1],
    [[0.46, 0.62, 0.26], [0, 0.99, 0], 0xffffff, 0, true],
    [[0.47, 0.07, 0.27], [0, 0.76, 0], 0x33261b],
    [[0.14, 0.58, 0.18], [0.3, 1, 0], 0xe6e0d4, -0.7, true],
    [[0.14, 0.58, 0.18], [-0.3, 1, 0], 0xe6e0d4, 0.7, true],
    [[0.32, 0.32, 0.32], [0, 1.47, 0], 0xd9a583],
    [[0.36, 0.14, 0.36], [0, 1.65, -0.02], 0x4b3323],
  ],
  chicken: [
    [[0.04, 0.12, 0.04], [0.05, 0.06, 0], 0xd69a3a, 1],
    [[0.04, 0.12, 0.04], [-0.05, 0.06, 0], 0xd69a3a, -1],
    [[0.2, 0.18, 0.28], [0, 0.21, 0], 0xffffff, 0, true],
    [[0.12, 0.14, 0.08], [0, 0.33, -0.15], 0xffffff, 0, true],
    [[0.1, 0.18, 0.1], [0, 0.38, 0.13], 0xffffff, 0, true],
    [[0.05, 0.04, 0.06], [0, 0.39, 0.2], 0xe0a030],
    [[0.04, 0.06, 0.08], [0, 0.49, 0.13], 0xb8281f],
  ],
  sheep: [
    ...LIFE_LEGS(0.14, 0.26, 0.36, 0.11, 0x3b332d),
    [[0.5, 0.46, 0.84], [0, 0.56, 0], 0xe8e2d4],
    [[0.26, 0.28, 0.28], [0, 0.76, 0.5], 0x4a4038],
    [[0.3, 0.12, 0.2], [0, 0.92, 0.44], 0xe8e2d4],
  ],
  cow: [
    ...LIFE_LEGS(0.2, 0.46, 0.6, 0.16, 0xe2d8c8),
    [[0.66, 0.62, 1.3], [0, 0.9, 0], 0xffffff, 0, true],
    [[0.67, 0.3, 0.4], [0, 0.98, -0.2], 0xe2d8c8],
    [[0.36, 0.38, 0.42], [0, 1.22, 0.82], 0xffffff, 0, true],
    [[0.3, 0.18, 0.1], [0, 1.1, 1.05], 0xd8b49c],
    [[0.56, 0.07, 0.07], [0, 1.42, 0.74], 0xd9ceb4],
  ],
};
const LIFE_DYES: Readonly<Record<string, readonly number[]>> = {
  villager: [0x7d5a3c, 0x5f7350, 0x8a4b3d, 0x586b86, 0x9a8250],
  farmer: [0x8c7443, 0x6f7a45],
  smith: [0x4c4541],
  shopkeeper: [0x77456a, 0x3f6f72],
  innkeeper: [0x9c3f33],
  guard: [0x3d5573],
  chicken: [0xece6da, 0xa65f2e, 0x4c3a30],
  cow: [0x5d3d2a, 0x39302c],
};

function buildLifeBody(boxes: readonly LifeBox[]): THREE.BufferGeometry {
  const position: number[] = [];
  const normal: number[] = [];
  const color: number[] = [];
  const limb: number[] = [];
  const index: number[] = [];
  const tint = new THREE.Color();
  for (const [size, center, hex, swing = 0, dyed] of boxes) {
    const box = new THREE.BoxGeometry(...size);
    const base = position.length / 3;
    const at = box.attributes.position!;
    const facing = box.attributes.normal!;
    tint.set(hex);
    for (let i = 0; i < at.count; i += 1) {
      position.push(at.getX(i) + center[0], at.getY(i) + center[1], at.getZ(i) + center[2]);
      normal.push(facing.getX(i), facing.getY(i), facing.getZ(i));
      color.push(tint.r, tint.g, tint.b);
      limb.push(swing, center[1] + size[1] / 2, dyed ? 1 : 0);
    }
    for (const i of box.index!.array) index.push(base + i);
    box.dispose();
  }
  const body = new THREE.BufferGeometry();
  body.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  body.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  body.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
  body.setAttribute('aLimb', new THREE.Float32BufferAttribute(limb, 3));
  body.setIndex(index);
  return body;
}

const lifeLimbPars = `
  attribute vec3 aLimb;
  attribute vec3 aDye;
  attribute vec2 aStride;
`;
const lifeLimbNormal = `
  #include <beginnormal_vertex>
  float lifeSwing = sin(aStride.x) * aStride.y * aLimb.x * 0.6;
  mat2 lifeTurn = mat2(cos(lifeSwing), sin(lifeSwing), -sin(lifeSwing), cos(lifeSwing));
  objectNormal.yz = lifeTurn * objectNormal.yz;
`;
const lifeLimbPosition = `
  #include <begin_vertex>
  transformed.y -= aLimb.y;
  transformed.yz = lifeTurn * transformed.yz;
  transformed.y += aLimb.y;
`;
const lifeDyeColor = `
  #include <color_vertex>
  vColor.rgb *= mix(vec3(1.0), aDye, aLimb.z);
`;

function createLifeBodyMaterial(): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  material.name = 'ashfox_life_body';
  material.customProgramCacheKey = () => 'ashfox-life-body-v1';
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${lifeLimbPars}`)
      .replace('#include <beginnormal_vertex>', lifeLimbNormal)
      .replace('#include <begin_vertex>', lifeLimbPosition)
      .replace('#include <color_vertex>', lifeDyeColor);
  };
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

  constructor(
    kind: string,
    material: THREE.Material,
    private readonly walkers: readonly LifeWalker[],
  ) {
    const body = buildLifeBody(LIFE_BODIES[kind]!);
    const dyes = walkers.flatMap((w) => {
      const choices = LIFE_DYES[w.role] ?? [0xffffff];
      return new THREE.Color(choices[Math.floor(lifeHash(w.id, 3) * choices.length)]).toArray();
    });
    body.setAttribute('aDye', new THREE.InstancedBufferAttribute(new Float32Array(dyes), 3));
    this.stride = new THREE.InstancedBufferAttribute(new Float32Array(walkers.length * 2), 2);
    this.stride.setUsage(THREE.DynamicDrawUsage);
    body.setAttribute('aStride', this.stride);
    this.mesh = new THREE.InstancedMesh(body, material, walkers.length);
    this.mesh.name = `ashfoxWorldLife_${kind}`;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.raycast = () => {};
    this.gait = kind === 'chicken' ? 14 : kind === 'person' ? 7.5 : 4;
  }

  /** Poses everyone in sight; whoever is indoors or too far away shrinks to nothing. */
  draw(elapsed: number, viewer: LifeGroundPoint | undefined, reach: number): void {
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
      this.matrix.compose(w.position, this.turn, this.scale);
      this.mesh.setMatrixAt(i, this.matrix);
      this.stride.setXY(i, beat * this.gait, w.stride);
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

/** Simple voxel bodies for every walker, one draw call per kind of body. */
export class LifeCast {
  readonly meshes: readonly THREE.InstancedMesh[];
  private readonly troupes: readonly LifeTroupe[];
  private readonly material = createLifeBodyMaterial();

  constructor(walkers: readonly LifeWalker[]) {
    const kindOf = (w: LifeWalker): string => (LIFE_BODIES[w.role] ? w.role : 'person');
    this.troupes = Object.keys(LIFE_BODIES)
      .map((kind) => ({ kind, members: walkers.filter((w) => kindOf(w) === kind) }))
      .filter(({ members }) => members.length > 0)
      .map(({ kind, members }) => new LifeTroupe(kind, this.material, members));
    this.meshes = this.troupes.map((t) => t.mesh);
  }

  draw(elapsed: number, viewer: LifeGroundPoint | undefined, reach: number): void {
    for (let i = 0; i < this.troupes.length; i += 1) this.troupes[i]!.draw(elapsed, viewer, reach);
  }

  dispose(): void {
    for (const troupe of this.troupes) troupe.dispose();
    this.material.dispose();
  }
}
