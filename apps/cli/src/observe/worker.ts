import { runJob, BuildFailure } from '@ashfox/asset-build';
import type { Prepared, PrepareOptions, SourceInput } from './contract';
import { readObservationFileSnapshot, sealObservation } from './prepare';
export const prepareWorker = async (
  file: string,
  input: SourceInput,
  signal: AbortSignal,
  options?: PrepareOptions,
): Promise<Prepared> => {
  if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
  const sealed = sealObservation(input);
  const result = await runJob<Prepared>(
    file,
    { observe: sealed, ...(options ? { observeOptions: options } : {}) },
    signal,
  );
  if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
  if (input.file && readObservationFileSnapshot(input.file).hash !== sealed.hash)
    throw new BuildFailure('observe.stale', 'Source changed during compilation', 2);
  return result;
};
