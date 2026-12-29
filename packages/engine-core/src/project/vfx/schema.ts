import {
  DEFAULT_VFX_SCALE_CURVE,
  SLASH_ARC,
  type VfxBlendMode,
  type VfxParticleShape,
} from '../../vfx/contract';
import { blockSchema } from '@ashfox/internal-contracts';

export type VfxFieldDecoder =
  | 'num'
  | 'bool'
  | 'vec3'
  | 'range'
  | 'points'
  | 'curve'
  | 'role'
  | 'roles'
  | 'subdiv'
  | 'skip'
  | readonly string[];

export interface VfxFieldSpec {
  readonly kind: VfxFieldDecoder;
  readonly to?: string | readonly [string, string];
  readonly fallback?: unknown;
}

export type VfxBlockFieldTable = Readonly<Record<string, VfxFieldSpec>>;

export const VFX_BLENDS: readonly VfxBlendMode[] = ['additive', 'blend'];
const VFX_PARTICLES: readonly VfxParticleShape[] = [
  'voxel_cube',
  'chip',
  'shard',
  'puff',
  'cross_card',
];

const skip: VfxFieldSpec = { kind: 'skip' };
const num = (to?: string, fallback?: number): VfxFieldSpec => ({
  kind: 'num',
  to,
  fallback,
});
const vec3 = (to?: string, fallback?: readonly [number, number, number]): VfxFieldSpec => ({
  kind: 'vec3',
  to,
  fallback,
});
const curve = (to: string, fallback?: unknown): VfxFieldSpec => ({
  kind: 'curve',
  to,
  fallback,
});
const choice = (kind: readonly string[], fallback: string, to?: string): VfxFieldSpec => ({
  kind,
  to,
  fallback,
});
const range = (
  to: readonly [string, string],
  fallback: readonly [number, number],
): VfxFieldSpec => ({ kind: 'range', to, fallback });

// Single source of truth for both closed key schemas and typed VFX field decoding.
export const VFX_FIELD_SPECS = {
  root: {
    duration: num('durationSeconds', 0.65),
    fps: num(undefined, 30),
    loop: choice(['once', 'loop'], 'once'),
    palette: skip,
  },
  palette: { core: skip, mid: skip, edge: skip, smoke: skip },
  element: {
    time: range(['startTime', 'endTime'], [0, 0.5]),
    blend: choice(VFX_BLENDS, 'additive', 'blendMode'),
    emissive: num(),
    emissive_over_life: curve('emissiveOverLife'),
    color: { kind: 'role', to: 'colorRole', fallback: 'core' },
    at: vec3('position'),
    rotate: vec3('rotationDeg'),
    spin: num('spinDeg'),
    scale: curve('scaleCurve', DEFAULT_VFX_SCALE_CURVE),
    alpha: curve('alphaCurve'),
  },
  [SLASH_ARC]: {
    radius: range(['innerRadius', 'outerRadius'], [6, 16]),
    arc: range(['thetaStartDeg', 'thetaEndDeg'], [-75, 95]),
    pitch: num('pitchTwistDeg'),
    segments: num(),
    tip_taper: num('tipTaper'),
    crossed: { kind: 'bool' },
  },
  ribbon: {
    points: {
      kind: 'points',
      fallback: [
        [-6, 4, 0],
        [0, 8, 0],
        [6, 4, 0],
      ],
    },
    width_start: num('widthStart', 3),
    width_end: num('widthEnd', 0.4),
    profile: choice(['crossed', 'tube'], 'crossed'),
  },
  flash: { radius: num(undefined, 10) },
  ring: {
    radius: range(['innerRadius', 'outerRadius'], [4, 14]),
    segments: num(),
    bevel: num('bevelHeight'),
    refraction: num(),
    ripple_amp: num('rippleAmp'),
    ripple_freq: num('rippleFreq'),
  },
  beam: {
    from: vec3('start', [0, 32, 0]),
    to: vec3('end', [0, 0, 0]),
    width: num(undefined, 3),
    style: choice(['column', 'lightning'], 'lightning'),
    jagged: num('jaggedAmp'),
    forks: num(),
    fork_depth: num('forkDepth'),
    seed: num(),
  },
  dome: {
    shape: choice(['hemisphere', 'sphere', 'cone', 'torus'], 'hemisphere'),
    radius: num(undefined, 10),
    inner_radius: num('innerRadius'),
    height: num(),
    subdiv: { kind: 'subdiv', fallback: 1 },
  },
  texture: { size: skip, seed: skip, tint: skip },
  dissolve: {
    edge_width: num('edgeWidth', 0.08),
    edge_glow: { kind: 'role', to: 'edgeGlowRole', fallback: 'core' },
    seed: num(),
    direction: num('directionDeg'),
  },
  emitter: {
    time: range(['startTime', 'endTime'], [0, 0.5]),
    seed: num(undefined, 42),
    count: num(undefined, 20),
    shape: skip,
    particle: choice(VFX_PARTICLES, 'shard'),
    frame_size: num('frameSize'),
    secondary: skip,
    speed: range(['speedMin', 'speedMax'], [8, 18]),
    life: range(['lifeMin', 'lifeMax'], [0.25, 0.55]),
    gravity: num(undefined, -20),
    drag: num(undefined, 1.0),
    turbulence: skip,
    size_over_life: curve('sizeOverLife', [
      { t: 0, value: 1 },
      { t: 1, value: 0 },
    ]),
    color_over_life: {
      kind: 'roles',
      to: 'colorOverLife',
      fallback: ['core', 'mid', 'edge'],
    },
    velocity_stretch: num('velocityStretch'),
    spin_speed: num('spinSpeedDeg'),
    blend: choice(VFX_BLENDS, 'additive', 'blendMode'),
    emissive: num(),
    emissive_over_life: curve('emissiveOverLife'),
  },
  vortex: {
    axis: vec3(undefined, [0, 1, 0]),
    at: vec3('center', [0, 4, 0]),
    strength: num(undefined, 6),
    radial_pull: num('radialPull'),
  },
  ground: {
    at: num('y', 0),
    bounce: num(undefined, 0.45),
    friction: num(undefined, 0.7),
  },
} as const satisfies Record<string, VfxBlockFieldTable>;

export const vfxSchemas = Object.fromEntries(
  Object.entries(VFX_FIELD_SPECS).map(([id, spec]) => [id, blockSchema(id, [], Object.keys(spec))]),
) as Record<keyof typeof VFX_FIELD_SPECS, ReturnType<typeof blockSchema>>;
