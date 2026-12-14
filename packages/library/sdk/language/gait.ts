export interface GaitPreset {
  readonly stride: number;
  readonly lift: number;
  readonly bounce: number;
  readonly hipSway: number;
  readonly counterTwist: number;
  readonly lean: number;
  readonly armSwing: number;
  readonly stanceDuty: number;
  readonly quadruped: boolean;
  readonly hop: boolean;
  readonly avian: boolean;
}

export const GAIT_PRESETS = {
  biped_walk: {
    stride: 7,
    lift: 2.2,
    bounce: 0.7,
    hipSway: 4.5,
    counterTwist: 9,
    lean: 4,
    armSwing: 24,
    stanceDuty: 0.56,
    quadruped: false,
    hop: false,
    avian: false,
  },
  biped_run: {
    stride: 10.5,
    lift: 3.4,
    bounce: 1.4,
    hipSway: 6,
    counterTwist: 14,
    lean: 12,
    armSwing: 44,
    stanceDuty: 0.42,
    quadruped: false,
    hop: false,
    avian: false,
  },
  biped_sneak: {
    stride: 5,
    lift: 1.6,
    bounce: 0.35,
    hipSway: 3.5,
    counterTwist: 6,
    lean: 18,
    armSwing: 14,
    stanceDuty: 0.65,
    quadruped: false,
    hop: false,
    avian: false,
  },
  quadruped_trot: {
    stride: 8.5,
    lift: 2.6,
    bounce: 0.9,
    hipSway: 3.5,
    counterTwist: 7,
    lean: 4,
    armSwing: 28,
    stanceDuty: 0.52,
    quadruped: true,
    hop: false,
    avian: false,
  },
  quadruped_gallop: {
    stride: 12,
    lift: 4.0,
    bounce: 1.8,
    hipSway: 2.5,
    counterTwist: 5,
    lean: 10,
    armSwing: 46,
    stanceDuty: 0.36,
    quadruped: true,
    hop: false,
    avian: false,
  },
  avian_glide: {
    stride: 2,
    lift: 1.0,
    bounce: 1.1,
    hipSway: 2.5,
    counterTwist: 3,
    lean: 8,
    armSwing: 22,
    stanceDuty: 0,
    quadruped: false,
    hop: false,
    avian: true,
  },
  hop: {
    stride: 8,
    lift: 4.5,
    bounce: 2.4,
    hipSway: 1.5,
    counterTwist: 3,
    lean: 10,
    armSwing: 26,
    stanceDuty: 0.38,
    quadruped: false,
    hop: true,
    avian: false,
  },
} as const satisfies Readonly<Record<string, GaitPreset>>;

export type GaitKind = keyof typeof GAIT_PRESETS;
export const GAIT_KINDS = Object.freeze(Object.keys(GAIT_PRESETS) as GaitKind[]);
