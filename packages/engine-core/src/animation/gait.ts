import {
  GAIT_PRESETS,
  GAIT_REFERENCE_LEG_LENGTH,
  type GaitKind,
  type GaitPreset,
} from '../../../library/sdk/language/gait';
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

export interface GaitRigMetrics {
  readonly legLength: number;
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
  readonly phases: ReadonlyMap<string, number>;
  readonly windows: Readonly<Record<string, readonly FootLockWindow[]>>;
  readonly contacts: readonly GaitContact[];
  readonly cues: readonly ContactCue[];
  readonly cycleDisplacement: Vec3;
  readonly groundVelocity: Vec3;
  readonly speed: number;
  readonly stride: number;
  readonly legScale: number;
  readonly duty: number;
  readonly dir: readonly [number, number];
}

interface GaitSynthesis {
  readonly tracks: readonly JointTrack[];
  readonly footContacts: Readonly<Record<string, readonly FootLockWindow[]>>;
  readonly trajectory: FootTrajectory;
  readonly cues: readonly ContactCue[];
  readonly cycleDisplacement: Vec3;
  readonly groundVelocity: Vec3;
  readonly speed: number;
  readonly stride: number;
  readonly legScale: number;
}

const DEFAULT_RIG_METRICS: GaitRigMetrics = {
  legLength: GAIT_REFERENCE_LEG_LENGTH,
  hipHalfWidth: 2,
  maxReach: GAIT_REFERENCE_LEG_LENGTH,
  minReach: 1.5,
  hipHeight: GAIT_REFERENCE_LEG_LENGTH,
};

const wrap01 = (v: number): number => ((v % 1) + 1) % 1;

const hasTravelDir = (base: GaitPreset): boolean =>
  base.travelDir !== undefined && Math.hypot(base.travelDir[0], base.travelDir[1]) > EPS;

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

const isBipedTrajectory = (kind: GaitKind): boolean => {
  const p = GAIT_PRESETS[kind];
  return kind !== 'indexed' && !p.hop && !p.avian;
};

/** Return authoring property names ignored by the preset's actual trajectory synthesizer. */
export const inactiveGaitProperties = (kind: GaitKind): readonly GaitInputProperty[] => {
  const p: GaitPreset = GAIT_PRESETS[kind];
  if (kind === 'indexed') return [];
  if (!isBipedTrajectory(kind)) return TRAVEL_PROPS;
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
  kind: GaitKind,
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

const resolveFootOffsets = (
  spec: GaitSpec,
  base: GaitPreset,
): { readonly leftOff: number; readonly rightOff: number } => {
  const leftOff = spec.phaseOffset ?? base.phaseOffset ?? 0;
  const rightOff = base.hop || base.avian ? leftOff : wrap01(leftOff + (base.rightOffset ?? 0.5));
  return { leftOff, rightOff };
};

const resolveTravelDir = (spec: GaitSpec, base: GaitPreset): readonly [number, number] => {
  if (spec.direction) {
    const len = Math.hypot(spec.direction[0], spec.direction[2]);
    return len > EPS ? [spec.direction[0] / len, spec.direction[2] / len] : [0, 0];
  }
  const d = base.travelDir ?? [0, -1];
  const len = Math.hypot(d[0], d[1]);
  return len > EPS ? [d[0] / len, d[1] / len] : [0, 0];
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
  mode: NonNullable<GaitPreset['flightMode']>,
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
  base: GaitPreset,
  duty: number,
  dir: readonly [number, number],
  duration: number,
  rig: GaitRigMetrics,
): {
  readonly legScale: number;
  readonly stride: number;
  readonly speed: number;
  readonly cycleDisplacement: Vec3;
  readonly groundVelocity: Vec3;
  readonly crouchDrop: number;
} => {
  const biped = isBipedTrajectory(spec.kind);
  const legScale = biped || spec.kind === 'indexed' ? rig.legLength / GAIT_REFERENCE_LEG_LENGTH : 1;
  const mode = base.flightMode ?? 'none';
  const dirLen = Math.hypot(dir[0], dir[1]);
  const rawCrouch = (base.crouchDrop ?? 0) * legScale;
  const crouchDrop = Math.min(rawCrouch, rig.hipHeight * 0.48);
  if (
    (!biped && spec.kind !== 'indexed') ||
    mode !== 'none' ||
    dirLen <= EPS ||
    duty <= 0 ||
    duty >= 1 - WINDOW_EPS
  ) {
    const rawStride = (spec.stride ?? base.stride) * legScale;
    return {
      legScale,
      stride: biped && mode === 'none' ? rawStride : 0,
      speed: 0,
      cycleDisplacement: [0, 0, 0],
      groundVelocity: [0, 0, 0],
      crouchDrop,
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
  const stride =
    spec.kind === 'indexed' ? rawStride : Math.max(0, Math.min(rawStride, capHalf * 2));
  const speed = duration > EPS ? stride / (duty * duration) : 0;
  const cycleDist = speed * duration;
  const dx = dir[0] * cycleDist;
  const dz = dir[1] * cycleDist;
  return {
    legScale,
    stride,
    speed,
    cycleDisplacement: [dx, 0, dz],
    groundVelocity: [dx / duration, 0, dz / duration],
    crouchDrop,
  };
};

const bilateralLimb = (spec: GaitSpec, side: GaitFoot['side']) =>
  spec.feet.find((f) => f.side === side)?.limb;

const assertGaitInputs = (spec: GaitSpec): void => {
  for (const prop of inactiveGaitProperties(spec.kind)) {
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
  rig: GaitRigMetrics = DEFAULT_RIG_METRICS,
): GaitContactSchedule => {
  const base: GaitPreset = GAIT_PRESETS[spec.kind];
  const safeDur = Math.max(0.1, duration);
  assertGaitInputs(spec);
  const duty = Math.max(0, Math.min(1, spec.stanceDuty ?? base.stanceDuty));
  const dir = resolveTravelDir(spec, base);
  const windows: Record<string, readonly FootLockWindow[]> = Object.create(null);
  const phases = new Map<string, number>();
  const { leftOff, rightOff } = resolveFootOffsets(spec, base);
  const mode = base.flightMode ?? 'none';
  for (const f of spec.feet) {
    const offset =
      spec.kind === 'indexed' ? f.phase + leftOff : f.side === 'left' ? leftOff : rightOff;
    phases.set(f.limb, offset);
    windows[f.limb] =
      mode === 'none' ? createContactWindows(duty, offset) : flightModeWindows(mode);
  }
  if (spec.kind === 'indexed') validateContacts(spec, windows, duty);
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

  const kin = computeStrideAndVelocity(spec, base, duty, dir, safeDur, rig);
  const contacts = base.avian
    ? []
    : spec.feet
        .flatMap(({ limb, side, pair, anchor }) =>
          touchdownTimes(windows[limb]!, safeDur, loop).map((time) => ({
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
    phases,
    yawRate: ((spec.turn ?? 0) * Math.PI) / 180 / safeDur,
    contacts,
    cues,
    cycleDisplacement: kin.cycleDisplacement,
    groundVelocity: kin.groundVelocity,
    speed: kin.speed,
    stride: kin.stride,
    legScale: kin.legScale,
    duty,
    dir,
  };
};

const evaluateHopFlightOffset = (
  phase: number,
  duty: number,
  stride: number,
  lift: number,
): { readonly offset: Vec3; readonly grounded: boolean } => {
  const p = wrap01(phase);
  const halfStride = 0.5 * stride;
  if (duty > 0 && p < duty)
    return { offset: [0, 0, -halfStride + (p / duty) * stride], grounded: true };
  const u = (p - duty) / Math.max(0.05, 1 - duty);
  return { offset: [0, Math.sin(Math.PI * u) * lift, halfStride - u * stride], grounded: false };
};

const evaluateBipedFootOffset = (
  phase: number,
  duty: number,
  stride: number,
  lift: number,
  dir: readonly [number, number],
  sideSign: -1 | 1,
  footForward: number,
  footSpread: number,
): { readonly offset: Vec3; readonly grounded: boolean } => {
  const baseX = sideSign * footSpread;
  const baseZ = -footForward;
  if (stride <= EPS || duty >= 1 - WINDOW_EPS) {
    return { offset: [baseX, 0, baseZ], grounded: duty > 0 };
  }
  const p = wrap01(phase);
  const half = 0.5 * stride;
  if (duty > 0 && p < duty) {
    const along = half - (p / duty) * stride;
    return {
      offset: [baseX + dir[0] * along, 0, baseZ + dir[1] * along],
      grounded: true,
    };
  }
  const u = (p - duty) / Math.max(0.05, 1 - duty);
  const eased = 0.5 - 0.5 * Math.cos(Math.PI * u);
  const along = -half + eased * stride;
  const y = Math.sin(Math.PI * u) * lift;
  return {
    offset: [baseX + dir[0] * along, y, baseZ + dir[1] * along],
    grounded: false,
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
  readonly grounded: boolean;
} => {
  const { mode, lift, bounce, rig, footSpread } = p;
  const legScale = p.schedule.legScale;
  const safeReach = rig.maxReach * SAFE_REACH_RATIO;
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
        grounded: true,
      };
    }
    const f = (u - 0.25) / 0.75;
    const arc = -crouchBase * (1 - f) + Math.sin(Math.PI * Math.min(1, f * 0.92)) * bounce;
    const footY = clampLegReachY(rig.hipHeight, arc, tuckReach);
    return {
      pelvisY: arc,
      pelvisPitch: -6 * Math.sin(Math.PI * f),
      offset: [baseX, footY, Math.sin(Math.PI * f) * 1.2 * legScale],
      grounded: false,
    };
  }
  if (mode === 'fall') {
    const bob = 1.6 * legScale + Math.sin(TAU * u) * bounce * 0.45;
    const footY = clampLegReachY(rig.hipHeight, bob, tuckReach);
    return {
      pelvisY: bob,
      pelvisPitch: -5 - Math.sin(TAU * u) * 2,
      offset: [baseX, footY, 0.9 * legScale + sideSign * 0.5 * legScale],
      grounded: false,
    };
  }
  if (mode === 'land') {
    if (u < 0.18) {
      const f = u / 0.18;
      const pelvisY = (1 - f) * 1.4 * legScale;
      const footY = (1 - f) * lift * 0.8;
      return { pelvisY, pelvisPitch: -6 * (1 - f), offset: [baseX, footY, 0], grounded: false };
    }
    const r = (u - 0.18) / 0.82;
    const absorb = Math.sin(Math.PI * Math.min(1, r)) * bounce;
    return {
      pelvisY: -crouchBase - absorb,
      pelvisPitch: -10 * Math.sin(Math.PI * r),
      offset: [baseX, 0, 0],
      grounded: true,
    };
  }
  // dodge recovery: start stance -> low tucked dash flight -> landing recovery
  if (u <= 0.15) {
    const s = u / 0.15;
    return {
      pelvisY: -crouchBase - s * 1.2 * legScale,
      pelvisPitch: -14 * s,
      offset: [baseX, 0, 0],
      grounded: true,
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
      grounded: false,
    };
  }
  const r = (u - 0.65) / 0.35;
  const absorb = (1 - r) * 1.8 * legScale;
  return {
    pelvisY: -crouchBase - absorb,
    pelvisPitch: -12 * (1 - r),
    offset: [baseX, 0, 0],
    grounded: true,
  };
};

const legAnglesDeg = (
  phase: number,
  swingDeg: number,
  liftRatio: number,
): readonly [number, number] => {
  const a = TAU * phase;
  return [Math.sin(a) * swingDeg, Math.max(0, -Math.cos(a)) * swingDeg * 0.9 * liftRatio];
};

const pushRoleTracks = (
  spec: GaitSpec,
  roleDefs: readonly (readonly [GaitJointRole, JointTrack['property']])[],
  keyBufs: readonly TransformKeyframe[][],
): JointTrack[] => {
  const tracks: JointTrack[] = [];
  for (let k = 0; k < roleDefs.length; k += 1) {
    const [role, property] = roleDefs[k]!;
    const jointId = spec.joints[role];
    if (jointId !== null) tracks.push({ jointId, property, keys: keyBufs[k]! });
  }
  return tracks;
};

const capPelvisForStance = (
  pelvisY: number,
  leftSample: { readonly offset: Vec3; readonly grounded: boolean },
  rightSample: { readonly offset: Vec3; readonly grounded: boolean },
  swayX: number,
  safeReach: number,
  hipHeight: number,
): number => {
  let y = pelvisY;
  for (const sample of [leftSample, rightSample] as const) {
    if (!sample.grounded) continue;
    const hx = sample.offset[0] - swayX;
    const hz = sample.offset[2];
    const capY = Math.sqrt(Math.max(0, safeReach * safeReach - hx * hx - hz * hz)) - hipHeight;
    if (y > capY) y = capY;
  }
  return y;
};

interface BipedFrameParams {
  readonly base: GaitPreset;
  readonly mode: NonNullable<GaitPreset['flightMode']>;
  readonly schedule: GaitContactSchedule;
  readonly leftOff: number;
  readonly rightOff: number;
  readonly lift: number;
  readonly bounce: number;
  readonly hipSway: number;
  readonly crouchDrop: number;
  readonly footForward: number;
  readonly footSpread: number;
  readonly safeReach: number;
  readonly rig: GaitRigMetrics;
}

const evaluateBipedFrame = (p: BipedFrameParams, u: number) => {
  if (p.mode !== 'none') {
    const fl = evaluateFlightSample(p, u, -1);
    const fr = evaluateFlightSample(p, u, 1);
    return {
      pelvisPos: [0, fl.pelvisY, 0] as Vec3,
      pelvisPitch: fl.pelvisPitch,
      pelvisRoll: 0,
      leftSample: { offset: fl.offset, grounded: fl.grounded },
      rightSample: { offset: fr.offset, grounded: fr.grounded },
    };
  }
  const a = TAU * u;
  const moving = p.schedule.stride > EPS;
  const leftSample = evaluateBipedFootOffset(
    u - p.leftOff,
    p.schedule.duty,
    p.schedule.stride,
    p.lift,
    p.schedule.dir,
    -1,
    p.footForward,
    p.footSpread,
  );
  const rightSample = evaluateBipedFootOffset(
    u - p.rightOff,
    p.schedule.duty,
    p.schedule.stride,
    p.lift,
    p.schedule.dir,
    1,
    p.footForward,
    p.footSpread,
  );
  const swayX = moving ? Math.sin(a) * (p.hipSway * 0.04 * p.schedule.legScale) : 0;
  const rawY = -p.crouchDrop - Math.cos(2 * a) * p.bounce;
  return {
    pelvisPos: [
      swayX,
      capPelvisForStance(rawY, leftSample, rightSample, swayX, p.safeReach, p.rig.hipHeight),
      0,
    ] as Vec3,
    pelvisPitch: -p.base.lean * 0.25,
    pelvisRoll: moving ? Math.sin(a) * p.hipSway * 0.65 : 0,
    leftSample,
    rightSample,
  };
};

const evaluateBipedSide = (
  p: BipedFrameParams,
  loop: boolean,
  phase: number,
  sideSign: -1 | 1,
  sideOff: number,
): Vec3 => {
  const u = loop ? wrap01(phase) : Math.max(0, Math.min(1, phase));
  if (p.mode !== 'none') return evaluateFlightSample(p, u, sideSign).offset;
  return evaluateBipedFootOffset(
    u - sideOff,
    p.schedule.duty,
    p.schedule.stride,
    p.lift,
    p.schedule.dir,
    sideSign,
    p.footForward,
    p.footSpread,
  ).offset;
};

const compileBipedGait = (
  spec: GaitSpec,
  base: GaitPreset,
  schedule: GaitContactSchedule,
  safeDur: number,
  steps: number,
  loop: boolean,
  rig: GaitRigMetrics,
): GaitSynthesis => {
  const curve = { kind: 'linear' } as const;
  const mode = base.flightMode ?? 'none';
  const { leftOff, rightOff } = resolveFootOffsets(spec, base);
  const lean = spec.lean ?? base.lean;
  const footForward = (base.footForward ?? 0) * rig.legLength;
  const footSpread = (base.footSpread ?? 0) * rig.legLength;
  const params: BipedFrameParams = {
    base,
    mode,
    schedule,
    leftOff,
    rightOff,
    lift: (spec.lift ?? base.lift) * schedule.legScale,
    bounce: (spec.bounce ?? base.bounce) * schedule.legScale,
    hipSway: spec.hipSway ?? base.hipSway,
    crouchDrop: Math.min((base.crouchDrop ?? 0) * schedule.legScale, rig.hipHeight * 0.48),
    footForward,
    footSpread,
    safeReach: rig.maxReach * SAFE_REACH_RATIO,
    rig,
  };
  const roleDefs: readonly (readonly [GaitJointRole, JointTrack['property']])[] = [
    ['pelvis', 'position'],
    ['pelvis', 'rotation'],
    ['torso', 'rotation'],
    ['arm_l', 'rotation'],
    ['arm_r', 'rotation'],
  ];
  const keyBufs: TransformKeyframe[][] = roleDefs.map(() => []);

  for (let i = 0; i <= steps; i += 1) {
    const u = i === steps && loop ? 0 : i / steps;
    const t = Number(((i / steps) * safeDur).toFixed(6));
    const f = evaluateBipedFrame(params, u);
    const pitch = mode !== 'none' ? f.pelvisPitch : -lean * 0.25;
    const vals: readonly Vec3[] = [
      f.pelvisPos,
      [pitch, 0, f.pelvisRoll],
      [-lean * 0.75, 0, -f.pelvisRoll * 0.5],
      [0, 0, 0],
      [0, 0, 0],
    ];
    for (let k = 0; k < vals.length; k += 1) keyBufs[k]!.push({ time: t, value: vals[k]!, curve });
  }
  const left = bilateralLimb(spec, 'left');
  return {
    tracks: pushRoleTracks(spec, roleDefs, keyBufs),
    footContacts: schedule.windows,
    trajectory: (limb, phase) => ({
      offset:
        limb === left
          ? evaluateBipedSide(params, loop, phase, -1, leftOff)
          : evaluateBipedSide(params, loop, phase, 1, rightOff),
    }),
    cues: schedule.cues,
    cycleDisplacement: schedule.cycleDisplacement,
    groundVelocity: schedule.groundVelocity,
    speed: schedule.speed,
    stride: schedule.stride,
    legScale: schedule.legScale,
  };
};

// Constant body-frame twist. A planted paw is the inverse cycle transform
// applied to its fixed mid-stance position, including the bind lever arm.
const compileIndexed = (
  spec: GaitSpec,
  base: GaitPreset,
  schedule: GaitContactSchedule,
  duration: number,
  steps: number,
): GaitSynthesis => {
  const {
    duty,
    legScale,
    cycleDisplacement: [dx, , dz],
  } = schedule;
  const turn = schedule.yawRate * duration;
  const trajectory: FootTrajectory = (limb, phase, [x, , z]) => {
    const p = wrap01(phase - schedule.phases.get(limb)!);
    const u = Math.max(0, (p - duty) / (1 - duty));
    const t = duty / 2 - p + u * u * (3 - 2 * u);
    return {
      yaw: turn * t,
      offset: travelPoint(
        [x, Math.sin(Math.PI * u) ** 2 * (spec.lift ?? base.lift) * legScale, z],
        [dx, 0, dz],
        turn,
        t,
      ),
    };
  };
  const keys: TransformKeyframe[][] = [[], [], []];
  const bounce = (spec.bounce ?? base.bounce) * legScale;
  for (let i = 0; i <= steps; i++) {
    const a = TAU * (i / steps - (spec.phaseOffset ?? 0));
    const twist = (spec.counterTwist ?? 0) * Math.sin(a);
    const values: Vec3[] = [
      [0, -legScale - bounce * Math.cos(2 * a - TAU * duty), 0],
      [0, twist, Math.sin(a) * (spec.hipSway ?? 0)],
      [spec.lean ?? 0, -twist, 0],
    ];
    values.forEach((value, j) =>
      keys[j]!.push({
        time: (duration * i) / steps,
        value,
        curve: { kind: 'linear' },
      }),
    );
  }
  return {
    ...schedule,
    tracks: pushRoleTracks(
      spec,
      [
        ['pelvis', 'position'],
        ['pelvis', 'rotation'],
        ['torso', 'rotation'],
      ],
      keys,
    ),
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
  rig: GaitRigMetrics = DEFAULT_RIG_METRICS,
): GaitSynthesis => {
  const base: GaitPreset = GAIT_PRESETS[spec.kind];
  const safeDur = Math.max(0.1, duration);
  const steps = Math.max(12, Math.round(safeDur * Math.max(12, fps)));
  const schedule = resolveGaitContactSchedule(spec, safeDur, loop, rig);
  if (spec.kind === 'indexed') return compileIndexed(spec, base, schedule, safeDur, steps);
  if (isBipedTrajectory(spec.kind)) {
    return compileBipedGait(spec, base, schedule, safeDur, steps, loop, rig);
  }
  const p = {
    ...base,
    stride: spec.stride ?? base.stride,
    lift: spec.lift ?? base.lift,
    bounce: spec.bounce ?? base.bounce,
    hipSway: spec.hipSway ?? base.hipSway,
    counterTwist: spec.counterTwist ?? base.counterTwist,
    lean: spec.lean ?? base.lean,
    armSwing: spec.armSwing ?? base.armSwing,
  };
  const curve = { kind: 'linear' } as const;
  const roleDefs: readonly (readonly [GaitJointRole, JointTrack['property']])[] = [
    ['pelvis', 'position'],
    ['pelvis', 'rotation'],
    ['torso', 'rotation'],
    ['thigh_l', 'rotation'],
    ['shin_l', 'rotation'],
    ['thigh_r', 'rotation'],
    ['shin_r', 'rotation'],
    ['arm_l', 'rotation'],
    ['arm_r', 'rotation'],
  ];
  const keyBufs: TransformKeyframe[][] = roleDefs.map(() => []);
  const { leftOff, rightOff } = resolveFootOffsets(spec, base);
  const swingScale = Math.min(48, p.stride * 3.4);
  const liftScale = Math.max(0.6, p.lift / 2.5);

  for (let i = 0; i <= steps; i += 1) {
    const u = i === steps && loop ? 0 : i / steps;
    const t = Number(((i / steps) * safeDur).toFixed(6));
    const leftPhase = wrap01(u - leftOff);
    const rightPhase = wrap01(u - rightOff);
    const a = TAU * leftPhase;
    const bounceY = p.avian
      ? Math.sin(a) * p.bounce
      : p.hop
        ? Math.max(-0.4 * p.bounce, Math.sin(a) * p.bounce)
        : -Math.cos(2 * a) * p.bounce;
    const pelvisRoll = Math.sin(a) * p.hipSway;
    const legL = legAnglesDeg(leftPhase, swingScale, liftScale);
    const legR = legAnglesDeg(rightPhase, swingScale, liftScale);
    const vals: readonly Vec3[] = [
      [Math.sin(a) * (p.hipSway * 0.08), bounceY, 0],
      [-p.lean * 0.25, Math.cos(a) * (p.counterTwist * 0.45), pelvisRoll],
      [-p.lean * 0.75, -Math.cos(a) * p.counterTwist, -pelvisRoll * 0.5],
      [legL[0], 0, 0],
      [legL[1], 0, 0],
      [legR[0], 0, 0],
      [legR[1], 0, 0],
      p.avian ? [0, 0, Math.sin(a) * p.armSwing] : [Math.sin(TAU * rightPhase) * p.armSwing, 0, 0],
      p.avian ? [0, 0, -Math.sin(a) * p.armSwing] : [Math.sin(TAU * leftPhase) * p.armSwing, 0, 0],
    ];
    for (let k = 0; k < vals.length; k += 1) keyBufs[k]!.push({ time: t, value: vals[k]!, curve });
  }
  const left = bilateralLimb(spec, 'left');
  return {
    tracks: pushRoleTracks(spec, roleDefs, keyBufs),
    footContacts: schedule.windows,
    trajectory: (limb, phase) =>
      evaluateHopFlightOffset(
        phase - (limb === left ? leftOff : rightOff),
        schedule.duty,
        p.stride,
        p.lift,
      ),
    cues: schedule.cues,
    cycleDisplacement: [0, 0, 0],
    groundVelocity: [0, 0, 0],
    speed: 0,
    stride: p.stride,
    legScale: 1,
  };
};
