import { BuildFailure } from '@ashfox/asset-build';

export const assertObservationActive = (signal: AbortSignal): void => {
  if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
};
