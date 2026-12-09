import type { WorldCompiledLane } from '../contract';
import type { UrbanIntersection } from './paving';
import { propSpecOf } from './propCatalog';
import { placeProp, type DressingCtx, type PropPose } from './propSite';
import {
  curbPoses,
  isArterialLane,
  isSecondaryOrAlley,
  nearIntersection,
  sampleLanePoints,
  type LaneSample,
} from './modernLane';

/**
 * Arterial lamp stagger: one streetlight every 4.8 m, alternating kerbs, so each kerb carries
 * one every 9.6 m and the street is lit at 4.8 m intervals.
 */
const ARTERIAL_LAMP_STAGGER_M = 4.8;
/** Secondary streets and back alleys: one lamp every 13 m, alternating kerbs. */
const SIDE_STREET_LAMP_PITCH_M = 13;
/** Kept clear around the lane's midpoint, where the mid-block bus shelter stands. */
const BUS_STOP_CLEAR_M = 3.5;

interface LampPass {
  readonly lanes: (lane: WorldCompiledLane) => boolean;
  readonly stepM: number;
  readonly crossingPadM: number;
  readonly keepBusStop: boolean;
  readonly idPrefix: string;
}

const LAMP_PASSES: readonly LampPass[] = [
  {
    lanes: isArterialLane,
    stepM: ARTERIAL_LAMP_STAGGER_M,
    crossingPadM: 2.9,
    keepBusStop: true,
    idPrefix: 'arterial_modern_streetlight',
  },
  {
    lanes: isSecondaryOrAlley,
    stepM: SIDE_STREET_LAMP_PITCH_M,
    crossingPadM: 2.6,
    keepBusStop: false,
    idPrefix: 'side_modern_streetlight',
  },
];

const isBusStopSpot = (sample: LaneSample): boolean =>
  sample.totalLen >= 10 && Math.abs(sample.dist - sample.totalLen * 0.5) <= BUS_STOP_CLEAR_M;

/** Closest two streetlights may stand, so lanes that share a kerb never double up its lamps. */
export const MIN_LAMP_SPACING_M = 4.5;

const crowdsLamp = (ctx: Pick<DressingCtx, 'clearance'>, at: readonly [number, number]): boolean =>
  ctx.clearance
    .blockers({
      position: [at[0], 0, at[1]],
      facingDeg: 0,
      footprint: [MIN_LAMP_SPACING_M * 2, MIN_LAMP_SPACING_M * 2],
    })
    .some(
      ({ prop }) =>
        prop.asset === 'modern_streetlight' &&
        Math.hypot(prop.position[0] - at[0], prop.position[2] - at[1]) < MIN_LAMP_SPACING_M,
    );

/** The kerb poses `placeProp` may use, each one `MIN_LAMP_SPACING_M` from every streetlight. */
export const spacedLampPoses = (
  ctx: Pick<DressingCtx, 'clearance'>,
  poses: readonly PropPose[],
): readonly PropPose[] => poses.filter((pose) => !crowdsLamp(ctx, pose.at));

const runLampPass = (
  ctx: DressingCtx,
  intersections: readonly UrbanIntersection[],
  pass: LampPass,
): void => {
  const halfDepth = propSpecOf('modern_streetlight').half[1];
  let seq = 0;
  for (const lane of ctx.lanes.filter(pass.lanes)) {
    sampleLanePoints(lane, pass.stepM).forEach((sample, idx) => {
      if (nearIntersection(sample.at[0], sample.at[1], intersections, pass.crossingPadM)) return;
      if (pass.keepBusStop && isBusStopSpot(sample)) return;
      const curb = curbPoses(sample, lane.width, halfDepth, idx % 2 === 0 ? 1 : -1);
      const poses = spacedLampPoses(ctx, curb);
      if (poses.length === 0) return;
      seq += 1;
      placeProp(
        ctx,
        { id: `${pass.idPrefix}_${seq}`, asset: 'modern_streetlight', optional: true },
        poses,
      );
    });
  }
};

/**
 * Dedicated `modern_urban` street lighting, placed before the boulevard furniture so lamps keep
 * their kerb spots: staggered arterial streetlights clear of crossings and the bus stop, then
 * lamps along secondary streets and back alleys so every street reads lit at dusk and night.
 */
export const dressStreetLamps = (
  ctx: DressingCtx,
  intersections: readonly UrbanIntersection[],
): void => {
  for (const pass of LAMP_PASSES) runLampPass(ctx, intersections, pass);
};
