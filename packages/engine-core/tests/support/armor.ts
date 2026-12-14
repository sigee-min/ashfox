// Independent expected joint bindings for the two std rig fixtures.
export const BIPED_ARMOR_SLOTS = Object.freeze({
  armor_head: 'head',
  armor_chest: 'chest',
  armor_shoulder_l: 'left_arm',
  armor_shoulder_r: 'right_arm',
  armor_arm_l: 'left_forearm',
  armor_arm_r: 'right_forearm',
  armor_hand_l: 'left_hand',
  armor_hand_r: 'right_hand',
  armor_waist: 'pelvis',
  armor_back: 'chest',
  armor_leg_l: 'left_leg',
  armor_leg_r: 'right_leg',
  armor_foot_l: 'left_foot',
  armor_foot_r: 'right_foot',
} as const);

export const QUADRUPED_ARMOR_SLOTS = Object.freeze({
  armor_head: 'head',
  armor_neck: 'neck',
  armor_chest: 'chest',
  armor_torso: 'spine',
  armor_saddle: 'spine',
  armor_leg_fl: 'front_left_upper',
  armor_leg_fr: 'front_right_upper',
  armor_leg_bl: 'back_left_thigh',
  armor_leg_br: 'back_right_thigh',
} as const);

export const ARMOR_RIG_SLOTS = Object.freeze({
  BipedRig: BIPED_ARMOR_SLOTS,
  QuadrupedRig: QUADRUPED_ARMOR_SLOTS,
} as const);

export const hostImport = (rig: string) =>
  rig in ARMOR_RIG_SLOTS
    ? `import "std/model/rig/${rig === 'BipedRig' ? 'biped' : 'quadruped'}" as host;`
    : '';
