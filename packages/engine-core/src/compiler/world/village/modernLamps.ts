import type { WorldCompiledLane } from '../contract';
import type { UrbanIntersection } from './paving';
import { propSpecOf } from './propCatalog';
import { placeProp, type DressingCtx } from './propSite';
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
/** Closest two streetlights may stand, so lanes that share a kerb never double up its lamps. */
const MIN_LAMP_SPACING_M = 4.5;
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

const crowdsLamp = (ctx: DressingCtx, [x, z]: readonly [number, number]): boolean =>
  ctx.props.some(
    (p) =>
      p.asset === 'modern_streetlight' &&
      Math.hypot(p.position[0] - x, p.position[2] - z) < MIN_LAMP_SPACING_M,
  );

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
      const poses = curbPoses(sample, lane.width, halfDepth, idx % 2 === 0 ? 1 : -1);
      if (crowdsLamp(ctx, poses[0]!.at)) return;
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
