import { worldLod0ColumnGrid } from '../columnGrid';
import type { WorldCompiledLane } from '../contract';
import { JUNCTION_PAD, type UrbanJunctions } from './junctions';
import { propSpecOf } from './propCatalog';
import { placeProp, type DressingCtx } from './propSite';
import {
  curbPoses,
  isArterialLane,
  isSecondaryOrAlley,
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
  readonly crossingPadM: typeof JUNCTION_PAD.arterial | typeof JUNCTION_PAD.secondary;
  readonly keepBusStop: boolean;
  readonly idPrefix: string;
}

const LAMP_PASSES: readonly LampPass[] = [
  {
    lanes: isArterialLane,
    stepM: ARTERIAL_LAMP_STAGGER_M,
    crossingPadM: JUNCTION_PAD.arterial,
    keepBusStop: true,
    idPrefix: 'arterial_modern_streetlight',
  },
  {
    lanes: isSecondaryOrAlley,
    stepM: SIDE_STREET_LAMP_PITCH_M,
    crossingPadM: JUNCTION_PAD.secondary,
    keepBusStop: false,
    idPrefix: 'side_modern_streetlight',
  },
];

const isBusStopSpot = (sample: LaneSample): boolean =>
  sample.totalLen >= 10 && Math.abs(sample.dist - sample.totalLen * 0.5) <= BUS_STOP_CLEAR_M;

const lampPoses = (
  ctx: DressingCtx,
  intersections: UrbanJunctions,
  pass: LampPass,
  sample: LaneSample,
  lane: WorldCompiledLane,
  idx: number,
) => {
  const halfDepth = propSpecOf('modern_streetlight').half[1];
  const step = worldLod0ColumnGrid(ctx.env).step;
  return [0, step, -step, 2 * step, -2 * step].flatMap((shift) => {
    const at = [
      sample.at[0] + sample.dir[0] * shift,
      sample.at[1] + sample.dir[1] * shift,
    ] as const;
    if (intersections.near(...at, pass.crossingPadM)) return [];
    return curbPoses({ ...sample, at }, lane.width, halfDepth, idx % 2 === 0 ? 1 : -1);
  });
};
const runLampPass = (ctx: DressingCtx, intersections: UrbanJunctions, pass: LampPass): void => {
  let seq = 0;
  for (const lane of ctx.lanes.filter(pass.lanes)) {
    sampleLanePoints(lane, pass.stepM).forEach((sample, idx) => {
      if (intersections.near(sample.at[0], sample.at[1], pass.crossingPadM)) return;
      if (pass.keepBusStop && isBusStopSpot(sample)) return;
      const poses = lampPoses(ctx, intersections, pass, sample, lane, idx);
      const id = `${pass.idPrefix}_${seq + 1}`;
      if (placeProp(ctx, { id, asset: 'modern_streetlight', optional: true }, poses)) seq += 1;
    });
  }
};

/**
 * Dedicated `modern_urban` street lighting, placed before the boulevard furniture so lamps keep
 * their kerb spots: staggered arterial streetlights clear of crossings and the bus stop, then
 * lamps along secondary streets and back alleys so every street reads lit at dusk and night.
 */
export const dressStreetLamps = (ctx: DressingCtx, intersections: UrbanJunctions): void => {
  for (const pass of LAMP_PASSES) runLampPass(ctx, intersections, pass);
};
