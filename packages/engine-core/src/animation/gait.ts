import type { GaitProfile } from './gaitProfiles';
import {
  type ContactCue,
  type FootLockWindow,
  type GaitFoot,
  type GaitJointRole,
  type GaitSpec,
  type JointTrack,
  type TransformKeyframe,
} from './contract';
import { EPS, IkConstraintError, travelPoint } from './footLock';
import type { Vec3 } from '../model/identity';

const TAU = Math.PI * 2;
const WINDOW_EPS = 1e-6;
const SAFE_REACH_RATIO = 0.965;

export type FootTrajectory = (
  limb: string,
  phase: number,
  rest: Vec3,
) => { readonly offset: Vec3; readonly yaw?: number };

interface GaitRigMetrics {
  readonly legLength: number;
  readonly legScale: number;
  readonly hipHalfWidth: number;
  readonly maxReach: number;
  readonly minReach: number;
  readonly hipHeight: number;
}

/** One touchdown of one foot, whether or not the gait binds a sound to it. */
interface GaitContact {
  readonly time: number;
  readonly foot: string;
  readonly side: GaitFoot['side'];
  readonly anchor: string;
}

interface GaitContactSchedule {
  readonly yawRate: number;
  readonly leftOff: number;
  readonly rightOff: number;
  readonly phases: ReadonlyMap<string, number>;
  readonly windows: Readonly<Record<string, readonly FootLockWindow[]>>;
  readonly contacts: readonly GaitContact[];
  readonly cues: readonly ContactCue[];
  readonly groundVelocity: Vec3;
  readonly stride: number;
  readonly legScale: number;
  readonly duty: number;
  readonly dir: readonly [number, number];
}

interface GaitSynthesis {
  readonly yawRate: number;
  readonly roll?: { joint: string; start: number; end: number };
  readonly tracks: readonly JointTrack[];
  readonly footContacts: Readonly<Record<string, readonly FootLockWindow[]>>;
  readonly trajectory: FootTrajectory;
  readonly cues: readonly ContactCue[];
  readonly groundVelocity: Vec3;
}

const wrap01 = (v: number): number => ((v % 1) + 1) % 1;

const hasTravelDir = (base: GaitProfile): boolean =>
  base.direction !== undefined && Math.hypot(base.direction[0], base.direction[2]) > EPS;

type GaitOptionalField = Exclude<keyof GaitSpec, 'kind' | 'joints' | 'feet'>;

/** Canonical mapping from authored gait property names to optional GaitSpec inputs. */
export const GAIT_INPUT_FIELDS = {
  stride: 'stride',
  lift: 'lift',
  bounce: 'bounce',
  hip_sway: 'hipSway',
  counter_twist: 'counterTwist',
  lean: 'lean',
  arm_swing: 'armSwing',
  stance_duty: 'stanceDuty',
  phase_offset: 'phaseOffset',
  speed: 'speed',
  direction: 'direction',
  footstep_sound: 'footstepSound',
} as const satisfies Readonly<Record<string, GaitOptionalField>>;

type GaitInputProperty = keyof typeof GAIT_INPUT_FIELDS;

const BIPED_UPPER_BODY_PROPS = [
  'arm_swing',
  'counter_twist',
] as const satisfies readonly GaitInputProperty[];
const TRAVEL_PROPS = ['speed', 'direction'] as const satisfies readonly GaitInputProperty[];
const IN_PLACE_PROPS = [
  'stride',
  'lift',
  'hip_sway',
  'phase_offset',
  ...TRAVEL_PROPS,
] as const satisfies readonly GaitInputProperty[];
const FLIGHT_COMMON_PROPS = [
  'stride',
  'hip_sway',
  'stance_duty',
  'phase_offset',
  ...TRAVEL_PROPS,
] as const satisfies readonly GaitInputProperty[];

export const inactiveGaitProperties = (p: GaitProfile): readonly GaitInputProperty[] => {
  if (p.operation === 'indexed') return [];
  if (p.operation !== 'stride') return TRAVEL_PROPS;
  const mode = p.flightMode ?? 'none';
  if (mode !== 'none') {
    const modeUnused: readonly GaitInputProperty[] =
      mode === 'dodge' ? ['bounce'] : mode === 'land' ? [] : ['lift'];
    return [...BIPED_UPPER_BODY_PROPS, ...FLIGHT_COMMON_PROPS, ...modeUnused];
  }
  const canTravel = hasTravelDir(p) && p.stanceDuty > 0 && p.stanceDuty < 1 - WINDOW_EPS;
  return canTravel ? BIPED_UPPER_BODY_PROPS : [...BIPED_UPPER_BODY_PROPS, ...IN_PLACE_PROPS];
};

/** Format the canonical invalid-property diagnostic for an inactive gait input. */
export const inactiveGaitPropertyMessage = (
  kind: string,
  prop: GaitInputProperty | 'left_foot_anchor' | 'right_foot_anchor',
): string => {
  if (prop === 'arm_swing' || prop === 'counter_twist')
    return `Gait property "${prop}" is inactive on lower-body biped preset "${kind}"; compose upper-body motion in a separate layer.`;
  if (prop === 'footstep_sound')
    return `Gait property "${prop}" is inactive on preset "${kind}" because no bound foot emits a contact edge; remove it or choose a contacting clip.`;
  if (prop === 'left_foot_anchor' || prop === 'right_foot_anchor')
    return `Gait property "${prop}" is inactive on preset "${kind}" because the ${prop === 'left_foot_anchor' ? 'left' : 'right'} foot emits no contact edge; remove it or bind a contacting foot.`;
  return `Gait property "${prop}" is inactive on preset "${kind}"; remove it or choose a compatible preset.`;
};

const resolveTravelDir = (spec: GaitSpec, base: GaitProfile): readonly [number, number] => {
  const [x, , z] = spec.direction ?? base.direction ?? [0, 0, -1];
  const len = Math.hypot(x, z);
  return len > EPS ? [x / len, z / len] : [0, 0];
};

const createContactWindows = (duty: number, offset: number): readonly FootLockWindow[] => {
  if (duty <= 0) return [];
  if (duty >= 1 - WINDOW_EPS) return [{ start: 0, end: 1 }];
  const start = wrap01(offset);
  const end = start + duty;
  return end <= 1 + WINDOW_EPS
    ? [{ start, end: Math.min(1, end) }]
    : [
        { start, end: 1 },
        { start: 0, end: end - 1 },
      ];
};

const mergeWindows = (windows: readonly FootLockWindow[]): FootLockWindow[] => {
  if (windows.length === 0) return [];
  const sorted = [...windows].sort((a, b) => a.start - b.start);
  const merged: FootLockWindow[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur.start <= prev.end + WINDOW_EPS) {
      merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, cur.end) };
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
};

/** Exactly one time per swing->stance touchdown edge (no duplicates across wrap seams). */
const touchdownTimes = (
  windows: readonly FootLockWindow[],
  duration: number,
  loop: boolean,
): number[] => {
  const merged = mergeWindows(windows);
  if (merged.length === 0) return [];
  const first = merged[0]!;
  const last = merged[merged.length - 1]!;
  if (merged.length === 1 && first.start <= WINDOW_EPS && first.end >= 1 - WINDOW_EPS) return [];
  const wraps =
    loop && merged.length >= 2 && first.start <= WINDOW_EPS && last.end >= 1 - WINDOW_EPS;
  if (wraps && merged.length === 2 && first.end >= last.start - WINDOW_EPS) return [];
  const startsGrounded = wraps || (!loop && first.start <= WINDOW_EPS);
  return merged.slice(startsGrounded ? 1 : 0).map((w) => Number((w.start * duration).toFixed(6)));
};

const flightModeWindows = (
  mode: NonNullable<GaitProfile['flightMode']>,
): readonly FootLockWindow[] => {
  if (mode === 'jump') return [{ start: 0, end: 0.25 }];
  if (mode === 'fall') return [];
  if (mode === 'land') return [{ start: 0.18, end: 1 }];
  return [
    { start: 0, end: 0.15 },
    { start: 0.65, end: 1 },
  ];
};

const computeStrideAndVelocity = (
  spec: GaitSpec,
  base: GaitProfile,
  duty: number,
  dir: readonly [number, number],
  duration: number,
  rig: GaitRigMetrics,
): {
  readonly legScale: number;
  readonly stride: number;
  readonly groundVelocity: Vec3;
} => {
  const biped = spec.profile.operation === 'stride';
  const legScale =
    biped || spec.profile.operation === 'indexed'
      ? base.referenceLength
        ? rig.legLength / base.referenceLength
        : rig.legScale
      : 1;
  const mode = base.flightMode ?? 'none';
  const dirLen = Math.hypot(dir[0], dir[1]);
  const rawCrouch = (base.crouchDrop ?? 0) * legScale;
  const crouchDrop = Math.min(rawCrouch, rig.hipHeight * 0.48);
  if (
    base.operation === 'avian' ||
    mode !== 'none' ||
    dirLen <= EPS ||
    duty <= 0 ||
    duty >= 1 - WINDOW_EPS
  ) {
    const rawStride = (spec.stride ?? base.stride) * legScale;
    return {
      legScale,
      stride: biped && mode === 'none' ? rawStride : 0,
      groundVelocity: [0, 0, 0],
    };
  }
  const safeReach = rig.maxReach * SAFE_REACH_RATIO;
  const baseHipToSole = Math.max(0.45 * rig.maxReach, rig.hipHeight - crouchDrop);
  const reachHalf =
    Math.sqrt(Math.max(0, safeReach * safeReach - baseHipToSole * baseHipToSole)) * 0.94;
  const lateralCap = Math.abs(dir[0]) > 0.5 ? rig.hipHalfWidth * 0.92 : Infinity;
  const capHalf = Math.min(reachHalf, lateralCap);
  const rawStride =
    spec.speed !== undefined
      ? spec.speed * duty * duration
      : (spec.stride ?? base.stride) * legScale;
  const stride = !biped ? rawStride : Math.max(0, Math.min(rawStride, capHalf * 2));
  const speed = stride / (duty * duration);
  return {
    legScale,
    stride,
    groundVelocity: [dir[0] * speed, 0, dir[1] * speed],
  };
};

const assertGaitInputs = (spec: GaitSpec): void => {
  for (const prop of inactiveGaitProperties(spec.profile)) {
    if (spec[GAIT_INPUT_FIELDS[prop]] !== undefined) {
      throw new IkConstraintError(
        'asset.invalid-property',
        spec.kind,
        -1,
        0,
        inactiveGaitPropertyMessage(spec.kind, prop),
      );
    }
  }
  if (spec.speed !== undefined && spec.stride !== undefined) {
    throw new IkConstraintError(
      'asset.invalid-property',
      spec.kind,
      -1,
      0,
      `Gait preset "${spec.kind}" cannot specify both "speed" and "stride".`,
    );
  }
};

const validateContacts = (
  spec: GaitSpec,
  windows: GaitContactSchedule['windows'],
  duty: number,
) => {
  const invalid = (msg: string): never => {
    throw new IkConstraintError('asset.invalid-gait-contact', spec.kind, -1, 0, msg);
  };
  if (
    spec.feet.length < 2 ||
    spec.feet.length > 8 ||
    spec.feet.length % 2 ||
    Object.keys(windows).length !== spec.feet.length
  )
    invalid('Expected one to four ordered pairs of distinct contacts.');
  if ((spec.lift ?? 0) < 0) invalid('Contact lift cannot be negative.');
  if (!(duty > EPS && duty < 1 - EPS) || spec.feet.some((f) => !(f.phase >= 0 && f.phase < 1)))
    invalid('Contact phases must be in [0,1) and stance duty in (0,1).');
  for (const [a, b] of spec.neighbors ?? []) {
    if (a === b || !windows[a] || !windows[b]) invalid('Expected two distinct bound neighbors.');
    // Both lift together exactly where the union of their stance windows has a gap.
    const union = mergeWindows([...windows[a]!, ...windows[b]!]);
    if (union.length !== 1 || union[0]!.start > EPS || union[0]!.end < 1 - EPS)
      invalid(`Adjacent contacts ${a} and ${b} lift together.`);
  }
};

/** Validate support requirement and build the single contact schedule shared by solver, gate, and cues. */
export const resolveGaitContactSchedule = (
  spec: GaitSpec,
  duration: number,
  loop = true,
  rig?: GaitRigMetrics,
): GaitContactSchedule => {
  const base: GaitProfile = spec.profile;
  assertGaitInputs(spec);
  const duty = Math.max(0, Math.min(1, spec.stanceDuty ?? base.stanceDuty));
  const dir = resolveTravelDir(spec, base);
  const windows: Record<string, readonly FootLockWindow[]> = Object.create(null);
  const phases = new Map<string, number>();
  const leftOff = spec.phaseOffset ?? base.phaseOffset ?? 0;
  const rightOff =
    base.operation === 'stride' ? wrap01(leftOff + (base.rightOffset ?? 0.5)) : leftOff;
  const mode = base.flightMode ?? 'none';
  for (const f of spec.feet) {
    const offset =
      spec.profile.operation === 'indexed'
        ? f.phase + leftOff
        : f.side === 'left'
          ? leftOff
          : rightOff;
    phases.set(f.limb, offset);
    windows[f.limb] =
      mode === 'none' ? createContactWindows(duty, offset) : flightModeWindows(mode);
  }
  if (spec.profile.operation === 'indexed') validateContacts(spec, windows, duty);
  if (base.requiresSupport && mode === 'none' && duty <= 0) {
    throw new IkConstraintError(
      'asset.invalid-gait-contact',
      spec.kind,
      -1,
      0,
      `Gait "${spec.kind}" requires at least one ground support window (stance_duty > 0).`,
    );
  }
  const hasSupportWindow = Object.values(windows).some((ws) => ws.length > 0);
  if (base.requiresSupport && !hasSupportWindow) {
    throw new IkConstraintError(
      'asset.invalid-gait-contact',
      spec.kind,
      -1,
      0,
      `Gait "${spec.kind}" requires at least one bound foot limb with a support window.`,
    );
  }

  const kin = rig
    ? computeStrideAndVelocity(spec, base, duty, dir, duration, rig)
    : { groundVelocity: [0, 0, 0] as const, stride: 0, legScale: 1 };
  const contacts =
    base.operation === 'avian'
      ? []
      : spec.feet
          .flatMap(({ limb, side, pair, anchor }) =>
            touchdownTimes(windows[limb]!, duration, loop).map((time) => ({
              time,
              side,
              foot: `${pair}:${side}`,
              anchor,
            })),
          )
          .sort((a, b) => a.time - b.time);
  const cues: ContactCue[] = contacts.map(({ time, foot, anchor }) => ({
    time,
    foot,
    anchor,
    semantic: 'footstep',
    kind: spec.footstepSound === undefined ? 'event' : 'sound',
    name: spec.footstepSound ?? 'contact',
  }));

  return {
    windows,
    leftOff,
    rightOff,
    phases,
    yawRate: ((spec.turn ?? 0) * Math.PI) / 180 / duration,
    contacts,
    cues,
    groundVelocity: kin.groundVelocity,
    stride: kin.stride,
    legScale: kin.legScale,
    duty,
    dir,
  };
};

const evaluateBipedFootOffset = (
  p: BipedFrameParams,
  u: number,
  side: -1 | 1,
): { offset: Vec3; grounded: boolean } => {
  const { stride, duty, dir, leftOff, rightOff } = p.schedule;
  const baseX = side * p.footSpread;
  const baseZ = -p.footForward;
  if (stride <= EPS || duty >= 1 - WINDOW_EPS) {
    return { offset: [baseX, 0, baseZ], grounded: duty > 0 };
  }
  const phase = wrap01(u - (side === -1 ? leftOff : rightOff));
  const grounded = phase < duty;
  const swing = grounded ? 0 : (phase - duty) / Math.max(0.05, 1 - duty);
  const half = 0.5 * stride;
  const along = grounded
    ? half - (phase / duty) * stride
    : -half + (0.5 - 0.5 * Math.cos(Math.PI * swing)) * stride;
  const y = grounded ? 0 : Math.sin(Math.PI * swing) * p.lift;
  return {
    offset: [baseX + dir[0] * along, y, baseZ + dir[1] * along],
    grounded,
  };
};

const clampLegReachY = (hipHeight: number, pelvisDeltaY: number, targetLegDist: number): number =>
  Math.max(0, hipHeight + pelvisDeltaY - targetLegDist);

const evaluateFlightSample = (
  p: BipedFrameParams,
  u: number,
  sideSign: -1 | 1,
): {
  readonly pelvisY: number;
  readonly pelvisPitch: number;
  readonly offset: Vec3;
} => {
  const { mode, lift, bounce, rig, footSpread, safeReach } = p;
  const legScale = p.schedule.legScale;
  const tuckReach = Math.max(rig.minReach + 0.4 * legScale, Math.min(safeReach * 0.8, safeReach));
  const crouchBase = Math.min(p.crouchDrop, rig.hipHeight * 0.45);
  const baseX = sideSign * footSpread;

  if (mode === 'jump') {
    if (u <= 0.25) {
      const s = u / 0.25;
      const dip = -crouchBase - Math.sin(Math.PI * s) * 1.45 * legScale;
      return {
        pelvisY: dip,
        pelvisPitch: -8 * Math.sin(Math.PI * s),
        offset: [baseX, 0, 0],
      };
    }
    const f = (u - 0.25) / 0.75;
    const arc = -crouchBase * (1 - f) + Math.sin(Math.PI * Math.min(1, f * 0.92)) * bounce;
    const footY = clampLegReachY(rig.hipHeight, arc, tuckReach);
    return {
      pelvisY: arc,
      pelvisPitch: -6 * Math.sin(Math.PI * f),
      offset: [baseX, footY, Math.sin(Math.PI * f) * 1.2 * legScale],
    };
  }
  if (mode === 'fall') {
    const bob = 1.6 * legScale + Math.sin(TAU * u) * bounce * 0.45;
    const footY = clampLegReachY(rig.hipHeight, bob, tuckReach);
    return {
      pelvisY: bob,
      pelvisPitch: -5 - Math.sin(TAU * u) * 2,
      offset: [baseX, footY, 0.9 * legScale + sideSign * 0.5 * legScale],
    };
  }
  if (mode === 'land') {
    if (u < 0.18) {
      const f = u / 0.18;
      const pelvisY = (1 - f) * 1.4 * legScale;
      const footY = (1 - f) * lift * 0.8;
      return { pelvisY, pelvisPitch: -6 * (1 - f), offset: [baseX, footY, 0] };
    }
    const r = (u - 0.18) / 0.82;
    const absorb = Math.sin(Math.PI * Math.min(1, r)) * bounce;
    return {
      pelvisY: -crouchBase - absorb,
      pelvisPitch: -10 * Math.sin(Math.PI * r),
      offset: [baseX, 0, 0],
    };
  }
  // dodge recovery: start stance -> low tucked dash flight -> landing recovery
  if (u <= 0.15) {
    const s = u / 0.15;
    return {
      pelvisY: -crouchBase - s * 1.2 * legScale,
      pelvisPitch: -14 * s,
      offset: [baseX, 0, 0],
    };
  }
  if (u < 0.65) {
    const f = (u - 0.15) / 0.5;
    const pelvisY = -1.6 * legScale - Math.sin(Math.PI * f) * 0.5 * legScale;
    const liftY = Math.sin(Math.PI * f) * lift;
    const zShift = Math.sin(TAU * f) * 0.9 * legScale;
    return {
      pelvisY,
      pelvisPitch: -22 * Math.sin(Math.PI * f),
      offset: [baseX, liftY, zShift],
    };
  }
  const r = (u - 0.65) / 0.35;
  const absorb = (1 - r) * 1.8 * legScale;
  return {
    pelvisY: -crouchBase - absorb,
    pelvisPitch: -12 * (1 - r),
    offset: [baseX, 0, 0],
  };
};

const BODY_TRACKS = [
  ['pelvis', 'position'],
  ['pelvis', 'rotation'],
  ['torso', 'rotation'],
] as const;
const ARM_TRACKS = [
  ['arm_l', 'rotation'],
  ['arm_r', 'rotation'],
] as const;

const sampleTracks = (
  spec: GaitSpec,
  duration: number,
  steps: number,
  loop: boolean,
  roles: readonly (readonly [GaitJointRole, JointTrack['property']])[],
  sample: (phase: number) => readonly Vec3[],
): JointTrack[] => {
  const indexed = spec.profile.operation === 'indexed';
  const curve = { kind: 'linear' } as const;
  const keys: TransformKeyframe[][] = roles.map(() => []);
  for (let i = 0; i <= steps; i++) {
    const phase = i / steps;
    const time = indexed ? (duration * i) / steps : Number((phase * duration).toFixed(6));
    const values = sample(loop && i === steps ? 0 : phase);
    values.forEach((value, k) => keys[k]!.push({ time, value, curve }));
  }
  return roles.flatMap(([role, property], i) => {
    const jointId = spec.joints[role];
    return jointId === null ? [] : [{ jointId, property, keys: keys[i]! }];
  });
};

interface BipedFrameParams {
  readonly mode: NonNullable<GaitProfile['flightMode']>;
  readonly schedule: GaitContactSchedule;
  readonly lift: number;
  readonly bounce: number;
  readonly hipSway: number;
  readonly crouchDrop: number;
  readonly footForward: number;
  readonly footSpread: number;
  readonly safeReach: number;
  readonly rig: GaitRigMetrics;
}

const evaluateBipedFrame = (p: BipedFrameParams, u: number, lean: number): readonly Vec3[] => {
  const frame = (x: number, y: number, pitch: number, roll: number): readonly Vec3[] => [
    [x, y, 0],
    [pitch, 0, roll],
    [-lean * 0.75, 0, -roll * 0.5],
    [0, 0, 0],
    [0, 0, 0],
  ];
  if (p.mode !== 'none') {
    const { pelvisY, pelvisPitch } = evaluateFlightSample(p, u, -1);
    return frame(0, pelvisY, pelvisPitch, 0);
  }
  const a = TAU * u;
  const moving = p.schedule.stride > EPS;
  const swayX = moving ? Math.sin(a) * (p.hipSway * 0.04 * p.schedule.legScale) : 0;
  const roll = moving ? Math.sin(a) * p.hipSway * 0.65 : 0;
  let y = -p.crouchDrop - Math.cos(2 * a) * p.bounce;
  for (const side of [-1, 1] as const) {
    const { offset, grounded } = evaluateBipedFootOffset(p, u, side);
    if (!grounded) continue;
    const hx = offset[0] - swayX;
    const hz = offset[2];
    const capY =
      Math.sqrt(Math.max(0, p.safeReach * p.safeReach - hx * hx - hz * hz)) - p.rig.hipHeight;
    if (y > capY) y = capY;
  }
  return frame(swayX, y, -lean * 0.25, roll);
};

const compileBipedGait = (
  spec: GaitSpec,
  base: GaitProfile,
  schedule: GaitContactSchedule,
  duration: number,
  steps: number,
  loop: boolean,
  rig: GaitRigMetrics,
): GaitSynthesis => {
  const mode = base.flightMode ?? 'none';
  const lean = spec.lean ?? base.lean;
  const params: BipedFrameParams = {
    mode,
    schedule,
    lift: (spec.lift ?? base.lift) * schedule.legScale,
    bounce: (spec.bounce ?? base.bounce) * schedule.legScale,
    hipSway: spec.hipSway ?? base.hipSway,
    crouchDrop: Math.min((base.crouchDrop ?? 0) * schedule.legScale, rig.hipHeight * 0.48),
    footForward: (base.footForward ?? 0) * rig.legLength,
    footSpread: (base.footSpread ?? 0) * rig.legLength,
    safeReach: rig.maxReach * SAFE_REACH_RATIO,
    rig,
  };
  const left = spec.feet.find((f) => f.side === 'left')?.limb;
  const foot = mode === 'none' ? evaluateBipedFootOffset : evaluateFlightSample;
  return {
    ...(mode === 'dodge' &&
      left &&
      spec.joints.pelvis && {
        roll: {
          joint: spec.joints.pelvis,
          start: schedule.windows[left]![0]!.end,
          end: schedule.windows[left]![1]!.start,
        },
      }),
    tracks: sampleTracks(spec, duration, steps, loop, [...BODY_TRACKS, ...ARM_TRACKS], (u) =>
      evaluateBipedFrame(params, u, lean),
    ),
    footContacts: schedule.windows,
    trajectory: (limb, phase) => {
      const u = loop ? wrap01(phase) : Math.max(0, Math.min(1, phase));
      return { offset: foot(params, u, limb === left ? -1 : 1).offset };
    },
    cues: schedule.cues,
    groundVelocity: schedule.groundVelocity,
    yawRate: schedule.yawRate,
  };
};

// Constant body-frame twist. A planted paw is the inverse cycle transform
// applied to its fixed mid-stance position, including the bind lever arm.
const compileIndexed = (
  spec: GaitSpec,
  base: GaitProfile,
  schedule: GaitContactSchedule,
  duration: number,
  steps: number,
): GaitSynthesis => {
  const { duty, legScale, groundVelocity } = schedule;
  const turn = schedule.yawRate * duration;
  const trajectory: FootTrajectory = (limb, phase, [x, , z]) => {
    const p = wrap01(phase - schedule.phases.get(limb)!);
    const u = Math.max(0, (p - duty) / (1 - duty));
    const t = duty / 2 - p + u * u * (3 - 2 * u);
    return {
      yaw: turn * t,
      offset: travelPoint(
        [x, Math.sin(Math.PI * u) ** 2 * (spec.lift ?? base.lift) * legScale, z],
        groundVelocity,
        schedule.yawRate,
        t * duration,
      ),
    };
  };
  const bounce = (spec.bounce ?? base.bounce) * legScale;
  const tracks = sampleTracks(spec, duration, steps, false, BODY_TRACKS, (u) => {
    const a = TAU * (u - (spec.phaseOffset ?? 0));
    const twist = (spec.counterTwist ?? 0) * Math.sin(a);
    return [
      [0, -legScale - bounce * Math.cos(2 * a - TAU * duty), 0],
      [0, twist, Math.sin(a) * (spec.hipSway ?? 0)],
      [spec.lean ?? 0, -twist, 0],
    ];
  });
  return {
    tracks,
    cues: schedule.cues,
    groundVelocity,
    yawRate: schedule.yawRate,
    footContacts: schedule.windows,
    trajectory,
  };
};

/** Compile procedural locomotion into joint tracks, foot targets, contacts, and contact-edge cues. */
export const compileGait = (
  spec: GaitSpec,
  duration: number,
  fps = 30,
  loop = true,
  rig?: GaitRigMetrics,
): GaitSynthesis => {
  const base: GaitProfile = spec.profile;
  const steps = Math.max(12, Math.round(duration * Math.max(12, fps)));
  const schedule = resolveGaitContactSchedule(spec, duration, loop, rig);
  // Indexed turns need enough samples to keep planted feet within the drift tolerance.
  if (base.operation === 'indexed')
    return compileIndexed(spec, base, schedule, duration, Math.max(16, steps));
  if (base.operation === 'stride') {
    if (!rig)
      throw new IkConstraintError(
        'asset.invalid-gait-contact',
        spec.kind,
        -1,
        0,
        'A stride requires bound legs.',
      );
    return compileBipedGait(spec, base, schedule, duration, steps, loop, rig);
  }
  const p = {
    stride: spec.stride ?? base.stride,
    lift: spec.lift ?? base.lift,
    bounce: spec.bounce ?? base.bounce,
    hipSway: spec.hipSway ?? base.hipSway,
    counterTwist: spec.counterTwist ?? base.counterTwist,
    lean: spec.lean ?? base.lean,
    armSwing: spec.armSwing ?? base.armSwing,
  };
  const avian = base.operation === 'avian';
  const swingScale = Math.min(48, p.stride * 3.4);
  const liftScale = Math.max(0.6, p.lift / 2.5);
  const tracks = sampleTracks(
    spec,
    duration,
    steps,
    loop,
    [
      ...BODY_TRACKS,
      ['thigh_l', 'rotation'],
      ['shin_l', 'rotation'],
      ['thigh_r', 'rotation'],
      ['shin_r', 'rotation'],
      ...ARM_TRACKS,
    ],
    (u) => {
      const a = TAU * wrap01(u - schedule.leftOff);
      const sin = Math.sin(a);
      const cos = Math.cos(a);
      const bounce = sin * p.bounce;
      const roll = sin * p.hipSway;
      const thigh = sin * swingScale;
      const shin = Math.max(0, -cos) * swingScale * 0.9 * liftScale;
      const arm = sin * p.armSwing;
      return [
        [sin * (p.hipSway * 0.08), avian ? bounce : Math.max(-0.4 * p.bounce, bounce), 0],
        [-p.lean * 0.25, cos * (p.counterTwist * 0.45), roll],
        [-p.lean * 0.75, -cos * p.counterTwist, -roll * 0.5],
        [thigh, 0, 0],
        [shin, 0, 0],
        [thigh, 0, 0],
        [shin, 0, 0],
        avian ? [0, 0, arm] : [arm, 0, 0],
        avian ? [0, 0, -arm] : [arm, 0, 0],
      ];
    },
  );
  const { duty, leftOff } = schedule;
  const trajectory: FootTrajectory = (_, phase) => {
    const t = wrap01(phase - leftOff);
    const half = 0.5 * p.stride;
    if (t < duty) return { offset: [0, 0, -half + (t / duty) * p.stride] };
    const u = (t - duty) / Math.max(0.05, 1 - duty);
    return { offset: [0, Math.sin(Math.PI * u) * p.lift, half - u * p.stride] };
  };
  return {
    tracks,
    footContacts: schedule.windows,
    trajectory,
    cues: schedule.cues,
    groundVelocity: schedule.groundVelocity,
    yawRate: schedule.yawRate,
  };
};
