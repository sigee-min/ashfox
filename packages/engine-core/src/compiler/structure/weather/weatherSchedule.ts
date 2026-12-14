import { SupportTracker } from './support';
import { type IndexedWeatheringContext } from './weatherCtx';

export type Footprints = readonly (number | readonly number[])[];

export const removalSchedules = {
  glass: (): number[] => [],
  track: (ctx: IndexedWeatheringContext, footprints: Footprints, first: number) =>
    new SupportTracker(ctx, footprints, first),
};
